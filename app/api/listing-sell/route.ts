import { NextResponse } from "next/server";
import { CONFIG } from "@/lib/config";
import { isKilled } from "@/lib/killswitch";
import { binanceSpot, bybitOrder, okxOrder, upbitOrder, bithumbOrder } from "@/lib/orders";
import { acquireSell, releaseSell } from "@/lib/sellLock";
import { getPlay, recordListingSell } from "@/lib/listings";
import { CEXDEX_CHAINS, swapDex, dexConfigured, approveDex, rawAmount } from "@/lib/dex";
import { sendRawEvmTx, walletAddress, confirmedTokenDelta } from "@/lib/wallet";
import { resolveToken } from "@/lib/tokenResolve";
import { recordTrade } from "@/lib/trades";
import { listingPositions } from "@/lib/listingPositions";
import { executionLedger } from "@/lib/executionLedger";
import { recordPnl } from "@/lib/risk";
import { fetchUsdKrw } from "@/lib/exchanges";
import { notifyNow } from "@/lib/telegram";

export const dynamic = "force-dynamic";

// 상장따리 원클릭 매도 — 산 곳에서 되팔거나(펌핑 실현) 업비트 개장 후 KR 매도.
// qty를 안 주면 이 플레이에서 기록된 매수 수량 합(− 기매도)을 다 판다.
export async function POST(req: Request) {
  let journal:string|null=null,lock:{base:string;where:string;owner:string}|null=null;
  try {
    const body = (await req.json().catch(() => ({}))) as { base?: string; where?: string; qty?: number };
    const base = body.base?.toUpperCase();
    const where = body.where?.toLowerCase();
    if (!base || !where) return NextResponse.json({ ok: false, message: "base + where 필요" }, { status: 400 });
    if (isKilled()) return NextResponse.json({ ok: false, message: "킬 스위치 활성" }, { status: 423 });
    if (!CONFIG.DRY_RUN) {
      const token = process.env.EXEC_TOKEN;
      if (!token || req.headers.get("x-exec-token") !== token) {
        return NextResponse.json({ ok: false, message: "인증 실패 (EXEC_TOKEN)" }, { status: 403 });
      }
    }

    const play = getPlay(base);
    if(!CONFIG.DRY_RUN && executionLedger().unresolved(false).length)return NextResponse.json({ok:false,message:"미확인 거래 먼저 대조"},{status:409});
    const positions=play?listingPositions([play],CONFIG.DRY_RUN):[];
    if(positions.some(p=>p.unknown))return NextResponse.json({ok:false,message:"매수 체결량 먼저 확인"},{status:409});
    const bought=positions.reduce((a,p)=>a+p.qty,0);
    let qty=Number(body.qty??bought);
    if(!Number.isFinite(qty)||qty<=0||(bought>0&&qty>bought+1e-12))return NextResponse.json({ok:false,message:"매도 가능 수량 초과 또는 미입력"},{status:400});
    const owner=`manual-sell:${Date.now()}`;
    if(!acquireSell(where,base,owner))return NextResponse.json({ok:false,message:"같은 자산 매도 진행 중"},{status:409});
    lock={base,where,owner};
    let ok = false, dryRun = CONFIG.DRY_RUN, proceeds: number | null = null, message = "", tx: string | undefined;

    if (where.startsWith("dex:")) {
      const chain = where.slice(4);
      const uni = CEXDEX_CHAINS.find((u) => u.chain === chain);
      if (!uni) return NextResponse.json({ ok: false, message: `미지원 체인: ${chain}` }, { status: 400 });
      const t = await resolveToken(base);
      const c = t?.contracts[chain as "ethereum" | "bsc" | "base"];
      if (!c) return NextResponse.json({ ok: false, message: `${base}: ${chain} 컨트랙트 해석 실패` }, { status: 400 });
      if (CONFIG.DRY_RUN) {
        ok = true; message = `DEX 매도 (모의) — ${qty} ${base} → ${uni.quote.symbol}`;
        proceeds = t?.priceUsd ? qty * t.priceUsd : null;
      } else {
        if (!dexConfigured()) return NextResponse.json({ ok: false, message: "OKX_WEB3 키 없음" });
        const walletAddr = walletAddress();
        if (!walletAddr) return NextResponse.json({ ok: false, message: "개인지갑 키 없음" });
        const ap=await approveDex(chain,c.address,rawAmount(qty,c.decimals).toString());
        if(!ap)return NextResponse.json({ok:false,message:"토큰 승인 정책 검증 실패"});
        const ar=await sendRawEvmTx({chain,to:ap.to,data:ap.data},[ap.to],0n,"approve");
        if(!ar.ok)return NextResponse.json({ok:false,tx:ar.hash,ambiguous:ar.ambiguous,message:ar.message});
        const swap = await swapDex(chain, { address: c.address, decimals: c.decimals }, uni.quote, qty, CONFIG.MAX_SLIPPAGE_PCT / 100, walletAddr);
        if (!swap) return NextResponse.json({ ok: false, message: "swap 캘리데이터 조회 실패" });
        journal=executionLedger().beginAction(`listing-sell:${base}:${where}`,false);
        const res = await sendRawEvmTx({ chain, to: swap.to, data: swap.data, value: swap.value, gas: swap.gas }, [swap.to]);
        ok = res.ok; dryRun = false; message = res.message ?? ""; tx = res.hash ?? undefined;
        if(!res.ok){
          executionLedger().completeAction(journal,res.ambiguous||res.hash?"unknown":"rejected",res.hash,res.message);journal=null;
          return NextResponse.json({ok:false,tx:res.hash,ambiguous:res.ambiguous,message:res.message});
        }
        proceeds=res.hash?await confirmedTokenDelta(chain,res.hash,uni.quote.address,walletAddr,uni.quote.decimals):null;
        const actual=res.hash?await confirmedTokenDelta(chain,res.hash,c.address,walletAddr,c.decimals):null;
        if(!(proceeds&&proceeds>0&&actual&&actual<0))throw new Error("DEX 매도 실제 체결량/수령액 확인 필요");
        qty=-actual;
      }
    } else {
      if(!["binance","bybit","okx","upbit","bithumb"].includes(where))return NextResponse.json({ok:false,message:"지원 안 하는 매도처"},{status:400});
      if(isKilled())return NextResponse.json({ok:false,message:"킬 스위치 활성"},{status:423});
      journal=executionLedger().beginAction(`listing-sell:${base}:${where}`,CONFIG.DRY_RUN);
      const r=where==="binance"?await binanceSpot(base,"SELL",{qty}):where==="bybit"?await bybitOrder(base,"SELL",{qty}):where==="okx"?await okxOrder(base,"SELL",{qty}):where==="upbit"?await upbitOrder(base,"ask",{volume:qty}):await bithumbOrder(base,"ask",qty);
      if(!r.ok||(!r.dryRun&&(!(r.filledQty&&r.filledQty>0)||r.quoteFilled==null))){
        const unknown=!!r.ambiguous||r.ok;
        executionLedger().completeAction(journal,unknown?"unknown":"rejected",r.id,r.message);journal=null;
        return NextResponse.json({ok:false,ambiguous:unknown,orderId:r.id,message:r.message});
      }
      ok=true;dryRun=r.dryRun;message=r.message;qty=r.filledQty??qty;proceeds=r.quoteFilled??null;tx=r.id??undefined;
      if(!dryRun&&["upbit","bithumb"].includes(where)&&proceeds!=null){
        const fx=await fetchUsdKrw(where as "upbit"|"bithumb");
        if(!fx||fx<=0)throw new Error("KRW 매도 환산 미확인 — 수동 대조");
        proceeds/=fx;
      }
    }

    if (ok) {
      recordListingSell(base, { where, usd: proceeds ?? 0, qty, price: proceeds ? proceeds / qty : null, ts: Date.now(), dry: dryRun, tx: tx ?? undefined });
      const ordered=[...positions.filter(p=>p.where===where),...positions.filter(p=>p.where!==where)];
      let left=qty,buyUsd=0;
      for(const p of ordered){const used=Math.min(left,p.qty);if(p.qty>0)buyUsd+=p.usd*used/p.qty;left-=used;if(left<=0)break;}
      const boughtQty=qty;
      const knownCost=left<=1e-12&&buyUsd>0;
      if(!dryRun && knownCost && proceeds!=null)recordPnl(proceeds-buyUsd);
      if(journal){executionLedger().completeAction(journal,"confirmed",tx??null,message);journal=null;}
      // tx 이력: 이 플레이의 온체인 매수 + 이번 매도.
      const txList = [
        ...(play?.buys ?? []).filter((b) => b.tx).map((b) => ({ step: `매수 ${b.where}`, hash: b.tx!, url: null })),
        ...(tx ? [{ step: `매도 ${where}`, hash: tx, url: null }] : []),
      ];
      void recordTrade({
        ts: Date.now(), base, kind: "listing", route: `${play?.buys?.[0]?.where ?? "?"} → ${where}`,
        sizeUsd: buyUsd || qty * (proceeds && qty ? proceeds / qty : 0),
        detectedNetPct: play?.peakPct ?? 0,
        realizedNetPct: !dryRun && proceeds != null && knownCost
          ? ((proceeds - buyUsd) / buyUsd) * 100 : null,
        realizedPnlUsd: !dryRun && proceeds != null && knownCost
          ? proceeds - buyUsd : null,
        hedged: false, dryRun, status: "done", note: "상장따리",
        qty: qty > 0 ? qty : null,
        entryPriceUsd: boughtQty > 0 && buyUsd > 0 ? buyUsd / boughtQty : null,
        exitPriceUsd: proceeds != null && qty > 0 ? proceeds / qty : null,
        buyUsd: buyUsd > 0 ? buyUsd : null,
        sellUsd: proceeds,
        spotPnlUsd: proceeds != null && knownCost ? proceeds - buyUsd : null,
        txs: txList.length ? txList : undefined,
      });
      if (!dryRun) void notifyNow(`💰 상장따리 매도 — <b>${base}</b> ${qty} @ ${where}${tx ? `\ntx: ${tx}` : ""}`);
    }
    return NextResponse.json({ ok, dryRun, qty, proceeds, tx, message });
  } catch (e) {
    if(journal)try{executionLedger().completeAction(journal,"unknown",null,String(e));}catch{}
    return NextResponse.json({ ok: false, message: e instanceof Error ? e.message : "listing-sell failed" }, { status: 500 });
  } finally {if(lock)releaseSell(lock.where,lock.base,lock.owner);}
}
