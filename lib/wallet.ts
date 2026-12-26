// Personal-wallet controller — multi-chain. The tool holds a key per chain
// family and signs/broadcasts transfers itself (the 개인지갑 → 거래소 send).
//
// ⚠️ SERVER-ONLY. Keys live in env (.env.local, never committed) and must NEVER
// reach the client. A real broadcast happens ONLY when CONFIG.DRY_RUN === false
// AND the relevant family key is set; otherwise sendToken() simulates.
//
// Families: evm (ethers, all EVM chains) · xrp (xrpl) · tron (tronweb) ·
// solana (@solana/web3.js). Native sends are wired; token (ERC20/TRC20/SPL)
// sends still need a per-coin contract/mint map (TODO).

import { Contract, Interface, JsonRpcProvider, Wallet, parseEther, parseUnits } from "ethers";
import { CHAINS, type ChainFamily } from "./chains";
import { trustedRouter } from "./dexPolicy";
import { isKilled } from "./killswitch";
import { executionLedger } from "./executionLedger";
import { CONFIG } from "./config";

const ERC20_ABI = [
  "function transfer(address to, uint256 amount) returns (bool)",
];

// 컨펌 대기 상한. ethers의 wait()는 기본이 무한 대기라, 가스를 낮게 잡혔거나 체인이
// 막히면 tx가 멤풀에 걸린 채 전송 단계가 끝나지 않았다 — 그동안 엔진은 busy라
// cancel은 플래그만 세우고 unwind는 거절되고, 유일한 탈출이 프로세스 재시작이었다.
// 시간이 차면 throw → 아래 catch가 "브로드캐스트됨(컨펌 확인 실패)"로 해시를 들고
// 사람에게 넘긴다(재전송 금지 경로는 그대로). 12컨펌 ERC20이 ~3분이므로 넉넉히.
const WAIT_TIMEOUT_MS = Number(process.env.WALLET_TX_WAIT_MS ?? 15 * 60_000);

function familyKey(family: ChainFamily): string | undefined {
  switch (family) {
    case "evm": return process.env.WALLET_PRIVATE_KEY;
    case "xrp": return process.env.WALLET_XRP_SECRET;
    case "tron": return process.env.WALLET_TRON_KEY;
    case "solana": return process.env.WALLET_SOL_KEY;
  }
}

export function walletConfigured(): boolean {
  return (["evm", "xrp", "tron", "solana"] as ChainFamily[]).some((f) => !!familyKey(f));
}

/** The EVM wallet address (whitelist THIS on the exchange withdraw side). */
export function walletAddress(): string | null {
  try {
    const k = process.env.WALLET_PRIVATE_KEY;
    return k ? new Wallet(k).address : null;
  } catch {
    return null;
  }
}

export type SendResult = { ok: boolean; dryRun: boolean; hash: string | null; message: string; ambiguous?:boolean };
export type SendReq = {
  chain: string; // chain key from CHAINS
  to: string; // destination deposit address
  amountHuman: string; // whole coins
  tag?: string; // destination tag/memo (XRP etc.) — required by many exchange deposits
  tokenAddress?: string; // ERC20 contract; omit for native
  decimals?: number;
  confirms?: number;
};

