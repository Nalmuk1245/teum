// Durable pre-flight reservations and action journal. Node 24's built-in SQLite;
// no third-party DB driver. All admission checks run in one IMMEDIATE transaction.
const { DatabaseSync }=process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
import { mkdirSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export type Reservation = { id: string; kind: "run" | "listing"; base: string; usd: number; dry: number; status: "reserved" | "unknown" | "closed"; session: string };
export type JournalState = "pending" | "confirmed" | "rejected" | "unknown";
export class ExecutionLedger {
  readonly db: import("node:sqlite").DatabaseSync;
  readonly session = randomUUID();
  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS reservations(id TEXT PRIMARY KEY, kind TEXT NOT NULL, base TEXT NOT NULL, usd REAL NOT NULL, dry INTEGER NOT NULL, status TEXT NOT NULL, session TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, note TEXT);
      CREATE TABLE IF NOT EXISTS actions(id TEXT PRIMARY KEY, reservation_id TEXT, action TEXT NOT NULL, status TEXT NOT NULL, dry INTEGER NOT NULL, session TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, reference TEXT, note TEXT);`);
  }
  active(dry: boolean): Reservation[] {
    return this.db.prepare("SELECT id,kind,base,usd,dry,status,session FROM reservations WHERE dry=? AND status!='closed'").all(Number(dry)) as unknown as Reservation[];
  }
  unresolved(dry: boolean) {
    return this.db.prepare("SELECT id, reservation_id, action, status, reference, note, updated_at FROM actions WHERE dry=? AND (status='unknown' OR (status='pending' AND session!=?)) ORDER BY created_at").all(Number(dry), this.session);
  }
  reserve(id: string, kind: Reservation["kind"], base: string, usd: number, dry: boolean, cap: number, existing: (active: Reservation[]) => number): string | null {
    if (!Number.isFinite(usd) || usd <= 0 || !Number.isFinite(cap) || cap < 0) return "잘못된 자금 한도";
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const active = this.active(dry);
      if(active.some(r=>r.base===base)){this.db.exec("ROLLBACK");return "같은 코인에 진행 중인 거래 예약 존재";}
      const orphan = active.some(r => r.status === "unknown" || r.session !== this.session);
      if (!dry && (orphan || this.unresolved(dry).length)) { this.db.exec("ROLLBACK"); return "미확인 거래 존재 — 거래소 대조 후 신규 진입 허용"; }
      const total = existing(active) + active.reduce((sum, r) => sum + r.usd, 0);
      if (!Number.isFinite(total) || total + usd > cap) { this.db.exec("ROLLBACK"); return "통합 총 노출 한도 초과"; }
      const now = Date.now();
      this.db.prepare("INSERT INTO reservations VALUES(?,?,?,?,?,?,?,?,?,NULL)").run(id, kind, base, usd, Number(dry), "reserved", this.session, now, now);
      this.db.exec("COMMIT");
      return null;
    } catch(e) { this.db.exec("ROLLBACK"); throw e; }
  }
  finish(id: string, status: "closed" | "unknown", note = "") {
    this.db.prepare("UPDATE reservations SET status=?,updated_at=?,note=? WHERE id=? AND status!='closed'").run(status, Date.now(), note, id);
  }
  beginAction(action: string, dry: boolean, reservationId: string | null = null) {
    const id = randomUUID(), now = Date.now();
    this.db.prepare("INSERT INTO actions VALUES(?,?,?,?,?,?,?,?,NULL,NULL)").run(id, reservationId, action, "pending", Number(dry), this.session, now, now);
    return id;
  }
  completeAction(id: string, status: Exclude<JournalState,"pending">, reference: string | null = null, note = "") {
    this.db.prepare("UPDATE actions SET status=?,reference=?,note=?,updated_at=? WHERE id=? AND status='pending'").run(status, reference, note, Date.now(), id);
  }
  // Reconciliation is deliberately explicit. Never silently clear a current
  // in-flight submission. External statement/balance evidence must be checked.
  reconcile(id: string, dry: boolean, note: string): boolean {
    if (note.trim().length < 10) return false;
    const now = Date.now();
    const a = this.db.prepare("UPDATE actions SET status='reconciled',note=?,updated_at=? WHERE id=? AND dry=? AND (status='unknown' OR (status='pending' AND session!=?))").run(note,now,id,Number(dry),this.session);
    const r = this.db.prepare("UPDATE reservations SET status='closed',note=?,updated_at=? WHERE id=? AND dry=? AND (status='unknown' OR (status='reserved' AND session!=?))").run(note,now,id,Number(dry),this.session);
    return Number(a.changes)+Number(r.changes)>0;
  }
}
const globalLedger = globalThis as unknown as { __teumLedger?: ExecutionLedger };
export function executionLedger(): ExecutionLedger {
  if (!globalLedger.__teumLedger) {
    const dir = path.join(process.cwd(),"data");
    mkdirSync(dir,{recursive:true});
    globalLedger.__teumLedger = new ExecutionLedger(path.join(dir,"execution-v2.sqlite"));
  }
  return globalLedger.__teumLedger;
}
