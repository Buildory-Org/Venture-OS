// The practice samples on leads (docs/sales-samples.md). For a venture that opens with a sample (Edithood: a short reel cut from a
// creator's own public video), the reel is a Google Drive link on the lead. Claude or a person attaches it; the app opens the link the way
// the creator will, signed out, and keeps what it saw; a person approves it for sending (never Claude); a sent message that carries the
// link marks it shared. With the venture's "First messages wait for an approved sample" setting, no first message is written by the
// autopilot or sent by the app before that approval (drafts.ts sendBlocker, autopilot/runner.ts). Only the one approved link may appear
// in a message Claude writes, and only in a reply (message-rules.ts).
//
// Making one (section 7): the Samples board lists the leads that want a sample (approved for contact, reachable now, uploading steadily, no
// sample yet), at most the venture's number a week; the engine chat starts one, says where it is, and attaches it or drops the lead.
import { SAMPLE_CHECK_STATES, SAMPLE_MIN_UPLOADS, SAMPLE_STATES, SENDABLE_SAMPLE_STATES, driveFileId, driveViewLink, type SampleCheckState, type SampleJobStep, type SampleState, type sampleDropInputSchema, type sampleInputSchema, type sampleProgressInputSchema, type sampleStartInputSchema } from "@venture-studio/contracts";
import type { Document } from "mongodb";
import type { z } from "zod";
import type { AppDocument } from "../db.js";
import { AppError } from "../errors.js";
import { forbidClaude, forbidden, notFound, ventureScope } from "./access.js";
import { auditSales, type SalesCtx } from "./ctx.js";
import { defined, requireLeadEditor } from "./leads.js";
import { normalizeStage } from "./rules.js";
import { loadSettings, type SalesSettings } from "./settings.js";
import { reachChannels, reachableFilter } from "./autopilot/write.js";

export const SAMPLE_CHECK_MS = 10_000;
/** What a link check saw. Injected in tests (useSampleCheckForTests); the real one asks Google. */
export type SampleCheck = (link: string, signal: AbortSignal) => Promise<SampleCheckState>;

const GOOGLE_HOST = /(^|\.)google\.com$/i;
/**
 * Opens a Drive link as someone who isn't signed in: no cookies, redirects followed by hand (at most 3, Google's hosts only). A 200 means the
 * file opens for anyone with the link; a hop to Google's sign-in page (or a 401/403) means it is shared with named people only; a 404 means
 * it doesn't open signed out: Drive says "not found" both for a deleted file and for one that isn't shared as "Anyone with the link". Anything else, or no answer within 10 seconds, is "unreadable": the link is kept, and approving it checks again.
 */
export const checkDriveLink: SampleCheck = async (link, signal) => {
  let current = link;
  try {
    for (let hop = 0; hop <= 3; hop++) {
      const response = await fetch(current, { redirect: "manual", signal, headers: { accept: "text/html", "user-agent": "VentureStudioOS-sample-check/1.0" } });
      void response.body?.cancel().catch(() => undefined);
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (!location) return "unreadable";
        const next = new URL(location, current);
        if (next.hostname === "accounts.google.com" || /servicelogin|signin/i.test(next.pathname)) return "sign_in";
        if (next.protocol !== "https:" || !GOOGLE_HOST.test(next.hostname)) return "unreadable";
        current = next.href;
        continue;
      }
      if (response.status === 200) return "opens";
      if (response.status === 404 || response.status === 410) return "missing";
      if (response.status === 401 || response.status === 403) return "sign_in";
      return "unreadable";
    }
    return "unreadable";
  } catch {
    return "unreadable";
  }
};
let checker: SampleCheck = checkDriveLink;
/** Tests replace the link check (no network); called with nothing, it puts the real one back. */
export function useSampleCheckForTests(check?: SampleCheck) { checker = check ?? checkDriveLink; }
export const checkSampleLink = (link: string): Promise<SampleCheckState> => checker(link, AbortSignal.timeout(SAMPLE_CHECK_MS));

