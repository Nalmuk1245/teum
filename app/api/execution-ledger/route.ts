import { NextResponse } from "next/server";
import { CONFIG } from "@/lib/config";
import { exposureState } from "@/lib/risk";
import { executionLedger } from "@/lib/executionLedger";
import { isKilled } from "@/lib/killswitch";
export const dynamic="force-dynamic";
export async function GET(){
  return NextResponse.json(exposureState());
}
export async function POST(req:Request){
  if(!CONFIG.DRY_RUN&&(!process.env.EXEC_TOKEN||req.headers.get("x-exec-token")!==process.env.EXEC_TOKEN))return NextResponse.json({error:"인증 필요"},{status:403});
  if(!isKilled())return NextResponse.json({error:"대조 전 킬 스위치 활성 필요"},{status:409});
  const b=await req.json().catch(()=>null);
  if(typeof b?.id!=="string"||typeof b?.evidence!=="string"||b.confirmed!==true||b.flat!==true||b.evidence.trim().length<10)return NextResponse.json({error:"거래소·지갑 실제 대조 증거와 명시적 확인 필요"},{status:400});
  if(!executionLedger().reconcile(b.id,CONFIG.DRY_RUN,b.evidence))return NextResponse.json({error:"대조 대상 없음/현재 실행 중"},{status:409});
  return NextResponse.json(exposureState());
}
