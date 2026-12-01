// The reach worker (docs/sales-channels.md section 3e): every two minutes, in the API process next to the lead finder (SALES_FINDER=on, never
// under tests), it scans a few new open leads for the ways to reach them (scan.ts) and checks a few email addresses against the pages they
// came from (address-check.ts). One reader for both: robots.txt respected, public addresses only, one page per host every few seconds.
import type { Database } from "../../db.js";
import { createReader, type FetchImpl, type LookupImpl } from "../finder/fetch.js";
import { CHECK_BATCH, LEAD_BUDGET_MS, checkLead, dueFilter } from "./address-check.js";
import { SCAN_BATCH, SCAN_BUDGET_MS, scanAndSave, scanDueFilter } from "./scan.js";

export const REACH_POLL_MS = 2 * 60_000;

export type ReachWorkerOptions = { database: Database; env: { APP_ORIGIN: string }; fetchImpl?: FetchImpl; lookupImpl?: LookupImpl; hostGapMs?: number; pollMs?: number; now?: () => Date; log?: (line: Record<string, unknown>) => void };
export type ReachRound = { scanned: number; routesAdded: number; leadsChecked: number; checked: number; seen: number };
export type ReachWorker = { runOnce: () => Promise<ReachRound>; start: () => void; stop: () => Promise<void> };

export function createReachWorker(options: ReachWorkerOptions): ReachWorker {
  const database = options.database;
  const db = database.db;
  const reader = createReader({ origin: options.env.APP_ORIGIN, ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}), ...(options.lookupImpl ? { lookupImpl: options.lookupImpl } : {}), ...(options.hostGapMs !== undefined ? { hostGapMs: options.hostGapMs } : {}) });
  const log = options.log ?? ((line: Record<string, unknown>) => console.info(JSON.stringify(line)));
  const now = options.now ?? (() => new Date());
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<unknown> | undefined;
  let stopped = false;
  const budget = (ms: number) => AbortSignal.any([controller.signal, AbortSignal.timeout(ms)]);
  const failed = (event: string, leadId: unknown, error: unknown) => log({ level: "warn", event, leadId: String(leadId), message: (error instanceof Error ? error.message : String(error)).slice(0, 200) });

  async function runOnce(): Promise<ReachRound> {
    const at = now();
    reader.newRun();
    const round: ReachRound = { scanned: 0, routesAdded: 0, leadsChecked: 0, checked: 0, seen: 0 };
    for (const lead of await db.collection("opportunities").find(scanDueFilter(at), { sort: { createdAt: -1, _id: 1 }, limit: SCAN_BATCH }).toArray()) {
      if (stopped) break;
      try { round.routesAdded += (await scanAndSave(database, reader, lead, at, budget(SCAN_BUDGET_MS))).added; round.scanned++; }
      catch (error) { failed("sales.reach_scan.failed", lead._id, error); }
    }
    // Newest activity first: the leads someone is working on now (a draft written, a stage moved) are checked before old ones.
    for (const lead of await db.collection("opportunities").find(dueFilter(at), { sort: { updatedAt: -1, _id: 1 }, limit: CHECK_BATCH }).toArray()) {
      if (stopped) break;
      try { const result = await checkLead(db, reader, lead, at, budget(LEAD_BUDGET_MS)); round.leadsChecked++; round.checked += result.checked; round.seen += result.seen; }
      catch (error) { failed("sales.address_check.failed", lead._id, error); }
    }
    if (round.scanned || round.leadsChecked) log({ level: "info", event: "sales.reach.round", ...round });
    return round;
  }

  const tick = () => {
    if (stopped || running) return;
    running = runOnce().catch((error: unknown) => log({ level: "warn", event: "sales.reach.round_failed", message: (error instanceof Error ? error.message : String(error)).slice(0, 200) })).finally(() => { running = undefined; });
  };
  return {
    runOnce,
    start: () => { if (timer || stopped) return; tick(); timer = setInterval(tick, options.pollMs ?? REACH_POLL_MS); timer.unref(); },
    stop: async () => { stopped = true; if (timer) clearInterval(timer); controller.abort(); await running; },
  };
}