/** What each check result means, for messages to people. */
export const CHECK_WORDS: Record<SampleCheckState, string> = {
  opens: "opens for anyone with the link",
  sign_in: "asks for a sign-in: in Drive, share it as \"Anyone with the link\"",
  // Google answers 404 to a signed-out visitor both for a deleted file and for one that isn't shared as "Anyone with the link".
  missing: "doesn't open for someone who isn't signed in (Drive says not found): it isn't shared as \"Anyone with the link\", or it was deleted",
  unreadable: "couldn't be checked just now",
};

/** The lead's sample when it may go out in a message (a person approved it, or it was shared already), else undefined. */
export function sendableSample(lead: AppDocument): { link: string; video: string; state: SampleState } | undefined {
  const sample = lead.sample as { link?: unknown; video?: unknown; state?: unknown } | undefined;
  if (!sample || typeof sample.link !== "string" || !SENDABLE_SAMPLE_STATES.includes(sample.state as SampleState)) return undefined;
  return { link: sample.link, video: typeof sample.video === "string" ? sample.video : "", state: sample.state as SampleState };
}

const httpUrl = (value: string) => { try { const url = new URL(value); return url.protocol === "https:" || url.protocol === "http:"; } catch { return false; } };

/**
 * Attaches a sample to the lead, or replaces the one it has. The link must be a Drive file link; it is kept in one form
 * (https://drive.google.com/file/d/<id>/view) and checked signed out. The same link again keeps its approval; a different one waits for a
 * person's approval again (its version goes up unless one is given).
 */
export async function attachSample(ctx: SalesCtx, lead: AppDocument, input: z.infer<typeof sampleInputSchema>): Promise<AppDocument> {
  requireLeadEditor(ctx, lead, "attach a sample to this lead");
  if (lead.doNotContact) throw new AppError(409, "CONFLICT", "This lead is on the do-not-contact list: no sample goes to it");
  const job = lead.sampleJob as Record<string, unknown> | undefined;
  if (job?.state === "dropped" && ctx.via === "claude") throw new AppError(409, "CONFLICT", `This lead was dropped from the samples list${job.reason ? ` (${String(job.reason)})` : ""}: a person puts it back first`);
  const fileId = driveFileId(input.link);
  if (!fileId) throw new AppError(400, "BAD_REQUEST", "The sample link must be a Google Drive file link (drive.google.com/file/d/… or drive.google.com/open?id=…), shared as \"Anyone with the link\"");
  const video = input.video?.trim() ?? "";
  if (video && !httpUrl(video)) throw new AppError(400, "BAD_REQUEST", "video must be the web address of the creator's video the sample was cut from");
  const link = driveViewLink(fileId);
  const now = new Date();
  const check = await checkSampleLink(link);
  const previous = lead.sample as Record<string, any> | undefined;
  const sameLink = previous?.link === link;
  // The same link again keeps its approval, as long as it still opens for anyone.
  const keepsApproval = sameLink && SENDABLE_SAMPLE_STATES.includes(previous?.state) && check === "opens";
  const version = input.version ?? (sameLink ? Number(previous?.version ?? 1) : previous ? Math.min(9, Number(previous.version ?? 1) + 1) : 1);
  const sample = defined({
    link, video: video || (sameLink ? String(previous?.video ?? "") : ""), version, note: input.note ?? (sameLink ? String(previous?.note ?? "") : ""),
    state: (keepsApproval ? previous!.state : "to_approve") as SampleState, check: { state: check, at: now },
    attachedAt: now, attachedBy: ctx.actor.id, attachedVia: ctx.via,
    approvedAt: keepsApproval ? previous!.approvedAt : undefined, approvedBy: keepsApproval ? previous!.approvedBy : undefined, sharedAt: keepsApproval ? previous!.sharedAt : undefined,
  });
  // Written only over the sample read before the check (a person may have approved or removed it meanwhile): else 409, nothing overwritten.
  const unchanged = previous ? { "sample.link": previous.link, "sample.state": previous.state, "sample.attachedAt": previous.attachedAt } : { sample: { $exists: false } };
  // The sample being made for the lead is done once it is attached (written only over the job read before, like the sample).
  const jobDone = job && job.state !== "done" ? { "sampleJob.state": "done", "sampleJob.doneAt": now, "sampleJob.updatedAt": now } : {};
  const written = await ctx.db.collection("opportunities").updateOne({ _id: lead._id, workspaceId: ctx.workspaceId, deletedAt: null, ...unchanged, ...sameJob(job) }, { $set: { sample, updatedAt: now, ...jobDone } });
  if (!written.matchedCount) throw new AppError(409, "CONFLICT", "This lead's sample changed while the link was being checked: look at the lead again before attaching");
  await auditSales(ctx, "sales.lead.sample_attached", "lead", String(lead._id), String(lead.ventureId), { check, version, state: sample.state, replaced: Boolean(previous && !sameLink) });
  return (await ctx.db.collection("opportunities").findOne({ _id: lead._id }))!;
}

