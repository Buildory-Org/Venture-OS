// The outreach pool (docs/sales-channels.md section 3b): which of a person's mailboxes an email goes from.
//
// Cold email (a first message or the follow-up) goes from the person's mailboxes for the venture that allow it (`settings.outreach`, on by
// default; off for the main domain's mailbox). A lead stays on one mailbox: its follow-up, and any other version, goes from the mailbox
// its first email went from. Otherwise the sends rotate: the mailbox with the most room left today goes first, skipping one that is paused
// (bounces, the mail server's push-back, a refused password), full for the day (its warm-up limit, up to its own ceiling `dailyLimit`), or,
// for an automatic send, from a domain without SPF or DMARC. The send queue also waits for a mailbox's turn (its spacing); a person's own
// "Send now" doesn't. An answer to someone who wrote goes from the mailbox they wrote to; the one answer the send queue sends by itself (a
// yes to the practice sample, docs/sales-autopilot.md rule 10) waits there for a pause to end and for SPF and DMARC, never for the warm-up
// limit or the cold spacing (an answer isn't cold email).
import { DEFAULT_MAILBOX_DAILY_LIMIT } from "@venture-studio/contracts";
import type { AppDocument } from "../../db.js";
import { AppError } from "../../errors.js";
import type { SalesCtx } from "../ctx.js";
import type { WorkCalendar } from "../workdays.js";
import { WORK_START_HOUR, localDay, localMoment, nextWorkingDate } from "../workdays.js";
import { chooseSendAccount, missingSecrets, pickSendAccount, usableAccounts, type ChannelEnv } from "./accounts.js";
import { MAILBOX_DAYS, guardOf, isCold, mailboxDayLimit, pausedNow, recordsProblem, senderRecordsFor } from "./mailbox-guard.js";

/** Cold email may go from this mailbox (it is in the outreach pool). */
export const coldAllowed = (account: AppDocument): boolean => account.kind === "email" && (account.settings as { outreach?: unknown } | undefined)?.outreach !== false;
/** The most cold emails a day the mailbox sends once warmed up. */
export function ceilingOf(account: AppDocument): number {
  const value = Number((account.settings as { dailyLimit?: unknown } | undefined)?.dailyLimit);
  return Number.isInteger(value) && value >= 1 ? Math.min(value, 200) : DEFAULT_MAILBOX_DAILY_LIMIT;
}

export const REPLIES_ONLY = (account: AppDocument) => `${String(account.label || "That mailbox")} is set to replies only: first messages and follow-ups don't go from it (turn on Cold email for it in Sales > Channels, or let the app pick)`;
export const NO_COLD_MAILBOX = "None of your mailboxes for this venture sends cold email: turn on Cold email for one in Sales > Channels";

export type MailboxDay = { account: AppDocument; sent: number; limit: number; room: number; paused?: { until: Date; reason: string } | undefined; turn?: Date | undefined };

/** Each mailbox's day: cold emails sent today, its limit today (the warm-up limit up to its ceiling), the room left, a pause, its turn. */
export async function mailboxDays(ctx: Pick<SalesCtx, "db">, accounts: AppDocument[], now: Date, cal: WorkCalendar): Promise<MailboxDay[]> {
  if (!accounts.length) return [];
  const day = localDay(now, cal);
  const rows = await ctx.db.collection(MAILBOX_DAYS).find({ _id: { $in: accounts.map((account) => `${String(account._id)}:${day}`) } as never }).toArray();
  const sentOf = new Map(rows.map((row) => [String(row.accountId), Number(row.count ?? 0)]));
  return Promise.all(accounts.map(async (account) => {
    const limit = await mailboxDayLimit(ctx.db, account, ceilingOf(account), day, cal);
    const sent = sentOf.get(String(account._id)) ?? 0;
    const pause = pausedNow(account, now);
    return { account, sent, limit, room: Math.max(0, limit - sent), ...(pause ? { paused: { until: pause.until, reason: pause.reason } } : {}), ...(guardOf(account).nextAt ? { turn: guardOf(account).nextAt } : {}) };
  }));
}