export async function sendToken(req: SendReq): Promise<SendResult> {
  const chain = CHAINS[req.chain];
  if (!chain) return { ok: false, dryRun: false, hash: null, message: `미지원 체인: ${req.chain}` };
  const key = familyKey(chain.family);
  const live = !CONFIG.DRY_RUN && !!key;

  if (!CONFIG.DRY_RUN && !key) return {ok:false,dryRun:false,hash:null,message:"지갑 키 없음 — 전송 차단"};
  if (!live) {
    return {
      ok: true, dryRun: true,
      hash: `sim:${chain.key}:${req.amountHuman}`,
      message: key ? "DRY_RUN — 서명/전송 안 함" : `${chain.family} 키 없음 — 시뮬레이션`,
    };
  }

  let journal:string|null=null;
  try {
    const ledger=executionLedger();
    if(isKilled()||ledger.unresolved(false).length)return {ok:false,dryRun:false,hash:null,message:"킬/미확인 거래 — 전송 차단"};
    journal=ledger.beginAction(`wallet:transfer:${req.chain}`,false);
    let result:SendResult;
    switch(chain.family){
      case "evm":result=await sendEvm(req,key!);break;
      case "xrp":result=await sendXrp(req,key!);break;
      case "tron":result=await sendTron(req,key!);break;
      case "solana":result=await sendSolana(req,key!);break;
    }
    const unknown=!result.ok||!result.hash;
    ledger.completeAction(journal,unknown?"unknown":"confirmed",result.hash,result.message);
    return {...result,ambiguous:unknown,ok:result.ok&&!unknown};
  }catch(e){
    if(journal)try{executionLedger().completeAction(journal,"unknown",null,String(e));}catch{}
    return {ok:false,dryRun:false,hash:null,message:e instanceof Error?e.message:"전송 실패",ambiguous:!!journal};
  }
}

// ── EVM (ethers) ──────────────────────────────────────────────────────────────
// tx 빌드(가스·논스)는 OKX sign-info가 있으면 그걸 쓰고(프로젝트 ID 필요),
// 없거나 실패하면 ethers 자체 추정. 서명·방송은 항상 로컬.
async function sendEvm(req: SendReq, key: string): Promise<SendResult> {
  const provider = new JsonRpcProvider(CHAINS[req.chain].rpc);
  const wallet = new Wallet(key, provider);
  // Broadcast first, then confirm. If confirmation fails the transaction is
  // ALREADY on-chain, so the hash must survive — letting the exception escape to
  // sendToken's catch reported hash:null, making a sent transfer look like one
  // that never left. A retry on that basis sends the coin twice.
  let hash: string | null = null;
  try {
    if (req.tokenAddress) {
      const erc20 = new Contract(req.tokenAddress, ERC20_ABI, wallet);
      const amount = parseUnits(req.amountHuman, req.decimals ?? 18);
      const data = erc20.interface.encodeFunctionData("transfer", [req.to, amount]);
      const build = await okxBuild(req.chain, wallet.address, req.tokenAddress, 0n, data);
      const tx = await erc20.transfer(req.to, amount, build);
      hash = tx.hash;
      await tx.wait(req.confirms ?? 1, WAIT_TIMEOUT_MS);
    } else {
      const value = parseEther(req.amountHuman);
      const build = await okxBuild(req.chain, wallet.address, req.to, value);
      const tx = await wallet.sendTransaction({ to: req.to, value, ...build });
      hash = tx.hash;
      await tx.wait(req.confirms ?? 1, WAIT_TIMEOUT_MS);
    }
    return { ok: true, dryRun: false, hash, message: "전송 완료" };
  } catch (e) {
    const msg = e instanceof Error ? e.message : "전송 실패";
    if (hash) {
      return {
        ok: false, dryRun: false, hash,
        message: `브로드캐스트됨(컨펌 확인 실패) — 재전송 금지, 익스플로러 확인: ${msg}`,
      };
    }
    throw e; // 방송 전 실패 → sendToken의 catch가 hash:null로 처리 (안전)
  }
}

// ethers 오버라이드 형태로 변환 — sign-info 실패/미설정 시 {} (ethers가 알아서).
async function okxBuild(chainKey: string, from: string, to: string, valueWei: bigint, data?: string): Promise<Record<string, unknown>> {
  try {
    const { okxSignInfo } = await import("./dex");
    const b = await okxSignInfo(chainKey, from, to, valueWei, data);
    if (!b) return {};
    const out: Record<string, unknown> = {};
    if (b.nonce != null) out.nonce = b.nonce;
    if (b.gasLimit != null) out.gasLimit = b.gasLimit;
    if (b.maxFeePerGas != null && b.maxPriorityFeePerGas != null) {
      out.maxFeePerGas = b.maxFeePerGas;
      out.maxPriorityFeePerGas = b.maxPriorityFeePerGas;
    } else if (b.gasPrice != null) out.gasPrice = b.gasPrice;
    return out;
  } catch { return {}; }
}