/**
 * A person approves the lead's sample for sending, after one more signed-out check of the link: refused when it asks for a sign-in or isn't
 * found; allowed when Google gave no clear answer. Claude is refused. Approving twice is fine.
 */
export async function approveSample(ctx: SalesCtx, lead: AppDocument): Promise<AppDocument> {
  forbidClaude(ctx.via, "Approving a sample for sending");
  requireLeadEditor(ctx, lead, "approve this lead's sample");
  const sample = lead.sample as Record<string, any> | undefined;
  if (!sample || typeof sample.link !== "string") throw new AppError(404, "NOT_FOUND", "This lead has no sample yet: attach one first");
  if (sample.state !== "to_approve") return lead;
  const now = new Date();
  const check = await checkSampleLink(sample.link);
  // A link that asks for a sign-in or isn't found is refused. One Google didn't answer for ("unreadable": a timeout, a refusal of our
  // server) is the person's call: they watched it, and the check is kept for them to see.
  if (check === "sign_in" || check === "missing") {
    await ctx.db.collection("opportunities").updateOne({ _id: lead._id, "sample.link": sample.link }, { $set: { "sample.check": { state: check, at: now } } });
    throw new AppError(409, "CONFLICT", `The sample link ${CHECK_WORDS[check]}. Fix it, then approve it again.`);
  }
  const written = await ctx.db.collection("opportunities").updateOne(
    { _id: lead._id, workspaceId: ctx.workspaceId, "sample.link": sample.link, "sample.state": "to_approve" },
    { $set: { "sample.state": "approved", "sample.approvedAt": now, "sample.approvedBy": ctx.actor.id, "sample.check": { state: check, at: now }, updatedAt: now } },
  );
  if (!written.matchedCount) throw new AppError(409, "CONFLICT", "This lead's sample changed while you were approving it: reload it");
  await auditSales(ctx, "sales.lead.sample_approved", "lead", String(lead._id), String(lead.ventureId), { version: Number(sample.version ?? 1) });
  return (await ctx.db.collection("opportunities").findOne({ _id: lead._id }))!;
}

/** Takes the sample off the lead. A sample a person approved (or that was shared) is a person's to remove, never Claude's. */
export async function removeSample(ctx: SalesCtx, lead: AppDocument): Promise<AppDocument> {
  requireLeadEditor(ctx, lead, "remove this lead's sample");
  const sample = lead.sample as Record<string, any> | undefined;
  if (!sample) return lead;
  if (ctx.via === "claude" && sample.state !== "to_approve") throw forbidden("Removing a sample a person approved is a person's decision in the app: Claude cannot do it");
  const now = new Date();
  await ctx.db.collection("opportunities").updateOne({ _id: lead._id, workspaceId: ctx.workspaceId }, { $unset: { sample: "" }, $set: { updatedAt: now } });
  await auditSales(ctx, "sales.lead.sample_removed", "lead", String(lead._id), String(lead.ventureId), { state: String(sample.state) });
  return (await ctx.db.collection("opportunities").findOne({ _id: lead._id }))!;
}

