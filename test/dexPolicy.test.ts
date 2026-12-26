import {describe,it,expect,afterEach} from "vitest";
import {trustedRouter,boundedMinReceive} from "@/lib/dexPolicy";
const saved=process.env.DEX_ROUTER_ALLOWLIST;
afterEach(()=>{if(saved===undefined)delete process.env.DEX_ROUTER_ALLOWLIST;else process.env.DEX_ROUTER_ALLOWLIST=saved;});
describe("DEX independent policy",()=>{
  it("rejects unknown router without configured chain allowlist",()=>{delete process.env.DEX_ROUTER_ALLOWLIST;expect(trustedRouter("base","0x"+"1".repeat(40))).toBe(false);});
  it("allows only exact chain/router",()=>{const a="0x"+"a".repeat(40);process.env.DEX_ROUTER_ALLOWLIST=JSON.stringify({base:[a]});expect(trustedRouter("base",a.toUpperCase())).toBe(true);expect(trustedRouter("ethereum",a)).toBe(false);});
  it("rejects missing, over-slipped, or invalid minimum outputs",()=>{expect(boundedMinReceive("995","1000",.005)).toBe(true);expect(boundedMinReceive("900","1000",.005)).toBe(false);expect(boundedMinReceive("0","1000",.005)).toBe(false);expect(boundedMinReceive("abc","1000",.005)).toBe(false);});
});
