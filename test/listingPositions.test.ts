import {describe,it,expect} from "vitest";
import {listingPositions,hasListingExposure} from "@/lib/listingPositions";
import type {ListingPlay,ListingBuy} from "@/lib/listings";
const b=(p:Partial<ListingBuy>={}):ListingBuy=>({where:"binance",usd:100,qty:10,price:10,ts:100,dry:false,...p});
const play=(buys:ListingBuy[],sells:ListingBuy[]=[]):ListingPlay=>({base:"ABC",venue:"upbit",announcedAt:0,overseas:true,opened:true,buys,sells});
describe("listing position lifetime",()=>{
  it("old unsold DEX buy remains in exposure",()=>{const p=play([b({where:"dex:ethereum"})]);expect(hasListingExposure(p)).toBe(true);expect(listingPositions([p],false)[0].usd).toBe(100);});
  it("partial actual sale releases proportional cost, not sale proceeds",()=>{const p=play([b()],[b({ts:200,qty:4,usd:80})]);expect(listingPositions([p],false)[0]).toMatchObject({qty:6,usd:60});});
  it("paper sales cannot close a real position",()=>{expect(listingPositions([play([b()],[b({ts:200,dry:true})])],false)[0].qty).toBe(10);});
  it("unknown fills remain reserved, even if a later sell is recorded",()=>{expect(listingPositions([play([b({qty:null})],[b({ts:200})])],false)[0].unknown).toBe(true);});
  it("fully sold position may archive",()=>{expect(hasListingExposure(play([b()],[b({ts:200})]))).toBe(false);});
});