// ── XRP (xrpl) — native XRP w/ destination tag ────────────────────────────────
async function sendXrp(req: SendReq, seed: string): Promise<SendResult> {
  const xrpl: any = await import("xrpl");
  const client = new xrpl.Client(process.env.WALLET_WSS_XRP || "wss://s1.ripple.com");
  await client.connect();
  try {
    const w = xrpl.Wallet.fromSeed(seed);
    const prepared = await client.autofill({
      TransactionType: "Payment",
      Account: w.address,
      Amount: xrpl.xrpToDrops(req.amountHuman),
      Destination: req.to,
      ...(req.tag ? { DestinationTag: Number(req.tag) } : {}),
    });
    const signed = w.sign(prepared);
    const res = await client.submitAndWait(signed.tx_blob);
    const ok = res?.result?.meta?.TransactionResult === "tesSUCCESS";
    return { ok, dryRun: false, hash: signed.hash, message: ok ? "전송 완료" : "XRP 전송 실패" };
  } finally {
    await client.disconnect();
  }
}

// ── TRON (tronweb) — native TRX (TRC20 token TODO) ────────────────────────────
async function sendTron(req: SendReq, key: string): Promise<SendResult> {
  const mod: any = await import("tronweb");
  const TronWeb = mod.default ?? mod.TronWeb ?? mod;
  const tronWeb = new TronWeb({ fullHost: CHAINS.tron.rpc, privateKey: key });
  const sun = Math.round(Number(req.amountHuman) * 1e6);
  const tx = await tronWeb.trx.sendTransaction(req.to, sun);
  const hash = tx?.txid ?? tx?.transaction?.txID ?? null;
  return { ok: !!tx?.result || !!hash, dryRun: false, hash, message: hash ? "전송 완료" : "TRX 전송 실패" };
}

// ── Solana (@solana/web3.js) — native SOL (SPL token TODO) ─────────────────────
async function sendSolana(req: SendReq, key: string): Promise<SendResult> {
  const web3: any = await import("@solana/web3.js");
  const secret = key.trim().startsWith("[")
    ? Uint8Array.from(JSON.parse(key))
    : (await import("bs58")).default.decode(key);
  const from = web3.Keypair.fromSecretKey(secret);
  const conn = new web3.Connection(CHAINS.solana.rpc, "confirmed");
  const tx = new web3.Transaction().add(
    web3.SystemProgram.transfer({
      fromPubkey: from.publicKey,
      toPubkey: new web3.PublicKey(req.to),
      lamports: Math.round(Number(req.amountHuman) * 1e9),
    }),
  );
  const hash = await web3.sendAndConfirmTransaction(conn, tx, [from]);
  return { ok: true, dryRun: false, hash, message: "전송 완료" };
}

// ── Raw EVM tx (for DEX swap/approve calldata from OKX) ───────────────────────
// Signs and broadcasts a pre-built transaction (to/data/value). SAFETY: only
// EVM chains, only to a WHITELISTED router/spender, value capped — the calldata
// comes from OKX so we never sign a tx to an arbitrary address. Live only when
// the EVM key is set and DRY_RUN is off.
export type RawTx = { chain: string; to: string; data: string; value?: string; gas?: string };
export type RawTxResult = { ok: boolean; dryRun: boolean; hash: string | null; message: string; ambiguous?:boolean };

