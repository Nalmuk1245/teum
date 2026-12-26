// Independent operator-controlled destination policy. Never trust a router
// allow-list supplied by the same quote API that supplied the calldata.
export function trustedRouters(chain:string): string[] {
  try {
    const list:unknown=JSON.parse(process.env.DEX_ROUTER_ALLOWLIST??"{}")[chain];
    return Array.isArray(list)?list.filter((v):v is string=>typeof v==="string"&&/^0x[0-9a-fA-F]{40}$/.test(v)).map(v=>v.toLowerCase()):[];
  } catch {return [];}
}
export function trustedRouter(chain:string, address:string):boolean {
  return trustedRouters(chain).includes(address.toLowerCase());
}
export function boundedMinReceive(min:string,quoted:string,slippage:number):boolean {
  if(!Number.isFinite(slippage)||slippage<0||slippage>=1)return false;
  try{
    const a=BigInt(min),b=BigInt(quoted);
    return a>0n&&b>0n&&a<=b&&a>=b*BigInt(Math.floor((1-slippage)*1_000_000))/1_000_000n;
  }catch{return false;}
}
