// The one answer the app sends by itself (docs/sales-autopilot.md rule 10): a creator clearly said yes to their practice sample, so the
// answer that carries its link goes out a few minutes later, from the run-as person's mailbox (or the Instagram account their message came
// in on). Claude only says the message is such a yes (`sampleYes` in the reply step) and writes the answer; whether it may go is decided
// here, by the server, from the records alone: sampleYesBlocker. The runner checks it before it queues the answer, enqueueDraft when it
// queues it, and the send queue again right before it sends. Any check that fails leaves the answer for a person, as every other reply.
import { EXIT_STAGES, OPEN_DRAFT_STATUSES, SAMPLE_YES, sampleYesOn } from "@venture-studio/contracts";
import type { AppDb, AppDocument } from "../../db.js";
import { onlySampleLinkProblem } from "../message-rules.js";
import { normalizeEmail } from "../suppression.js";
import { isAutopilotReview } from "./review.js";
import { isAutopilotWriter } from "./write.js";

/**
 * The reply types a yes to the sample can be sorted as: "interested" (yes, they want to see it) and "send_details" (send me the link).
 * Every other type (a price question, a call, someone else, not now, an opt-out) is never answered by itself.
 */
export const SAMPLE_YES_TYPES: ReadonlySet<string> = new Set(["interested", "send_details"]);
/** The channels it answers on: the one the creator wrote on. */
export const SAMPLE_YES_CHANNELS: ReadonlySet<string> = new Set(["email", "instagram"]);
/** A yes older than this is a person's to answer (the autopilot was off, or the answer waited): never sent by itself days later. */
export const SAMPLE_YES_MAX_AGE_MS = 3 * 24 * 3_600_000;

/** The venture answers a yes to the sample by itself (the one rule, in contracts: the autopilot, its reply and review steps, and the switch on). */
export { sampleYesOn };

/** The lead's sample a person approved whose link hasn't gone to them yet (state "approved"), or undefined. */
export function sampleToOffer(lead: AppDocument | null | undefined): { link: string } | undefined {
  const sample = lead?.sample as { state?: unknown; link?: unknown } | undefined;
  return sample?.state === "approved" && typeof sample.link === "string" && sample.link ? { link: sample.link } : undefined;
}

/** How long after it is queued the answer goes: 2 to 6 minutes, never like clockwork. */
export const sampleYesDelayMs = () => 2 * 60_000 + Math.floor(Math.random() * 4 * 60_000);

const time = (value: unknown) => (value instanceof Date ? value.getTime() : Date.parse(String(value)));

/** Their message the answer replies to (`autoSend.activityId`), as filed on the lead, or null. */
export async function sampleYesMessage(db: AppDb, draft: AppDocument): Promise<AppDocument | null> {
  const activityId = (draft.autoSend as { activityId?: unknown } | undefined)?.activityId;
  if (typeof activityId !== "string") return null;
  return db.collection("sales_activities").findOne({ _id: activityId, workspaceId: draft.workspaceId, leadId: String(draft.leadId), direction: "in" });
}

/**
 * Where the answer to their yes goes, from their message as the mailbox sync filed it: the address it came from (never another of the
 * lead's addresses) and the mailbox (or Instagram account) it came in on. Undefined parts are missing.
 */
export function sampleYesRoute(activity: AppDocument | null | undefined): { accountId?: string; address?: string } {
  const message = activity?.message as { accountId?: unknown; from?: unknown } | undefined;
  const address = typeof message?.from === "string" ? normalizeEmail(message.from) ?? undefined : undefined;
  return { ...(typeof message?.accountId === "string" && message.accountId ? { accountId: message.accountId } : {}), ...(address ? { address } : {}) };
}

