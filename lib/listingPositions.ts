// Independent position calculation: announcement lifetime must never determine
// whether real assets are counted. Match sales FIFO, separately by paper/live.
import type { ListingPlay } from "./listings";
export type ListingPosition = { base: string; where: string; usd: number; qty: number; unknown: boolean };
export function listingPositions(plays: ListingPlay[], dry: boolean): ListingPosition[] {
  const all: ListingPosition[] = [];
  for (const play of plays) {
    const events = [...(play.buys ?? []).map(b=>({b,buy:true})), ...(play.sells ?? []).map(b=>({b,buy:false}))].filter(e=>e.b.dry===dry).sort((a,b)=>a.b.ts-b.b.ts || Number(b.buy)-Number(a.buy));
    const lots: ListingPosition[] = [];
    for (const {b,buy} of events) {
      const qty: number = b.qty != null && Number.isFinite(b.qty) && b.qty>0 ? b.qty : 0;
      if (buy) {
        if (!Number.isFinite(b.usd) || b.usd<=0) continue;
        lots.push({base:play.base,where:b.where,usd:b.usd,qty,unknown:qty===0});
      } else {
        // Where possible preserve venue-specific lots; an explicit transfer can
        // change sell venue, so unmatched remainder consumes other known lots.
        let left=qty;
        const ordered=[...lots.filter(l=>l.where===b.where),...lots.filter(l=>l.where!==b.where)];
        for (const lot of ordered) {
          if (lot.unknown || left<=0 || lot.qty<=0) continue;
          const used=Math.min(left,lot.qty); lot.usd*=1-used/lot.qty; lot.qty-=used; left-=used;
        }
      }
    }
    all.push(...lots.filter(l=>l.unknown || l.qty>1e-12));
  }
  return all;
}
export function hasListingExposure(play: ListingPlay): boolean {
  return listingPositions([play],false).length>0 || listingPositions([play],true).length>0;
}