const CLOSED = ["lost", "disqualified", "won", "cash_collected", "delivery", "retained_referred"];
/** A stored sample the list can show: a link, a known state and check, and when it was attached (anything else is left out of the list). */
const wellFormed = (sample: unknown): boolean => {
  const value = sample as { link?: unknown; state?: unknown; check?: { state?: unknown; at?: unknown }; attachedAt?: unknown; attachedBy?: unknown } | undefined;
  return Boolean(value && typeof value.link === "string" && SAMPLE_STATES.includes(value.state as SampleState) && SAMPLE_CHECK_STATES.includes(value.check?.state as never) && value.check?.at instanceof Date && value.attachedAt instanceof Date && typeof value.attachedBy === "string");
};
const LIST_LIMIT = 200;
/** The Samples list: open leads the person can see with a sample, to approve first, then approved, then shared, newest first; at most 200. */
export async function listSamples(ctx: SalesCtx, filter: { ventureId?: string | undefined; state?: SampleState | undefined }): Promise<Record<string, unknown>[]> {
  const scope = ventureScope(ctx.actor, filter.ventureId);
  if (!scope) throw notFound("Venture");
  // One state at a time, in order, so the ones waiting for a person are never cut off by older shared ones.
  const rows: AppDocument[] = [];
  for (const state of filter.state ? [filter.state] : SAMPLE_STATES) {
    if (rows.length >= LIST_LIMIT) break;
    rows.push(...await ctx.db.collection("opportunities").find(
      { workspaceId: ctx.workspaceId, ...scope, deletedAt: null, stage: { $nin: CLOSED }, "sample.state": state },
      { projection: { companyName: 1, contactName: 1, ventureId: 1, ownerId: 1, stage: 1, sample: 1, contactRoutes: 1, country: 1, doNotContact: 1 }, sort: { "sample.attachedAt": -1, _id: 1 }, limit: LIST_LIMIT - rows.length },
    ).toArray());
  }
  return rows.filter((lead) => wellFormed(lead.sample)).map((lead) => {
    const routes = Array.isArray(lead.contactRoutes) ? lead.contactRoutes as { kind?: unknown; value?: unknown }[] : [];
    const instagram = routes.find((route) => route.kind === "instagram" && typeof route.value === "string")?.value as string | undefined;
    return defined({
      leadId: String(lead._id), companyName: String(lead.companyName ?? ""), contactName: String(lead.contactName ?? ""), ventureId: String(lead.ventureId), ownerId: String(lead.ownerId ?? ""),
      stage: normalizeStage(lead.stage), country: typeof lead.country === "string" ? lead.country : undefined, sample: lead.sample, hasEmail: routes.some((route) => route.kind === "email"), instagram, doNotContact: lead.doNotContact === true,
    });
  });
}

// ---- Making samples (docs/sales-samples.md section 7) -------------------------------------------------------------------------------

/** A sample being made that has had no news for 8 hours may be taken over by another chat. */
export const SAMPLE_STALE_MS = 8 * 3_600_000;
const WEEK_MS = 7 * 24 * 3_600_000;
const BOARD_ROWS = 12;
const DROPPED_ROWS = 20;
const MAKING_ROWS = 50;
/** What each step means, for messages to people. */
export const STEP_WORDS: Record<SampleJobStep, string> = {
  footage_check: "checking the footage", footage_ok_wait: "waiting for the owner's OK of the footage", building: "the engine is building the reel", sendable_wait: "waiting for the owner's Sendable",
};
/**
 * Samples that use up the venture's number for the week: started in the last 7 days, and still being made, done, or whose reel was being
 * built at some point (`builtAt`: dropped or put back later, it still cost a reel). A lead dropped at the footage check didn't.
 */