/**
 * Why this answer may not go out by itself, in plain words, or undefined when it may. From the records only:
 * - it is the autopilot's answer to that yes (`autoSend`), a reply on the channel the creator wrote on, never edited since it was written
 *   (the writer's own session, `autoSend.sessionId`) and passed the autopilot's own separate review (isAutopilotReview: the reviewer told
 *   it goes out unread; a pass from a person or a Claude chat leaves it for a person);
 * - the lead is live, not on the do-not-contact list, and doesn't wait for a person;
 * - the sample is approved and its link not sent yet; the text carries that link exactly once and no other link;
 * - their message was sorted as a yes (SAMPLE_YES_TYPES), came in on a connected mailbox (from an address) or Instagram account, wasn't
 *   marked handled, is at most SAMPLE_YES_MAX_AGE_MS old, and nothing came in from them or went out to them since;
 * - it is the only open answer to that message.
 */
export async function sampleYesBlocker(db: AppDb, draft: AppDocument, lead: AppDocument, now: Date = new Date()): Promise<string | undefined> {
  const auto = draft.autoSend as { kind?: unknown; activityId?: unknown; sessionId?: unknown } | undefined;
  if (auto?.kind !== SAMPLE_YES || typeof auto.activityId !== "string") return "It isn't the answer to a yes to the practice sample";
  if (draft.purpose !== "reply" || draft.inReplyTo !== auto.activityId) return "It isn't the answer to their message";
  if (!SAMPLE_YES_CHANNELS.has(String(draft.channel))) return "Only an email or an Instagram answer goes by itself";
  if (draft.status !== "ready" || draft.review?.result !== "pass") return "It hasn't passed the separate review";
  if (!isAutopilotReview(draft.review)) return "It was checked by a person or in a Claude chat, not by the autopilot's own check";
  if (draft.authorVia !== "claude" || !isAutopilotWriter(draft.authorSessionId) || draft.authorSessionId !== auto.sessionId || draft.autoRevisions) return "It was changed after it was written";
  if (lead.deletedAt || String(lead._id) !== String(draft.leadId)) return "The lead was deleted";
  if (lead.doNotContact) return "The lead is on the do-not-contact list";
  if ((EXIT_STAGES as readonly unknown[]).includes(lead.stage)) return `The lead is closed (${String(lead.stage)})`;
  if (lead.needsYou) return "The lead waits for a person's decision";
  const sample = sampleToOffer(lead);
  if (!sample) return lead.sample?.state === "shared" ? "The practice sample's link was already sent" : "The practice sample isn't approved for sending";
  const links = onlySampleLinkProblem(`${String(draft.subject ?? "")}\n${String(draft.body ?? "")}`, sample.link);
  if (links) return links;
  const activity = await sampleYesMessage(db, draft);
  if (!activity) return "Their message wasn't found";
  if (activity.kind !== draft.channel) return "It doesn't answer on the channel they wrote on";
  if (!SAMPLE_YES_TYPES.has(String(activity.replyType))) return "Their message isn't sorted as a yes";
  if (activity.handledAt) return "Their message was marked handled";
  const route = sampleYesRoute(activity);
  if (draft.channel === "instagram" && !route.accountId) return "Their Instagram message didn't come in on a connected account";
  if (draft.channel === "email" && (!route.accountId || !route.address)) return "Their email didn't come in on a connected mailbox";
  if (now.getTime() - time(activity.at) > SAMPLE_YES_MAX_AGE_MS) return "Their message is more than 3 days old";
  const later = await db.collection("sales_activities").findOne({ workspaceId: draft.workspaceId, leadId: String(lead._id), direction: "in", _id: { $ne: activity._id }, at: { $gte: activity.at } }, { projection: { _id: 1 } });
  if (later) return "They wrote again after it";
  // A person answered them meanwhile (from the Mail page, a send by hand, a call), or anything else went to them: theirs to follow up.
  const answered = await db.collection("sales_activities").findOne({ workspaceId: draft.workspaceId, leadId: String(lead._id), direction: "out", at: { $gte: activity.at } }, { projection: { _id: 1 } });
  if (answered) return "Someone answered them after it";
  const answers = await db.collection("sales_drafts").countDocuments({ workspaceId: draft.workspaceId, leadId: String(lead._id), purpose: "reply", inReplyTo: auto.activityId, status: { $in: [...OPEN_DRAFT_STATUSES] } });
  if (answers !== 1) return "Another answer to their message waits";
  return undefined;
}
