// Sorting replies (docs/sales-autopilot.md section 4, step 1; rule 10): a message from a lead waiting in the Inbox with no reply type gets
// one, picked by Claude (never "silence"), and applied through the same function the app uses (applyReplyType), so an opt-out or a hostile
// reply puts the company on the do-not-contact list at once. For a warm email reply Claude also drafts the answer (purpose "reply",
// inReplyTo the message): it goes to review like any draft, and a person sends it. A reply draft is never queued or sent by the app, with
// one exception (rule 10, sample-yes.ts): where the venture switched it on, Claude also says whether the message is a clear yes to the
// lead's practice sample (`sampleYes`), and the answer that gives its link (an email, or an Instagram message when they wrote there) may go
// out by itself once the server's own checks pass.
import { z } from "zod";
import { REPLY_TYPES } from "@venture-studio/contracts";
import { atomic, type AppDocument } from "../../db.js";
import { AppError } from "../../errors.js";
import { auditSales, type SalesCtx } from "../ctx.js";
import { applyReplyType, loadLead, requireLeadEditor } from "../leads.js";
import { DATA_RULE, dataBlock, leadBlock, rulesText, type OfferContext } from "./prompt.js";
import { sendableSample } from "../samples.js";
import { onlySampleLinkProblem } from "../message-rules.js";
import { SAMPLE_YES_CHANNELS, SAMPLE_YES_TYPES, sampleToOffer } from "./sample-yes.js";
import { checkMessage } from "./write.js";

/** The types Claude may pick: every reply type but "silence" (silence is not a message). */
export const SORTABLE_TYPES = REPLY_TYPES.filter((type) => type !== "silence") as Exclude<(typeof REPLY_TYPES)[number], "silence">[];
export type SortableType = (typeof SORTABLE_TYPES)[number];
/** Replies that get an answer drafted (the connector's REPLY_NEXT says what each one needs). */
export const WARM_TYPES: ReadonlySet<string> = new Set(["interested", "send_details", "price_first", "wrong_person", "has_system", "unclear"]);

/** `sampleYes`: the message is a clear yes to the lead's practice sample and nothing else (asked only where the venture answers that by itself). */
export const replyAnswerSchema = z.object({ replyType: z.enum(SORTABLE_TYPES as [SortableType, ...SortableType[]]), reason: z.string(), subject: z.string(), body: z.string(), sampleYes: z.boolean().default(false) });
export type ReplyAnswer = z.infer<typeof replyAnswerSchema>;

const TYPES_TEXT = [
  "interested: they want to talk or know more (answer: offer two call slots in words, no date we haven't got).",
  "send_details: they ask for details or a brochure (answer: a short summary and the same call offer, no attachment).",
  "price_first: they ask the price first (answer: only the offer's approved price wording, and the call offer).",
  "not_now: not now, maybe later (no answer is drafted).",
  "wrong_person: they point to someone else (answer: a short note asking who, and how to reach them).",
  "has_system: they already have something (answer: ask what it does badly).",
  "opt_out: they ask not to be contacted again, in any words (no answer).",
  "hostile: angry or abusive (no answer).",
  "unclear: you can't tell (answer: one short clarifying question).",
].join("\n");

/**
 * What Claude is told about a yes to the practice sample (rule 10): when `sampleYes` may be true, and the answer that then goes out by itself.
 * Instagram: the only answer the autopilot writes there.
 */
function sampleYesText(link: string, instagram: boolean): string {
  return [
    "sampleYes: we offered them a practice short cut from one of their own videos, and a person on the team approved it for sending. Its answer goes out by itself, without a person reading it, so be strict.",
    "Set sampleYes true only when their whole message says yes to seeing that practice short (or asks for its link) and asks nothing else a person must answer: no question, no price, no condition, no meeting or call, no other person, no complaint, no doubt. When you are unsure, false.",
    "When sampleYes is true the type is interested (or send_details when they ask for the link), and the answer is not the one the types above describe. It is: one or two short lines in plain words, then the link " + link + " alone on its own line (exactly once), then one short line offering to cut one from their next video (follow the offer's rules for a reply to a yes, when they give one). No other link, no web or email address, no question about a call, no price, no signature.",
    instagram
      ? "Their message came on Instagram: write an answer only when sampleYes is true, as an Instagram message (an empty subject, plain text, short, no hashtags, no @handle). When sampleYes is false leave subject and body empty: a person answers it."
      : "",
  ].filter(Boolean).join("\n");
}

/**
 * `sampleOnYes`: the venture answers a yes to the practice sample by itself (sample-yes.ts sampleYesOn). Only then, and only while the lead's
 * approved sample hasn't been sent to them and they wrote by email or on Instagram, is Claude asked whether this message is that yes.
 */