const countsTowardWeek = (since: Date): Document => ({
  "sampleJob.startedAt": { $gte: since },
  $or: [{ "sampleJob.state": { $in: ["making", "done"] } }, { "sampleJob.builtAt": { $exists: true } }],
});
/** Steps at which the reel is being built: reaching one sets `builtAt`. */
const BUILD_STEPS: readonly string[] = ["building", "sendable_wait"];
/** A creator's uploads count for the board while they were read in the last 30 days; older ones count as not read yet. */
const UPLOADS_VALID_MS = 30 * 24 * 3_600_000;
/** A stored job the board can show (anything else is left out instead of breaking the page). */
const jobOk = (job: unknown): boolean => {
  const value = job as { state?: unknown; step?: unknown; updatedAt?: unknown } | undefined;
  return Boolean(value && ["making", "dropped"].includes(String(value.state)) && value.updatedAt instanceof Date && (value.step === undefined || Object.hasOwn(STEP_WORDS, String(value.step))));
};
/** Leads approved for contact with no sample, not being made and not dropped: the pool the board's wanted list comes from. */
const openForSample = (live: Document): Document => ({ ...live, stage: "approved_for_contact", doNotContact: { $ne: true }, sample: { $exists: false }, "sampleJob.state": { $nin: ["making", "dropped"] } });

const boardLead = (lead: AppDocument) => defined({
  leadId: String(lead._id), companyName: String(lead.companyName ?? ""), contactName: String(lead.contactName ?? ""), ventureId: String(lead.ventureId),
  country: typeof lead.country === "string" && lead.country.trim() ? lead.country : undefined, uploads: lead.uploads && typeof lead.uploads === "object" ? lead.uploads : undefined,
});

async function boardFor(ctx: SalesCtx, venture: AppDocument, settings: SalesSettings, now: Date): Promise<Record<string, unknown>> {
  const leads = ctx.db.collection("opportunities");
  const ventureId = String(venture._id);
  const live = { workspaceId: ctx.workspaceId, ventureId, deletedAt: null };
  const startedThisWeek = await leads.countDocuments({ ...live, ...countsTowardWeek(new Date(now.getTime() - WEEK_MS)) });
  const open = openForSample(live);
  const reachable = reachableFilter(settings);
  const fresh = new Date(now.getTime() - UPLOADS_VALID_MS);
  const steady = { "uploads.last30Days": { $gte: SAMPLE_MIN_UPLOADS }, "uploads.at": { $gte: fresh } };
  // The query is close; reachChannels decides exactly (a lead whose route is refused by the address rule is left out).
  const wanted = (await leads.find({ $and: [open, reachable, steady] }).sort({ "uploads.last30Days": -1, updatedAt: 1, _id: 1 }).limit(BOARD_ROWS * 2).toArray())
    .map((lead) => ({ lead, reach: reachChannels(lead, settings) })).filter((row) => row.reach.length).slice(0, BOARD_ROWS)
    .map(({ lead, reach }) => {
      const routes = Array.isArray(lead.contactRoutes) ? lead.contactRoutes as { kind?: unknown; value?: unknown }[] : [];
      const instagram = routes.find((route) => route.kind === "instagram" && typeof route.value === "string")?.value as string | undefined;
      return defined({ ...boardLead(lead), verdict: String(lead.verdict?.summary ?? ""), reach, instagram });
    });
  const jobRows = async (filter: Document, sort: Document, limit: number) => (await leads.find({ ...live, ...filter }).sort(sort).limit(limit).toArray()).filter((lead) => jobOk(lead.sampleJob)).map((lead) => ({ ...boardLead(lead), job: lead.sampleJob }));
  const [making, dropped, noRoute, notChecked, notSteady] = await Promise.all([
    jobRows({ "sampleJob.state": "making" }, { "sampleJob.startedAt": 1, _id: 1 }, MAKING_ROWS),
    jobRows({ "sampleJob.state": "dropped", sample: { $exists: false } }, { "sampleJob.droppedAt": -1, _id: 1 }, DROPPED_ROWS),
    leads.countDocuments({ $and: [open, { $nor: [reachable] }] }),
    leads.countDocuments({ $and: [open, reachable, { $or: [{ uploads: { $exists: false } }, { "uploads.at": { $not: { $gte: fresh } } }] }] }),
    leads.countDocuments({ $and: [open, reachable, { "uploads.last30Days": { $lt: SAMPLE_MIN_UPLOADS }, "uploads.at": { $gte: fresh } }] }),
  ]);
  return {
    ventureId, ventureName: String(venture.name ?? ""), required: settings.samplesRequired, perWeek: settings.samplesPerWeek, startedThisWeek,
    room: Math.max(0, settings.samplesPerWeek - startedThisWeek), wanted, making, dropped, notYet: { notChecked, notSteady, noRoute },
  };
}

