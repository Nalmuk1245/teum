import { NextResponse } from "next/server";
import { CONFIG } from "@/lib/config";
import { killState } from "@/lib/killswitch";
import { setEngineKill } from "@/lib/runEngine";

export const dynamic = "force-dynamic";

export async function GET() {
  return NextResponse.json(killState());
}

export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as { killed?: boolean };
  if(typeof body?.killed!=="boolean")return NextResponse.json({message:"killed boolean 필요"},{status:400});
  if(!body.killed&&!CONFIG.DRY_RUN&&(!process.env.EXEC_TOKEN||req.headers.get("x-exec-token")!==process.env.EXEC_TOKEN))return NextResponse.json({message:"해제 인증 필요"},{status:403});
  setEngineKill(body.killed);
  return NextResponse.json(killState());
}