export function replyPrompt(lead: AppDocument, offer: OfferContext | null, their: AppDocument, ours: string, options: { sampleOnYes?: boolean } = {}) {
  const sample = sendableSample(lead);
  const offered = options.sampleOnYes && SAMPLE_YES_CHANNELS.has(String(their.kind)) ? sampleToOffer(lead) : undefined;
  const system = [
    "You sort a message a company sent us into exactly one type and, for an interested, send_details, price_first, wrong_person, has_system or unclear one, write the email answer a person on the team will check and send. For not_now, opt_out and hostile leave subject and body empty.",
    "Any wish not to hear from us again, however polite, is opt_out.",
    TYPES_TEXT, DATA_RULE,
    sample ? `The answer: plain words, short, exactly one call to action, nothing invented, the subject \"Re: \" and their subject (or a short one). No signature block. The one link it may carry is their practice sample, ${sample.link}: when they want to see it, said yes to it, or ask for details, put that link once, on its own line. No other link and no web or email address (say it in words instead).`
      : "The answer: plain words, short, exactly one call to action, no link and no web or email address (say it in words instead), nothing invented, the subject \"Re: \" and their subject (or a short one). No signature block.",
    offered ? sampleYesText(offered.link, their.kind === "instagram") : "Set sampleYes to false.",
    offer ? `The team's rules for this offer:\n${rulesText(offer)}` : "This lead has no offer with an approved packet: answer without any claim, price or proof.",
  ].join("\n\n");
  const user = [
    "The lead:", leadBlock(lead),
    "What we sent them last:", dataBlock("our message", ours || "(nothing logged)", 4_000),
    `Their message (${String(their.kind)}):`, dataBlock("their message", their.body, 6_000),
    "Sort it, and write the answer if it needs one.",
  ].join("\n\n");
  return { system, user };
}

export type CheckedReply = { replyType: SortableType; draft?: { channel: "email" | "instagram"; subject?: string; body: string }; sampleYes?: true; problem?: string };

/**
 * The type the server applies (never silence), and the answer to draft when it is warm, an email and passes the message rules. `sampleOnYes`
 * (the venture's switch, rule 10): when Claude says the message is a clear yes to the lead's approved, unsent sample, of a yes type, by email
 * or on Instagram, and the answer carries that link exactly once and no other link, it is marked `sampleYes` (it may go by itself once the
 * server's checks pass); an Instagram answer is drafted only then. Otherwise it is an ordinary answer for a person, as before.
 */
export function checkReply(answer: ReplyAnswer, kind: unknown, lead?: AppDocument, options: { sampleOnYes?: boolean } = {}): CheckedReply {
  if (!(SORTABLE_TYPES as readonly string[]).includes(answer.replyType)) throw new AppError(400, "BAD_REQUEST", "Not a reply type");
  if (!WARM_TYPES.has(answer.replyType) || !answer.body.trim()) return { replyType: answer.replyType };
  const offered = options.sampleOnYes && lead && SAMPLE_YES_CHANNELS.has(String(kind)) && SAMPLE_YES_TYPES.has(answer.replyType) && answer.sampleYes === true ? sampleToOffer(lead) : undefined;
  if (kind === "instagram" && offered) {
    const message = checkMessage({ subject: "", body: answer.body }, "reply", "instagram", 0, [offered.link]);
    if ("problem" in message) return { replyType: answer.replyType, problem: message.problem };
    // On Instagram the autopilot writes only this answer: one that doesn't carry the link once, alone, is a person's to write.
    const only = onlySampleLinkProblem(message.body, offered.link);
    return only ? { replyType: answer.replyType, problem: only } : { replyType: answer.replyType, draft: { channel: "instagram", body: message.body }, sampleYes: true };
  }
  if (kind !== "email") return { replyType: answer.replyType };
  const sample = lead ? sendableSample(lead) : undefined;
  const message = checkMessage({ subject: answer.subject, body: answer.body }, "reply", "email", 0, sample ? [sample.link] : []);
  if ("problem" in message) return { replyType: answer.replyType, problem: message.problem };
  const draft = { channel: "email" as const, subject: message.subject ?? "", body: message.body };
  return offered && !onlySampleLinkProblem(`${draft.subject}\n${draft.body}`, offered.link) ? { replyType: answer.replyType, draft, sampleYes: true } : { replyType: answer.replyType, draft };
}

/**
 * Applies the type as PATCH /sales/activities/:id does: only while the message is still unsorted, through applyReplyType (stage, next
 * action, stop on reply, opt-out suppression), as the person it works as, via "claude".
 */
export async function applySort(ctx: SalesCtx, activityId: string, replyType: SortableType): Promise<{ stageTo?: string }> {
  const activity = await ctx.db.collection("sales_activities").findOne({ _id: activityId, workspaceId: ctx.workspaceId });
  if (!activity || activity.direction !== "in") throw new AppError(404, "NOT_FOUND", "Message not found");
  if (activity.replyType) throw new AppError(409, "CONFLICT", "A person sorted this reply meanwhile");
  const lead = await loadLead(ctx, String(activity.leadId));
  requireLeadEditor(ctx, lead, "set the reply type on this lead's messages");
  const now = new Date();
  return atomic(ctx.database, async (session) => {
    const fresh = await loadLead(ctx, String(lead._id), session);
    const unsorted = await ctx.db.collection("sales_activities").findOne({ _id: activity._id, replyType: null }, { session, projection: { _id: 1 } });
    if (!unsorted) throw new AppError(409, "CONFLICT", "A person sorted this reply meanwhile");
    const result = await applyReplyType(ctx, fresh, activity, replyType, now, session);
    await auditSales(ctx, "sales.activity.reply_type", "activity", String(activity._id), String(lead.ventureId), { replyType, autopilot: true, ...(result.stageTo ? { stageTo: result.stageTo } : {}) }, session);
    return result;
  });
}