/**
 * The Samples board, one per venture: for one venture when asked, else every venture the person can see whose first messages wait for a
 * sample. Each says how many samples may start this week, the leads that want one (best first), the ones being made, the dropped ones, and
 * how many approved leads don't qualify yet and why.
 */
export async function samplesBoards(ctx: SalesCtx, ventureId?: string): Promise<Record<string, unknown>[]> {
  const scope = ventureScope(ctx.actor, ventureId, "_id");
  if (!scope) throw notFound("Venture");
  const ventures = await ctx.db.collection("ventures").find({ workspaceId: ctx.workspaceId, status: { $ne: "archived" }, ...scope }, { projection: { name: 1 } }).sort({ name: 1, _id: 1 }).toArray();
  if (ventureId && !ventures.length) throw notFound("Venture");
  const now = new Date();
  const boards: Record<string, unknown>[] = [];
  for (const venture of ventures) {
    const settings = await loadSettings(ctx.db, ctx.workspaceId, String(venture._id));
    if (!ventureId && !settings.samplesRequired) continue;
    boards.push(await boardFor(ctx, venture, settings, now));
  }
  return boards;
}

const CLOSED_WORDS = (lead: AppDocument) => `This lead is closed (${String(normalizeStage(lead.stage)).replaceAll("_", " ")}): no sample is made for it`;
const jobOf = (lead: AppDocument) => lead.sampleJob as Record<string, any> | undefined;
/** The write lands only over the job read before (another chat may have started, moved or dropped it meanwhile): else 409. */
const sameJob = (job: Record<string, any> | undefined): Document => (job ? { "sampleJob.state": job.state, "sampleJob.updatedAt": job.updatedAt } : { sampleJob: { $exists: false } });
const changedMeanwhile = () => new AppError(409, "CONFLICT", "This lead's sample changed meanwhile (another chat or a person): look at the lead again");
const reread = async (ctx: SalesCtx, lead: AppDocument) => (await ctx.db.collection("opportunities").findOne({ _id: lead._id }))!;

/**
 * Starts making a sample for the lead (Claude or a person): the creator's video it will be cut from (their newest by default), the step it
 * starts at and a note. Refused for a lead that has a sample, a dropped one (a person puts it back first), one another chat is making (unless
 * it has had no news for 8 hours), or when the week's number is used up.
 */
