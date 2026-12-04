// Writing (docs/sales-autopilot.md section 4, steps 3 to 5): the first message for a recommended lead, its one follow-up, and a rewrite of a
// draft the reviewer sent back. The connector's message rules (mcp/tools-sales.ts writeDraft) are applied here again, on the records
// themselves, before the model is asked and again right before saving (rule 6). By email, or as an Instagram or LinkedIn message a person
// sends by hand when email can't go (no address, or the lead's email waits for the venture's postal address: pickChannel). Replies are
// email only, except the answer to a creator's yes to their practice sample on Instagram (rule 10, sample-yes.ts). A draft is saved through the same rules as
// POST /sales/leads/:id/drafts (one open version per channel: openSiblings) and a rewrite as PATCH /sales/drafts/:id, as the person the
// autopilot works as, via "claude", with the writer's session id (`auto-w:<uuid>`). Every draft goes to review.
import { randomUUID } from "node:crypto";
import type { Document } from "mongodb";
import { z } from "zod";
import { CANADA_TEXT, EXIT_STAGES, PRE_CONTACT_STAGES, SAMPLE_YES, US_CANADA_OR_NO_COUNTRY, US_OR_CANADA_TEXT, addressMissing, directMessageFooter, leadMarket, postalAddressLine } from "@venture-studio/contracts";
import { atomic, type AppDocument } from "../../db.js";
import { AppError } from "../../errors.js";
import { auditSales, settingsFor, type SalesCtx } from "../ctx.js";
import { isOpenDraft } from "../drafts.js";
import { defined, loadLead, openSiblings, requireLeadEditor, siblingRefusal } from "../leads.js";
import { PRICE_IN_TEXT, linkProblem, strictLinkProblem } from "../message-rules.js";
import type { SalesSettings } from "../settings.js";
import { DATA_RULE, dataBlock, leadBlock, rulesText, type OfferContext } from "./prompt.js";

export type Purpose = "first_touch" | "follow_up" | "reply";
export const writerSession = () => `auto-w:${randomUUID()}`;
export const isAutopilotWriter = (sessionId: unknown) => typeof sessionId === "string" && sessionId.startsWith("auto-w:");

/** Claude's message: the subject and the body. */
export const messageAnswerSchema = z.object({ subject: z.string(), body: z.string() });
export type MessageAnswer = z.infer<typeof messageAnswerSchema>;