/** The mailbox this lead's emails went from (its latest email that went through a mailbox), or, for an answer, the one it wrote to. */
async function stickyId(ctx: SalesCtx, leadId: string, inbound: boolean): Promise<string | undefined> {
  const row = await ctx.db.collection("sales_activities").find(
    { workspaceId: ctx.workspaceId, leadId, kind: "email", ...(inbound ? {} : { direction: "out" }), "message.accountId": { $type: "string" } },
    { projection: { message: 1, direction: 1 } },
  ).sort({ at: -1 }).limit(inbound ? 5 : 1).toArray();
  const pick = inbound ? row.find((activity) => activity.direction === "in") ?? row[0] : row[0];
  return pick ? String(pick.message.accountId) : undefined;
}

export type MailboxPick =
  | { account: AppDocument; how: "named" | "sticky" | "rotation" | "only"; pool: number }
  /** The send queue waits: `sticky`, only this email waits (it keeps its mailbox); otherwise every email of the sender does. */
  | { wait: Date; why: "paused" | "full" | "turn" | "records"; sticky: boolean; pool: number; problem?: string; account?: AppDocument };

const nextMorning = (now: Date, cal: WorkCalendar) => localMoment(nextWorkingDate(localDay(now, cal), cal), WORK_START_HOUR, 0, cal);
const earliest = (dates: Date[]) => new Date(Math.min(...dates.map((date) => date.getTime())));

type PickInput = { ventureId: string; leadId: string; purpose: unknown; accountId?: string | undefined; now: Date; cal: WorkCalendar; queue?: boolean; auto?: boolean; env?: Pick<ChannelEnv, "BETTER_AUTH_SECRET"> | undefined };

/**
 * Why the send queue waits for this one mailbox (the email keeps it): paused, full for the day, its turn not come, or missing records. An
 * answer (not cold) waits only for a pause and the records.
 */
async function waitFor(ctx: Pick<SalesCtx, "db">, day: MailboxDay, input: PickInput, pool: number): Promise<MailboxPick | undefined> {
  const at = { sticky: true as const, pool, account: day.account };
  const cold = isCold(input.purpose);
  if (day.paused) return { wait: day.paused.until, why: "paused", ...at };
  if (cold && day.room <= 0) return { wait: nextMorning(input.now, input.cal), why: "full", ...at };
  if (cold && day.turn && day.turn.getTime() > input.now.getTime()) return { wait: day.turn, why: "turn", ...at };
  if (input.auto) {
    const problem = recordsProblem(day.account, await senderRecordsFor(ctx.db, day.account, input.now));
    if (problem) return { wait: new Date(input.now.getTime() + 6 * 3_600_000), why: "records", problem, ...at };
  }
  return undefined;
}

/**
 * The mailbox an email goes from. `accountId`: the one a person named. `queue`: the send queue asks (it waits for a paused or full
 * mailbox and for a mailbox's turn; a person's "Send now" goes now, from the best mailbox it can). `auto`: nobody read it, so its domain
 * must publish SPF and DMARC. `env`: a mailbox whose saved password can't be read is left out of the rotation. Throws AppError 409 with
 * the reason when nothing can send it.
 */