export async function startSample(ctx: SalesCtx, lead: AppDocument, input: z.infer<typeof sampleStartInputSchema>): Promise<AppDocument> {
  requireLeadEditor(ctx, lead, "start a sample for this lead");
  if (lead.doNotContact) throw new AppError(409, "CONFLICT", "This lead is on the do-not-contact list: no sample is made for it");
  if (CLOSED.includes(normalizeStage(lead.stage))) throw new AppError(409, "CONFLICT", CLOSED_WORDS(lead));
  const sample = lead.sample as Record<string, unknown> | undefined;
  if (sample) throw new AppError(409, "CONFLICT", "This lead already has a sample: attach a new version of it instead (attach_sample), or remove it in the app first");
  const job = jobOf(lead);
  const now = new Date();
  if (job?.state === "dropped" && ctx.via === "claude") throw new AppError(409, "CONFLICT", `This lead was dropped${job.reason ? ` (${String(job.reason)})` : ""}: a person can put it back on the samples list in the app`);
  if (job?.state === "making" && job.updatedAt instanceof Date && now.getTime() - job.updatedAt.getTime() < SAMPLE_STALE_MS) {
    throw new AppError(409, "CONFLICT", `A sample is already being made for this lead (${STEP_WORDS[job.step as SampleJobStep] ?? "started"}). Another chat may have it: it can be taken over after 8 hours without news`);
  }
  const video = input.video?.trim() || String((lead.uploads as { latest?: { url?: unknown } } | undefined)?.latest?.url ?? "");
  if (video && !httpUrl(video)) throw new AppError(400, "BAD_REQUEST", "video must be the web address of the creator's video the sample will be cut from");
  const settings = await loadSettings(ctx.db, ctx.workspaceId, String(lead.ventureId));
  const since = new Date(now.getTime() - WEEK_MS);
  const week = { workspaceId: ctx.workspaceId, ventureId: lead.ventureId, deletedAt: null, _id: { $ne: lead._id }, ...countsTowardWeek(since) };
  const started = await ctx.db.collection("opportunities").countDocuments(week);
  if (started >= settings.samplesPerWeek) {
    const oldest = await ctx.db.collection("opportunities").find(week, { projection: { "sampleJob.startedAt": 1 } }).sort({ "sampleJob.startedAt": 1 }).limit(1).next();
    const next = oldest?.sampleJob?.startedAt instanceof Date ? new Date(oldest.sampleJob.startedAt.getTime() + WEEK_MS) : undefined;
    throw new AppError(409, "CONFLICT", `This week's ${settings.samplesPerWeek} samples are started (in the last 7 days)${next ? `: the next can start after ${next.toISOString().slice(0, 16).replace("T", " ")} UTC` : ""}, or a person raises "Samples per week" in Sales settings`);
  }
  const step = input.step ?? "footage_check";
  const next = defined({ state: "making", step, note: input.note ?? "", video, startedAt: now, startedBy: ctx.actor.id, startedVia: ctx.via, updatedAt: now, builtAt: BUILD_STEPS.includes(step) ? now : undefined });
  const written = await ctx.db.collection("opportunities").updateOne({ _id: lead._id, workspaceId: ctx.workspaceId, deletedAt: null, sample: { $exists: false }, ...sameJob(job) }, { $set: { sampleJob: next, updatedAt: now } });
  if (!written.matchedCount) throw changedMeanwhile();
  // Counted again with this one in: when another chat started one at the same moment and the week is now over its number, this start is
  // taken back (both may be, which errs on the safe side).
  const { _id: _skip, ...everyone } = week;
  if (await ctx.db.collection("opportunities").countDocuments(everyone) > settings.samplesPerWeek) {
    await ctx.db.collection("opportunities").updateOne({ _id: lead._id, "sampleJob.startedAt": now, "sampleJob.startedBy": ctx.actor.id }, job ? { $set: { sampleJob: job } } : { $unset: { sampleJob: "" } });
    throw new AppError(409, "CONFLICT", `This week's ${settings.samplesPerWeek} samples are started (another one started at the same moment): a person raises "Samples per week" in Sales settings for more`);
  }
  await auditSales(ctx, "sales.lead.sample_started", "lead", String(lead._id), String(lead.ventureId), { step: next.step, takenOver: job?.state === "making", restarted: job?.state === "done" || job?.state === "dropped" });
  return reread(ctx, lead);
}

