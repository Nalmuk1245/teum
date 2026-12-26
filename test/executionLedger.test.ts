import {describe,it,expect} from "vitest";
import {ExecutionLedger} from "@/lib/executionLedger";
import {mkdtempSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";

describe("Teum 2.0 ledger",()=>{
  it("all strategies share one atomic cap; open holdings count",()=>{
    const l=new ExecutionLedger(":memory:");
    expect(l.reserve("1","run","BTC",350,false,1000,()=>300)).toBeNull();
    expect(l.reserve("2","listing","ETH",351,false,1000,()=>300)).toMatch(/노출/);
    expect(l.reserve("2","listing","ETH",350,false,1000,()=>300)).toBeNull();
    expect(l.reserve("3","listing","BTC",1,false,1000,()=>0)).toMatch(/같은 코인/);
    l.finish("1","closed");
    expect(l.reserve("4","listing","SOL",10,false,1000,()=>300)).toBeNull();
    l.db.close();
  });
  it("paper and live reservations stay disjoint",()=>{
    const l=new ExecutionLedger(":memory:");
    expect(l.reserve("1","listing","ETH",100,true,100,()=>0)).toBeNull();
    expect(l.reserve("2","listing","ETH",100,false,100,()=>0)).toBeNull();
    expect(l.active(false)).toHaveLength(1);
    l.db.close();
  });
  it("an interrupted action survives restart and blocks entry until reconciliation",()=>{
    const file=path.join(mkdtempSync(path.join(tmpdir(),"teum-ledger-")),"ledger.sqlite");
    const a=new ExecutionLedger(file);
    expect(a.reserve("run","run","BTC",50,false,100,()=>0)).toBeNull();
    const act=a.beginAction("buy",false,"run");
    expect(a.reconcile(act,false,"not enough evidence yet")).toBe(false);
    a.db.close();
    const b=new ExecutionLedger(file);
    expect(b.unresolved(false)).toHaveLength(1);
    expect(b.reserve("other","listing","ETH",1,false,100,()=>0)).toMatch(/미확인/);
    expect(b.reconcile(act,false,"exchange receipt verified flat")).toBe(true);
    expect(b.reconcile("run",false,"exchange receipt verified flat")).toBe(true);
    expect(b.reserve("other","listing","ETH",1,false,100,()=>0)).toBeNull();
    b.db.close();
  });
  it("zero or nonfinite limits fail closed",()=>{
    const l=new ExecutionLedger(":memory:");
    expect(l.reserve("x","run","BTC",1,false,0,()=>0)).toMatch(/노출/);
    expect(l.reserve("y","run","BTC",NaN,false,100,()=>0)).not.toBeNull();
    l.db.close();
  });
});