/** The channels the autopilot writes on: email, sent by the app; Instagram and LinkedIn messages, sent by a person by hand. */
export const WRITE_CHANNELS = ["email", "instagram", "linkedin"] as const;
export type WriteChannel = (typeof WRITE_CHANNELS)[number];
const CHANNEL_WORDS: Record<WriteChannel, { name: string; route: string }> = { email: { name: "email", route: "email address" }, instagram: { name: "Instagram", route: "Instagram profile" }, linkedin: { name: "LinkedIn", route: "LinkedIn profile of a person" } };
const INSTAGRAM_ROUTE = /^@?[A-Za-z0-9._]{1,30}$|^https:\/\/(www\.)?instagram\.com\/[A-Za-z0-9._]{1,30}\/?$/i;
/** A person's LinkedIn profile (linkedin.com/in/…, also as the app's share link with ?utm_… after it): a company page can't be messaged. */
export const LINKEDIN_PERSON = /^(https?:\/\/)?([a-z]{2,3}\.)?(www\.)?linkedin\.com\/in\/[^/?#\s]+\/?(?:[?#]\S*)?$/i;
/** Whether the lead has a route the channel can reach: an email address, an Instagram @handle or profile, a person's LinkedIn profile. */
export function hasRouteFor(lead: AppDocument, channel: WriteChannel): boolean {
  return Array.isArray(lead.contactRoutes) && lead.contactRoutes.some((route: { kind?: unknown; value?: unknown }) => {
    if (route.kind !== channel || typeof route.value !== "string") return false;
    const value = route.value.trim();
    return channel === "email" ? value.includes("@") : channel === "instagram" ? INSTAGRAM_ROUTE.test(value) : LINKEDIN_PERSON.test(value);
  });
}
/** The characters added under an Instagram or LinkedIn message when it is copied (a lead in Canada: the opt-out line and address, two line breaks). */
export function messageReserve(lead: AppDocument, channel: WriteChannel, settings: Pick<SalesSettings, "postalAddress" | "optOutLine" | "leadsCountry">): number {
  if (channel === "email") return 0;
  const footer = directMessageFooter(settings, lead);
  return footer ? footer.length + 2 : 0;
}
/** A verdict a person set or overrode: their word stands, and the autopilot writes nothing for the lead (rule 4). */
export const personVerdict = (lead: AppDocument) => Boolean(lead.verdict?.overridden) || lead.verdict?.via === "app";

/**
 * The channel the autopilot writes a lead's first message or follow-up on, or undefined when none can reach it. A follow-up goes where the
 * first message went. A first message is an email when the venture uses email, the lead has an address and the email may go (not waiting
 * for the venture's postal address: a lead in the US or Canada, or of unknown country, with no address set, docs/sales-channels.md 3d);
 * else an Instagram message, else a LinkedIn one, when the venture uses that channel, the lead has the profile and (for a lead in Canada)
 * the venture has its postal address.
 */
type ReachSettings = Pick<SalesSettings, "allowedChannels" | "postalAddress" | "optOutLine" | "leadsCountry">;
/** Whether a cold message can go to this lead on this channel now: the venture uses it, the lead has the route, and the address rule allows it. */
const usableFor = (lead: AppDocument, settings: ReachSettings) => (channel: WriteChannel) => settings.allowedChannels.includes(channel) && hasRouteFor(lead, channel) && !addressMissing(settings, lead, channel === "email" ? "email" : "message");
/** The channels a first message could go to this lead on now (pickChannel's rules), best first. */
export function reachChannels(lead: AppDocument, settings: ReachSettings): WriteChannel[] {
  return WRITE_CHANNELS.filter(usableFor(lead, settings));
}
/**
 * The same rules as a query, close but not exact (pickChannel decides): an email address (while there is no postal address, only for a
 * lead whose country is written down and is neither the US nor Canada); an Instagram profile; a LinkedIn profile of a person (each not to
 * Canada while there is no postal address). A lead with no country is where the venture says its leads are (`leadsCountry`).
 */
export function reachableFilter(settings: ReachSettings): Document {
  const hasAddress = Boolean(postalAddressLine(settings));
  const homeElsewhere = leadMarket({ country: settings.leadsCountry }) === "other";
  const notCanada: Document = hasAddress ? {} : { country: { $not: CANADA_TEXT } };
  const routes: Document[] = [];
  if (settings.allowedChannels.includes("email")) routes.push(hasAddress ? { "contactRoutes.kind": "email" } : { "contactRoutes.kind": "email", country: homeElsewhere ? { $not: US_OR_CANADA_TEXT } : { $type: "string", $not: US_CANADA_OR_NO_COUNTRY } });
  if (settings.allowedChannels.includes("instagram")) routes.push({ "contactRoutes.kind": "instagram", ...notCanada });
  if (settings.allowedChannels.includes("linkedin")) routes.push({ contactRoutes: { $elemMatch: { kind: "linkedin", value: LINKEDIN_PERSON } }, ...notCanada });
  return routes.length ? { $or: routes } : { _id: { $in: [] } };
}

export function pickChannel(lead: AppDocument, drafts: readonly AppDocument[], purpose: "first_touch" | "follow_up", settings: ReachSettings & Partial<Pick<SalesSettings, "followUpOnInstagram">>): WriteChannel | undefined {
  const usable = usableFor(lead, settings);
  if (purpose === "follow_up") {
    const channel = firstChannelOf(drafts);
    // Email first, then Instagram: the venture's switch, when the lead can get one (section 3f).
    if (channel === "email" && settings.followUpOnInstagram && usable("instagram")) return "instagram";
    return usable(channel) ? channel : undefined;
  }
  return WRITE_CHANNELS.find(usable);
}
/** The channel the lead's first message went out on (email when no sent first message is on record). */
export function firstChannelOf(drafts: readonly AppDocument[]): WriteChannel {
  const first = drafts.find((draft) => draft.purpose === "first_touch" && draft.status === "sent");
  return (WRITE_CHANNELS as readonly unknown[]).includes(first?.channel) ? first!.channel as WriteChannel : "email";
}

/**
 * Why the autopilot may not write this message for this lead, in plain words, or undefined when it may: the connector's rules (a draft only
 * for a "recommend" lead that does not wait for a person, a first message only before first contact, one follow-up only at contacted, one
 * open version per channel, nothing for a closed or do-not-contact lead), plus rule 4 and email only. `drafts` are the lead's drafts.
 * `sampleYes`: the answer to a creator's yes to their practice sample (rule 10), which may also answer on Instagram, where they wrote (the
 * conversation they wrote in is the route: the send checks it).
 */
export function messageBlocker(lead: AppDocument, drafts: readonly AppDocument[], purpose: Purpose, settings: Pick<SalesSettings, "allowedChannels">, inReplyTo?: string, channel: WriteChannel = "email", sampleYes = false): string | undefined {
  if (lead.deletedAt) return "the lead was deleted";
  if (lead.doNotContact) return "the lead is on the do-not-contact list";
  if ((EXIT_STAGES as readonly unknown[]).includes(lead.stage)) return `the lead is closed (${String(lead.stage)})`;
  if (personVerdict(lead)) return "a person set this lead's verdict";
  if (lead.needsYou) return "the lead waits for a person's decision";
  const instagramYes = purpose === "reply" && sampleYes && channel === "instagram";
  if (purpose === "reply" && channel !== "email" && !instagramYes) return "the autopilot answers replies by email only";
  if (!settings.allowedChannels.includes(channel)) return `this venture does not use ${CHANNEL_WORDS[channel].name}`;
  if (!instagramYes && !hasRouteFor(lead, channel)) return `the lead has no ${CHANNEL_WORDS[channel].route}`;
  if (purpose === "reply") {
    if (!inReplyTo) return "there is no message to answer";
    if (drafts.some((draft) => draft.purpose === "reply" && draft.inReplyTo === inReplyTo && draft.channel !== "call_opener" && isOpenDraft(draft))) return "a reply to that message already waits";
    return undefined;
  }
  if (lead.verdict?.decision !== "recommend") return `its verdict is ${String(lead.verdict?.decision ?? "missing")}, not recommend`;
  if (purpose === "first_touch") {
    if (!(PRE_CONTACT_STAGES as readonly unknown[]).includes(lead.stage)) return `a first message is for a lead nobody has contacted yet, and this one is ${String(lead.stage)}`;
    if (drafts.some((draft) => draft.purpose === "first_touch" && (draft.status === "sent" || isOpenDraft(draft)))) return "a first message is already written or sent";
  }
  if (purpose === "follow_up") {
    if (lead.stage !== "contacted") return `a follow-up is for a contacted lead, and this one is ${String(lead.stage)}`;
    if (drafts.some((draft) => draft.purpose === "follow_up" && (draft.status === "sent" || isOpenDraft(draft)))) return "the one follow-up is already written or sent";
  }
  return undefined;
}

/**
 * The longest Instagram message, and LinkedIn first message, the autopilot saves: a connection note holds 200 characters on a free LinkedIn
 * account (300 on Premium), so a note is kept to 200.
 */
export const MESSAGE_LIMITS = { instagram: 900, linkedinNote: 200, linkedin: 900 } as const;
/** An @handle in a message (not an email address): a message by hand names none. */
const HANDLE_IN_TEXT = /(?:^|[\s(["'])@[A-Za-z0-9._]{2,}/;

/**
 * The answer as a message the server saves, or the rule it breaks: for email a subject and a body, no links (but one wa.me line); for an
 * Instagram or LinkedIn message a body alone (the subject is dropped), short enough for the app, with no link at all; no price before a reply.
 */
/** `allowed`: the lead's approved sample link, which a reply alone may carry (docs/sales-samples.md). */
export function checkMessage(answer: MessageAnswer, purpose: Purpose, channel: WriteChannel = "email", reserve = 0, allowed: readonly string[] = []): { subject?: string; body: string } | { problem: string } {
  const body = answer.body.replace(/\r\n/g, "\n").trim();
  if (channel !== "email") {
    if (!body) return { problem: "The message is empty" };
    // `reserve`: the lines added under it when it is copied (a lead in Canada: the opt-out line and the postal address).
    const most = (channel === "instagram" ? MESSAGE_LIMITS.instagram : purpose === "first_touch" ? MESSAGE_LIMITS.linkedinNote : MESSAGE_LIMITS.linkedin) - reserve;
    if (body.length > most) return { problem: `The ${CHANNEL_WORDS[channel].name} message is longer than ${Math.max(0, most)} characters${reserve ? " (with the opt-out line and address added under it)" : ""}` };
    const links = linkProblem(body, channel, allowed) ?? strictLinkProblem(body, false, allowed);
    if (links) return { problem: links };
    if (HANDLE_IN_TEXT.test(body)) return { problem: "The message names an @handle: say it in words instead" };
    if (purpose !== "reply" && PRICE_IN_TEXT.test(body)) return { problem: "First messages and follow-ups carry no price: say it on the call" };
    return { body };
  }
  const subject = answer.subject.replace(/\s+/g, " ").trim();
  if (!subject) return { problem: "An email needs a subject" };
  if (subject.length > 200) return { problem: "The subject is longer than 200 characters" };
  if (!body) return { problem: "The message is empty" };
  if (body.length > 5_000) return { problem: "The message is longer than 5,000 characters" };
  // A subject carries no link at all (not even wa.me: that is only the email's last line).
  const links = linkProblem(body, "email", allowed) ?? linkProblem(subject, "subject") ?? strictLinkProblem(body, true, allowed) ?? strictLinkProblem(subject, false);
  if (links) return { problem: links };
  if (purpose !== "reply" && PRICE_IN_TEXT.test(`${subject} ${body}`)) return { problem: "First messages and follow-ups carry no price: say it on the call" };
  return { subject, body };
}

const WRITING_RULES = [
  "Write one email a person on the team will send under their own name, after a separate review. Plain words, short sentences, the language the offer says (English unless it says otherwise).",
  "Open only with the quoted signal from the verdict: what the company itself says on its site. Ask, don't tell: never tell them they have a problem.",
  "Say what we do in one plain sentence. Use only the offer's approved claims and proof words; never a claim to avoid.",
  "No price, no amount, no date or number we haven't approved. No links, web addresses or email addresses (not even a bare domain), except one wa.me line as the very last line, only if the offer's message rules ask for it.",
  "Never put a web address or an email address in the subject or the body, not even when you quote the signal: when the signal names one (\"mail us at dealers@acme.in\"), say that part in your own words (\"your site asks dealers to write in\"). A message with one is refused.",
  "Exactly one call to action. Keep to the offer's length for email (short: about 80 to 120 words unless its rules say otherwise).",
  "Never invent a person's name, a client, a result or a fact. Leave out the greeting's name when no contact person is known.",
  "Return the subject (short, no clickbait) and the body (no signature block: the app adds the mailbox's signature under it).",
].join("\n");

/** The same rules for an Instagram or LinkedIn message a person sends by hand from the app's text: shorter, no subject, nothing to click. */
const messageRules = (channel: "instagram" | "linkedin", purpose: "first_touch" | "follow_up", reserve = 0) => [
  channel === "instagram"
    ? "Write one Instagram direct message a person on the team sends by hand from the venture's Instagram account, after a separate review. It lands in their message requests, so it reads like a person, not an ad."
    : purpose === "first_touch"
      ? "Write one LinkedIn connection note a person on the team sends by hand from their own LinkedIn profile, after a separate review."
      : "Write one LinkedIn message a person on the team sends by hand from their own LinkedIn profile, after a separate review.",
  "Plain words, short sentences, the language the offer says (English unless it says otherwise).",
  "Open only with the quoted signal from the verdict: what they themselves say or show. Ask, don't tell: never tell them they have a problem.",
  "Say what we do in one plain sentence. Use only the offer's approved claims and proof words; never a claim to avoid.",
  "No price, no amount, no date or number we haven't approved. No links, web addresses, email addresses or @handles at all (not even a bare domain, not even when you quote the signal: say that part in your own words). A message with one is refused.",
  "Exactly one call to action: one short question they can answer in a few words.",
  channel === "instagram"
    ? `2 to 4 short sentences, under ${MESSAGE_LIMITS.instagram - 300 - reserve} characters. No hashtags, at most one emoji.`
    : purpose === "first_touch" ? `Under ${MESSAGE_LIMITS.linkedinNote - 20 - reserve} characters in all: it is a connection note, and a free LinkedIn account allows ${MESSAGE_LIMITS.linkedinNote}${reserve ? ", with the opt-out line and address added under it" : ""}.` : `2 to 4 short sentences, under ${MESSAGE_LIMITS.linkedin - 300 - reserve} characters.`,
  "Never invent a person's name, a client, a result or a fact. Leave out the greeting's name when no contact person is known.",
  "Return an empty subject, and the message as the body, with no sign-off: their app shows who wrote.",
].join("\n");

const systemFor = (offer: OfferContext, task: string, rules = WRITING_RULES) => [task, DATA_RULE, rules, "The team's rules for this offer:", rulesText(offer)].join("\n\n");
const label = (channel: WriteChannel) => (channel === "email" ? "email" : `${CHANNEL_WORDS[channel].name} message`);

/** The first message for a recommended lead, on `channel`. `signal` and `summary` come from the verdict the server checked. */
export function firstMessagePrompt(lead: AppDocument, offer: OfferContext, verdict: { signal: string; summary: string }, channel: WriteChannel = "email", reserve = 0) {
  return {
    system: systemFor(offer, `You write the first ${label(channel)} to a ${channel === "email" ? "company" : "business or creator"} nobody on the team has contacted yet.`, channel === "email" ? WRITING_RULES : messageRules(channel, "first_touch", reserve)),
    user: ["The lead:", leadBlock(lead), "The verdict's quoted signal (open with it):", dataBlock("signal", verdict.signal || "(none)", 1_200), "The verdict in one line:", dataBlock("verdict", verdict.summary, 600), `Write the first ${label(channel)}.`].join("\n\n"),
  };
}

/**
 * The one follow-up, after the first message went out and nothing came back: on the first message's channel, or (email first, then
 * Instagram: `firstChannel` email, `channel` instagram) as an Instagram message to someone who got our email.
 */
export function followUpPrompt(lead: AppDocument, offer: OfferContext, verdict: { signal: string; summary: string }, firstMessage: string, channel: WriteChannel = "email", reserve = 0, firstChannel: WriteChannel = channel) {
  const across = firstChannel !== channel;
  const task = across
    ? `You write one short ${label(channel)} to a lead that got our ${label(firstChannel)} a few days ago and has not answered. It is the last message of the sequence and their first from us on ${CHANNEL_WORDS[channel].name}: you may say in a few words that you wrote by ${label(firstChannel)}, never paste or repeat it; then a new angle or a simpler question, never pushy, never 'just following up'.`
    : `You write the one follow-up ${label(channel)} to a lead that got our first ${label(channel)} and has not answered. It is the last message of the sequence: short, polite, a new angle or a simpler question, never pushy, never 'just following up'.`;
  return {
    system: systemFor(offer, task, channel === "email" ? WRITING_RULES : messageRules(channel, across && channel === "linkedin" ? "first_touch" : "follow_up", reserve)),
    user: ["The lead:", leadBlock(lead), "The verdict's quoted signal:", dataBlock("signal", verdict.signal || "(none)", 1_200), `The first ${label(firstChannel)} we sent:`, dataBlock("first message", firstMessage, 4_000), `Write the ${across ? label(channel) : `follow-up ${label(channel)}`}.`].join("\n\n"),
  };
}

/** A rewrite of a draft the reviewer sent back: only the reviewer's issues are fixed, on the draft's own channel. */
export function fixPrompt(lead: AppDocument, offer: OfferContext, draft: AppDocument, issues: readonly string[], reserve = 0) {
  const channel: WriteChannel = (WRITE_CHANNELS as readonly unknown[]).includes(draft.channel) ? draft.channel as WriteChannel : "email";
  const rules = channel === "email" ? WRITING_RULES : messageRules(channel, draft.purpose === "first_touch" ? "first_touch" : "follow_up", reserve);
  const text = channel === "email" ? `Subject: ${String(draft.subject ?? "")}\n\n${String(draft.body ?? "")}` : String(draft.body ?? "");
  return {
    system: systemFor(offer, `You fix ${channel === "email" ? "an email" : `an ${label(channel)}`} a reviewer sent back. Change only what the reviewer's issues ask for; keep everything else as it is.`, rules),
    user: ["The lead:", leadBlock(lead), "The draft:", dataBlock("draft", text, 6_000), "The reviewer's issues:", dataBlock("issues", issues.map((issue) => `- ${issue}`).join("\n") || "- (none given)", 3_000), `Return the fixed ${label(channel)}.`].join("\n\n"),
  };
}

// ---- Saving ----------------------------------------------------------------------------------------------------------------------

/**
 * Saves a new draft for review (an email, or an Instagram or LinkedIn message: `channel`, email by default), as POST /sales/leads/:id/drafts
 * does for Claude: the lead read again and the rules applied again, the lead's play carried over, and one open version per channel (a
 * second one is refused in the same transaction). `sampleYes`: the answer to a creator's clear yes to their practice sample (rule 10): the
 * server marks it `autoSend` (with this writer's session), the one mark that lets a reply go out by itself once its checks pass. Nothing
 * else sets it: no route and no connector tool.
 */
export async function createDraft(ctx: SalesCtx, leadId: string, message: { purpose: Purpose; channel?: WriteChannel; subject?: string | undefined; body: string; inReplyTo?: string; sessionId: string; sampleYes?: boolean | undefined }): Promise<AppDocument> {
  const channel = message.channel ?? "email";
  const lead = await loadLead(ctx, leadId);
  requireLeadEditor(ctx, lead, "write drafts for this lead");
  const settings = await settingsFor(ctx, String(lead.ventureId));
  const drafts = await ctx.db.collection("sales_drafts").find({ workspaceId: ctx.workspaceId, leadId: String(lead._id) }).toArray();
  const sampleYes = Boolean(message.sampleYes && message.purpose === "reply" && message.inReplyTo && ctx.via === "claude");
  const blocked = messageBlocker(lead, drafts, message.purpose, settings, message.inReplyTo, channel, sampleYes);
  if (blocked) throw new AppError(409, "CONFLICT", `Not written: ${blocked}`);
  if (message.inReplyTo && !await ctx.db.collection("sales_activities").findOne({ _id: message.inReplyTo, workspaceId: ctx.workspaceId, leadId: String(lead._id), direction: "in" }, { projection: { _id: 1 } })) throw new AppError(400, "BAD_REQUEST", "inReplyTo must be a message from this lead");
  const playId = typeof lead.playId === "string" && await ctx.db.collection("sales_plays").findOne({ _id: lead.playId, workspaceId: ctx.workspaceId, ventureId: lead.ventureId }, { projection: { _id: 1 } }) ? lead.playId : undefined;
  const now = new Date();
  const draft = defined({
    _id: randomUUID(), workspaceId: ctx.workspaceId, ventureId: lead.ventureId, leadId: lead._id, playId, inReplyTo: message.inReplyTo, channel, purpose: message.purpose, subject: channel === "email" ? message.subject : undefined, body: message.body,
    status: "in_review", authorId: ctx.actor.id, authorVia: ctx.via, authorSessionId: message.sessionId, createdAt: now, updatedAt: now,
    autoSend: sampleYes ? { kind: SAMPLE_YES, activityId: message.inReplyTo, at: now, sessionId: message.sessionId } : undefined,
  });
  await atomic(ctx.database, async (session) => {
    const others = await openSiblings(ctx, draft, session);
    if (others.length) throw new AppError(409, "CONFLICT", siblingRefusal(draft, others[0]!));
    await ctx.db.collection("sales_drafts").insertOne(draft, { session });
    await auditSales(ctx, "sales.draft.create", "draft", String(draft._id), String(lead.ventureId), { channel, purpose: message.purpose, status: "in_review", autopilot: true, ...(sampleYes ? { autoSend: SAMPLE_YES } : {}) }, session);
  });
  return draft;
}

/**
 * Saves a rewrite of a draft the reviewer sent back, as PATCH /sales/drafts/:id does for Claude: back to review, the review and any approval
 * cleared, a new writer session. A rewritten answer to a yes to the sample is no longer sent by itself (`autoSend` cleared): a person sends it. Only while the draft is still the version that was read (`updatedAt`); the runner raises `autoRevisions` (the rounds) before it asks for the rewrite, so a rewrite that fails still uses up its round.
 */
export async function reviseDraft(ctx: SalesCtx, draft: AppDocument, message: { subject?: string | undefined; body: string; sessionId: string; round: number }): Promise<void> {
  const lead = await loadLead(ctx, String(draft.leadId));
  requireLeadEditor(ctx, lead, "edit this draft");
  if (draft.status !== "needs_changes" || draft.sendLock) throw new AppError(409, "CONFLICT", "Not fixed: the draft changed meanwhile");
  const now = new Date();
  await atomic(ctx.database, async (session) => {
    const changed = await ctx.db.collection("sales_drafts").updateOne({ _id: draft._id, status: "needs_changes", sendLock: null, updatedAt: draft.updatedAt }, {
      $set: { ...(message.subject !== undefined ? { subject: message.subject } : {}), body: message.body, status: "in_review", authorId: ctx.actor.id, authorVia: ctx.via, authorSessionId: message.sessionId, updatedAt: now },
      $unset: { review: "", personApproval: "", autoSend: "" },
    }, { session });
    if (!changed.matchedCount) throw new AppError(409, "CONFLICT", "Not fixed: the draft changed meanwhile");
    await auditSales(ctx, "sales.draft.update", "draft", String(draft._id), String(lead.ventureId), { autopilot: true, round: message.round }, session);
  });
}