/** Says where the sample being made is: its step, a note, or the video it is cut from. */
export async function sampleProgress(ctx: SalesCtx, lead: AppDocument, input: z.infer<typeof sampleProgressInputSchema>): Promise<AppDocument> {
  requireLeadEditor(ctx, lead, "update this lead's sample");
  const job = jobOf(lead);
  if (job?.state !== "making") throw new AppError(409, "CONFLICT", "No sample is being made for this lead: start one first");
  const video = input.video?.trim();
  if (video && !httpUrl(video)) throw new AppError(400, "BAD_REQUEST", "video must be the web address of the creator's video the sample is cut from");
  const now = new Date();
  const change = defined({ "sampleJob.step": input.step, "sampleJob.note": input.note, "sampleJob.video": video, "sampleJob.updatedAt": now, updatedAt: now, "sampleJob.builtAt": input.step && BUILD_STEPS.includes(input.step) && !job.builtAt ? now : undefined });
  const written = await ctx.db.collection("opportunities").updateOne({ _id: lead._id, workspaceId: ctx.workspaceId, deletedAt: null, ...sameJob(job) }, { $set: change });
  if (!written.matchedCount) throw changedMeanwhile();
  await auditSales(ctx, "sales.lead.sample_progress", "lead", String(lead._id), String(lead.ventureId), { step: input.step ?? job.step });
  return reread(ctx, lead);
}

/**
 * Drops the lead from the samples list, with the reason (the footage isn't good enough, the owner said no): Claude or a person. A lead with
 * a sample is refused (a person removes the sample first). Dropping twice is fine.
 */
export async function dropSample(ctx: SalesCtx, lead: AppDocument, input: z.infer<typeof sampleDropInputSchema>): Promise<AppDocument> {
  requireLeadEditor(ctx, lead, "drop this lead from the samples list");
  if (lead.sample) throw new AppError(409, "CONFLICT", "This lead has a sample: a person removes it in the app first");
  const job = jobOf(lead);
  if (job?.state === "dropped") return lead;
  const now = new Date();
  // What it was doing is kept (and `builtAt`, so a reel it cost still counts for its week); a restored or done job is dropped afresh.
  const kept = job?.state === "making" || job?.state === "restored" ? { step: job.step, note: job.note, video: job.video, startedAt: job.startedAt, startedBy: job.startedBy, startedVia: job.startedVia, builtAt: job.builtAt } : {};
  const next = defined({ note: "", video: "", ...kept, state: "dropped", updatedAt: now, droppedAt: now, droppedBy: ctx.actor.id, droppedVia: ctx.via, reason: input.reason });
  const written = await ctx.db.collection("opportunities").updateOne({ _id: lead._id, workspaceId: ctx.workspaceId, deletedAt: null, sample: { $exists: false }, ...sameJob(job) }, { $set: { sampleJob: next, updatedAt: now } });
  if (!written.matchedCount) throw changedMeanwhile();
  await auditSales(ctx, "sales.lead.sample_dropped", "lead", String(lead._id), String(lead.ventureId), { step: kept.step ?? null });
  return reread(ctx, lead);
}

/** A person puts a dropped lead back on the samples list (never Claude). The job stays, marked "restored": a reel it cost still counts for its week. */
export async function restoreSample(ctx: SalesCtx, lead: AppDocument): Promise<AppDocument> {
  forbidClaude(ctx.via, "Putting a dropped lead back on the samples list");
  requireLeadEditor(ctx, lead, "put this lead back on the samples list");
  const job = jobOf(lead);
  if (job?.state !== "dropped") return lead;
  const now = new Date();
  const written = await ctx.db.collection("opportunities").updateOne({ _id: lead._id, workspaceId: ctx.workspaceId, deletedAt: null, ...sameJob(job) }, { $set: { "sampleJob.state": "restored", "sampleJob.updatedAt": now, updatedAt: now } });
  if (!written.matchedCount) throw changedMeanwhile();
  await auditSales(ctx, "sales.lead.sample_restored", "lead", String(lead._id), String(lead.ventureId));
  return reread(ctx, lead);
}