/** OKX v6 솔라나 스왑 tx(base58 직렬화) 서명 + 전송. DRY는 시뮬. */
export async function sendSolRawTx(base58Data: string): Promise<RawTxResult> {
  if (CONFIG.DRY_RUN) return { ok: true, dryRun: true, message: "SOL 스왑 (모의)", hash: "sim:sol:swap" };
  const keyStr = process.env.WALLET_SOL_KEY;
  if (!keyStr) return { ok: false, dryRun: false, message: "WALLET_SOL_KEY 없음", hash: null };
  let hash:string|null=null,journal:string|null=null;
  try {
    const web3=await import("@solana/web3.js");
    const bs58=(await import("bs58")).default;
    const kp=web3.Keypair.fromSecretKey(bs58.decode(keyStr.trim()));
    const conn=new web3.Connection(CHAINS.solana.rpc,"confirmed");
    const tx=web3.VersionedTransaction.deserialize(bs58.decode(base58Data));
    const allowed=new Set((process.env.SOL_ALLOWED_PROGRAMS??"").split(",").map(s=>s.trim()).filter(Boolean));
    if(!allowed.size||tx.message.header.numRequiredSignatures!==1||!tx.message.staticAccountKeys[0].equals(kp.publicKey))return {ok:false,dryRun:false,hash:null,message:"솔라나 서명 정책 미설정/불일치"};
    const lookupTables=await Promise.all(tx.message.addressTableLookups.map(l=>conn.getAddressLookupTable(l.accountKey)));
    if(lookupTables.some(x=>!x.value))return {ok:false,dryRun:false,hash:null,message:"주소 테이블 확인 실패"};
    const keys=tx.message.getAccountKeys({addressLookupTableAccounts:lookupTables.map(x=>x.value!)});
    if(tx.message.compiledInstructions.some(ix=>!allowed.has(keys.get(ix.programIdIndex)?.toBase58()??"")))return {ok:false,dryRun:false,hash:null,message:"미승인 솔라나 프로그램"};
    if(isKilled()||executionLedger().unresolved(false).length)return {ok:false,dryRun:false,hash:null,message:"킬 스위치/미확인 거래"};
    tx.sign([kp]);
    hash=bs58.encode(tx.signatures[0]);
    journal=executionLedger().beginAction("solana:swap",false);
    await conn.sendRawTransaction(tx.serialize(),{skipPreflight:false,maxRetries:3});
    const deadline=Date.now()+Math.min(WAIT_TIMEOUT_MS,120_000);
    while(Date.now()<deadline){
      const r=(await conn.getSignatureStatuses([hash],{searchTransactionHistory:true})).value[0];
      if(r?.err){executionLedger().completeAction(journal,"rejected",hash,JSON.stringify(r.err));return {ok:false,dryRun:false,hash,message:"솔라나 트랜잭션 실패"};}
      if(r?.confirmationStatus==="confirmed"||r?.confirmationStatus==="finalized"){executionLedger().completeAction(journal,"confirmed",hash);return {ok:true,dryRun:false,hash,message:"솔라나 컨펌 완료"};}
      await new Promise(r=>setTimeout(r,1500));
    }
    throw new Error("솔라나 컨펌 대기 초과");
  }catch(e){
    if(journal)try{executionLedger().completeAction(journal,"unknown",hash,String(e));}catch{}
    return {ok:false,dryRun:false,hash,message:e instanceof Error?e.message:"SOL 전송 실패",ambiguous:!!journal};
  }
}