export async function pickMailbox(ctx: SalesCtx, input: PickInput): Promise<MailboxPick> {
  const cold = isCold(input.purpose);
  if (input.accountId) {
    const account = await pickSendAccount(ctx, input.ventureId, "email", input.accountId);
    if (cold && !coldAllowed(account)) throw new AppError(409, "CONFLICT", REPLIES_ONLY(account));
    // The person's whole pool still counts: when this mailbox stops, their other emails go on from the others.
    const pool = Math.max(1, (await usableAccounts(ctx, input.ventureId, "email")).filter(coldAllowed).length);
    if (input.queue) {
      const wait = await waitFor(ctx, (await mailboxDays(ctx, [account], input.now, input.cal))[0]!, input, pool);
      if (wait) return wait;
    }
    return { account, how: "named", pool };
  }
  const usable = await usableAccounts(ctx, input.ventureId, "email");
  if (!usable.length) throw new AppError(409, "CONFLICT", "No email account is connected for you in this venture: connect one in Sales > Channels, or send it yourself and mark it sent");
  // An answer goes from the mailbox the lead wrote to (or the default, or any of the person's mailboxes).
  if (!cold) {
    const id = await stickyId(ctx, input.leadId, true);
    const wrote = usable.find((account) => String(account._id) === id);
    const account = wrote ?? chooseSendAccount(usable, input.ventureId) ?? usable[0]!;
    if (input.queue) {
      const wait = await waitFor(ctx, (await mailboxDays(ctx, [account], input.now, input.cal))[0]!, input, usable.length);
      if (wait) return wait;
    }
    return { account, how: wrote ? "sticky" : "only", pool: usable.length };
  }
  const coldOnes = usable.filter(coldAllowed);
  if (!coldOnes.length) throw new AppError(409, "CONFLICT", NO_COLD_MAILBOX);
  // A mailbox whose saved password can't be read would only fail: the others send (when none can, the send says why).
  const readable = input.env ? coldOnes.filter((account) => !missingSecrets(input.env!, account).length) : coldOnes;
  const pool = readable.length ? readable : coldOnes;
  const days = await mailboxDays(ctx, pool, input.now, input.cal);

  // The lead stays on the mailbox its first email went from, while that mailbox is still in the pool: the queue waits for it.
  const id = await stickyId(ctx, input.leadId, false);
  const mine = days.find((day) => String(day.account._id) === id);
  if (mine) {
    if (input.queue) {
      const wait = await waitFor(ctx, mine, input, pool.length);
      if (wait) return wait;
    }
    return { account: mine.account, how: "sticky", pool: pool.length };
  }

  // Rotation: the mailbox with the most room left today, then the one whose turn came first, then by name.
  const order = (a: MailboxDay, b: MailboxDay) => b.room - a.room || (a.turn?.getTime() ?? 0) - (b.turn?.getTime() ?? 0) || String(a.account.label ?? "").localeCompare(String(b.account.label ?? ""));
  const open = days.filter((day) => !day.paused && day.room > 0);
  if (!input.queue) {
    // A person's own send goes now: from the best open mailbox, else the one with the most room (a pause then says why it didn't go).
    const best = [...(open.length ? open : days)].sort(order)[0]!;
    return { account: best.account, how: pool.length === 1 ? "only" : "rotation", pool: pool.length };
  }
  if (!open.length) {
    const paused = days.filter((day) => day.paused);
    // Every mailbox paused: the earliest pause ends first. Any full one: tomorrow morning (a paused one may end sooner).
    const ends = [...paused.map((day) => day.paused!.until), ...(paused.length < days.length ? [nextMorning(input.now, input.cal)] : [])];
    return { wait: earliest(ends), why: paused.length === days.length ? "paused" : "full", sticky: false, pool: pool.length };
  }
  let candidates = open;
  if (input.auto) {
    // Nobody reads an automatic email before it goes: only a domain that publishes SPF and DMARC sends it.
    const checked = await Promise.all(open.map(async (day) => ({ day, problem: recordsProblem(day.account, await senderRecordsFor(ctx.db, day.account, input.now)) })));
    candidates = checked.filter((entry) => !entry.problem).map((entry) => entry.day);
    const problem = checked.find((entry) => entry.problem)?.problem;
    if (!candidates.length) return { wait: new Date(input.now.getTime() + 6 * 3_600_000), why: "records", sticky: false, pool: pool.length, ...(problem ? { problem } : {}), account: open[0]!.account };
  }
  const ready = candidates.filter((day) => !day.turn || day.turn.getTime() <= input.now.getTime());
  if (!ready.length) return { wait: earliest(candidates.map((day) => day.turn!)), why: "turn", sticky: false, pool: pool.length };
  const best = ready.sort(order)[0]!;
  return { account: best.account, how: pool.length === 1 ? "only" : "rotation", pool: pool.length };
}