export async function sendRawEvmTx(tx: RawTx, allowList: string[], maxValueWei = 0n, purpose:"router"|"approve"="router"): Promise<RawTxResult> {
  const chain = CHAINS[tx.chain];
  if (!chain || chain.family !== "evm") return { ok: false, dryRun: false, hash: null, message: `EVM 체인 아님: ${tx.chain}` };
  const key = process.env.WALLET_PRIVATE_KEY;
  if (CONFIG.DRY_RUN || !key) {
    return { ok: CONFIG.DRY_RUN, dryRun: CONFIG.DRY_RUN, hash: CONFIG.DRY_RUN ? `sim:${tx.chain}:rawtx` : null, message: key ? "DRY_RUN — 서명 안 함" : "지갑 키 없음" };
  }
  // Whitelist + value guard — never sign to an address OKX didn't route us to.
  const to = tx.to.toLowerCase();
  let trusted=trustedRouter(tx.chain,to);
  if(purpose==="approve") {
    try {
      const [spender, amount]=new Interface(["function approve(address spender,uint256 amount)"]).decodeFunctionData("approve",tx.data);
      trusted=trustedRouter(tx.chain,String(spender)) && BigInt(amount)>0n && BigInt(amount)<2n**256n-1n;
    }catch{trusted=false;}
  }
  if (!trusted || !allowList.map((a) => a.toLowerCase()).includes(to)) {
    return { ok: false, dryRun: false, hash: null, message: `목적지 ${tx.to} 화이트리스트 아님 — 서명 차단` };
  }
  const value = BigInt(tx.value ?? "0");
  if (value < 0n || value > maxValueWei) {
    return { ok: false, dryRun: false, hash: null, message: `value ${value} > 상한 ${maxValueWei} — 차단` };
  }
  // Broadcast and confirm are separate failures and must not look alike. If
  // `wait` throws (RPC hiccup, node behind) the transaction is ALREADY on the
  // network — reporting hash:null there made a sent-but-unconfirmed tx
  // indistinguishable from one that never left, so a retry would swap/send a
  // second time. Keep the hash and flag it as broadcast.
  let broadcastHash: string | null = null;
  let journal:string|null=null;
  try {
    if(isKilled()||executionLedger().unresolved(false).length) return {ok:false,dryRun:false,hash:null,message:"킬 스위치/미확인 거래"};
    journal=executionLedger().beginAction(`evm:${tx.chain}:${purpose}`,false);
    const provider = new JsonRpcProvider(chain.rpc);
    const wallet = new Wallet(key, provider);
    const sent = await wallet.sendTransaction({ to: tx.to, data: tx.data, value, ...(tx.gas ? { gasLimit: BigInt(tx.gas) } : {}) });
    broadcastHash = sent.hash;
    await sent.wait(1, WAIT_TIMEOUT_MS);
    executionLedger().completeAction(journal,"confirmed",sent.hash);
    return { ok: true, dryRun: false, hash: sent.hash, message: "온체인 전송 완료" };
  } catch (e) {
    const msg = e instanceof Error ? e.message : "raw tx 실패";
    if(journal) { try { executionLedger().completeAction(journal,"unknown",broadcastHash,msg); } catch {} }
    if (broadcastHash) {
      return {
        ok: false, dryRun: false, hash: broadcastHash,
        message: `전송은 브로드캐스트됨(컨펌 확인 실패) — 재전송 금지, 익스플로러에서 확인: ${msg}`,
      };
    }
    return { ok: false, dryRun: false, hash: null, message: msg, ambiguous:!!journal };
  }
}


// Receipt-derived token transfer total, not aggregator quote. Missing receipt
// is deliberately unknown. ERC20 logs are matched to the exact token and wallet.
export async function confirmedTokenDelta(chain:string,hash:string,token:string,owner:string,decimals:number):Promise<number|null> {
  try {
    const provider=new JsonRpcProvider(CHAINS[chain].rpc);
    const receipt=await provider.getTransactionReceipt(hash);
    if(!receipt||receipt.status!==1)return null;
    const iface=new Interface(["event Transfer(address indexed from,address indexed to,uint256 value)"]);
    let total=0n;
    for(const log of receipt.logs){
      if(log.address.toLowerCase()!==token.toLowerCase())continue;
      try{
        const event=iface.parseLog(log);
        if(!event)continue;
        if(String(event.args.to).toLowerCase()===owner.toLowerCase())total+=BigInt(event.args.value);
        if(String(event.args.from).toLowerCase()===owner.toLowerCase())total-=BigInt(event.args.value);
      }catch{}
    }
    return Number(total)/10**decimals;
  }catch{return null;}
}


export async function confirmedSolTokenDelta(hash:string,mint:string,owner:string):Promise<number|null>{
  try{
    const {Connection}=await import("@solana/web3.js");
    const conn=new Connection(CHAINS.solana.rpc,"confirmed");
    const tx=await conn.getTransaction(hash,{commitment:"confirmed",maxSupportedTransactionVersion:0});
    if(!tx?.meta||tx.meta.err)return null;
    const sum=(rows:typeof tx.meta.preTokenBalances)=>(rows??[]).filter(b=>b.mint===mint&&b.owner===owner).reduce((a,b)=>a+Number(b.uiTokenAmount.amount)/10**b.uiTokenAmount.decimals,0);
    return sum(tx.meta.postTokenBalances)-sum(tx.meta.preTokenBalances);
  }catch{return null;}
}
