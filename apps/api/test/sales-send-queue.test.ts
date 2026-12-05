import assert from "node:assert/strict";
import test from "node:test";
import { draftBatchResultSchema, draftSchema, successEnvelope } from "@venture-studio/contracts";
import { internalHeaders } from "../src/internal-auth.js";
import { actorFor } from "../src/middleware.js";
import { clearPause, useGuardDnsForTests } from "../src/sales/channels/mailbox-guard.js";
import { useProviderForTests, type SendOutcome, type SendRequest } from "../src/sales/channels/provider.js";
import { AUTO_OFF, HELD, MAX_ATTEMPTS, NO_MAILBOX, REPLY_NOT_QUEUED, RETRY_MS, SAMPLE_YES_OFF, createSendQueue, dropAutoQueued, enqueueDraft, sendAtInstant, sendQueueEnabled, unqueueDraft } from "../src/sales/channels/send-queue.js";
import type { SalesCtx } from "../src/sales/ctx.js";
import { DEFAULT_CALENDAR, inWorkingWindow, workCalendar } from "../src/sales/workdays.js";
import { withSalesApp } from "./mcp-sales-harness.js";

// The send queue and "approve several drafts at once" (docs/sales-autopilot.md section 5; sales/channels/send-queue.ts, POST /drafts/batch).
// No real network: the mail provider is a stand-in (useProviderForTests). The worker gets an injected clock and gap, so its timing is exact.

const skip = !process.env.TEST_MONGODB_URI;
const PASSWORD = "queue-app-pass-7781-hidden";
const MIN = 60_000;
/** Monday 2026-11-23, 10:30 in India (the default venture calendar): inside a working window. */
const T0 = new Date("2026-11-23T05:00:00Z");
const ist = (iso: string) => new Date(`${iso}+05:30`);

type Reply = { status: number; text: string; body: any; data: any };
function caller(api: (method: string, path: string, handle: string, body?: unknown) => Promise<Response>) {
  const call = async (method: string, path: string, handle: string, body?: unknown): Promise<Reply> => {
    const response = await api(method, path, handle, body);
    const text = await response.text();
    const parsed = JSON.parse(text || "null");
    return { status: response.status, text, body: parsed, data: parsed?.data };
  };
  const expect = async (status: number, method: string, path: string, handle: string, body?: unknown) => {
    const reply = await call(method, path, handle, body);
    assert.equal(reply.status, status, `${method} ${path} as ${handle}: ${reply.text}`);
    return reply;
  };
  return { call, expect };
}
type Expect = ReturnType<typeof caller>["expect"];

const mailbox = (address: string) => ({
  kind: "email", label: `Mail ${address}`, ventureIds: ["venture-a"], defaultFor: ["venture-a"],
  settings: { address, senderName: "Mem Ber", username: address, smtp: { host: "smtp.gmail.com", port: 465, security: "ssl" }, imap: { host: "imap.gmail.com", port: 993, security: "ssl" } },
  secrets: { password: PASSWORD },
});

/** The stand-in mail provider: records each call and answers with `answer` (sent, after a short wait so two workers can overlap). */
function standIn() {
  const sends: SendRequest[] = [];
  const state = { answer: async (request: SendRequest): Promise<SendOutcome> => { await new Promise((resolve) => setTimeout(resolve, 30)); return { state: "sent", externalId: `<${request.idempotencyKey}@acme.example>`, to: request.to }; } };
  const restore = useProviderForTests({ kind: "email", test: async () => ({ ok: true, message: "Connected", checks: [] }), send: async (request) => { sends.push(request); return state.answer(request); } });
  return { sends, state, restore };
}

let leadCount = 0;
async function newLead(expect: Expect, owner = "member", extra: Record<string, unknown> = {}) {
  const name = `Queue Lead ${++leadCount}`;
  return (await expect(201, "POST", "/sales/leads", owner, { pipelineId: "pipeline-a", companyName: name, ownerId: `user-${owner}`, contactName: "Asha", contactRoutes: [{ kind: "email", value: `asha${leadCount}@lead${leadCount}.example` }, { kind: "phone", value: "98765 43210" }], ...extra })).data;
}
async function readyDraft(expect: Expect, leadId: string, extra: Record<string, unknown> = {}, author = "member") {
  const draft = (await expect(201, "POST", `/sales/leads/${leadId}/drafts`, author, { channel: "email", subject: "Orders on the phone", body: "Hello Asha, a short note about dealer orders.", submit: true, ...extra })).data;
  return (await expect(200, "POST", `/sales/drafts/${draft.id}/review`, "member2", { result: "pass" })).data;
}

test("the working window: inside it stays, before 10:00 waits for 10:00, after 19:00 or on a day off goes to the next working day", () => {
  assert.equal(inWorkingWindow(ist("2026-11-23T10:30:00")).toISOString(), ist("2026-11-23T10:30:00").toISOString());
  assert.equal(inWorkingWindow(ist("2026-11-23T08:15:00")).toISOString(), ist("2026-11-23T10:00:00").toISOString());
  assert.equal(inWorkingWindow(ist("2026-11-23T19:00:00")).toISOString(), ist("2026-11-24T10:00:00").toISOString());
  assert.equal(inWorkingWindow(ist("2026-11-23T18:59:59")).toISOString(), ist("2026-11-23T18:59:59").toISOString());
  // Saturday evening skips Sunday (not a working day by default); the festival blackout days are skipped too.
  assert.equal(inWorkingWindow(ist("2026-11-28T20:00:00")).toISOString(), ist("2026-11-30T10:00:00").toISOString());
  assert.equal(inWorkingWindow(ist("2026-11-05T19:30:00"), DEFAULT_CALENDAR).toISOString(), ist("2026-11-12T10:00:00").toISOString());
  // A venture's own calendar: Monday to Friday in London, a blackout on Tuesday.
  const london = workCalendar({ workingDays: [1, 2, 3, 4, 5], blackoutDates: ["2026-11-24"], timezone: "Europe/London" });
  assert.equal(inWorkingWindow(new Date("2026-11-23T19:30:00Z"), london).toISOString(), "2026-11-25T10:00:00.000Z");
  assert.equal(inWorkingWindow(new Date("2026-11-23T12:00:00Z"), london).toISOString(), "2026-11-23T12:00:00.000Z");
  assert.equal(sendQueueEnabled({ SALES_AUTOPILOT: "on", NODE_ENV: "test" }), false);
  assert.equal(sendQueueEnabled({ SALES_AUTOPILOT: "off", NODE_ENV: "production" }), false);
  assert.equal(sendQueueEnabled({ SALES_AUTOPILOT: "on", NODE_ENV: "production" }), true);
});

test("enqueue refuses what a send would refuse, in plain words; spaces one sender's messages and keeps them in working hours", { skip }, async () => {
  const email = standIn();
  try {
    await withSalesApp(async ({ api, db, database, config }) => {
      const { expect } = caller(api);
      const ctxFor = async (handle: string): Promise<SalesCtx> => ({ database, db, actor: (await actorFor(db, { id: `user-${handle}`, email: `${handle}@example.invalid`, name: `Person ${handle}` }))!, via: "app", channel: "api", workspaceId: "workspace-a", settings: new Map() });
      const member = await ctxFor("member");
      const stored = async (id: string) => (await db.collection("sales_drafts").findOne({ _id: id }))!;
      const storedLead = async (id: string) => (await db.collection("opportunities").findOne({ _id: id }))!;
      const lead = await newLead(expect);
      const draft = await readyDraft(expect, lead.id);
      const refused = async (ctx: SalesCtx, draftDoc: any, leadDoc: any, pattern: RegExp) => {
        const result = await enqueueDraft(ctx, config, draftDoc, leadDoc, { now: T0, gapMs: () => 4 * MIN });
        assert.equal(result.queued, false);
        assert.match((result as { reason: string }).reason, pattern);
      };
      const d = await stored(draft.id);
      const l = await storedLead(lead.id);
      // No mailbox yet.
      await refused(member, d, l, /^Connect your mailbox to send from the app/);
      assert.equal(NO_MAILBOX, "Connect your mailbox to send from the app: Sales > Channels");
      await expect(201, "POST", "/sales/channels", "member", mailbox("member@acme.example"));
      await refused(member, { ...d, channel: "whatsapp" }, l, /^WhatsApp is sent by hand/);
      await refused(member, { ...d, channel: "linkedin" }, l, /^LinkedIn is sent by hand/);
      await refused(member, { ...d, status: "in_review" }, l, /Only a draft that passed review \(ready\)/);
      await refused(member, { ...d, status: "sent" }, l, /already sent/);
      await refused(member, { ...d, sendLock: { requestId: "x" } }, l, /being sent already/);
      await refused(member, { ...d, sendQueue: { at: T0, by: "user-member" } }, l, /already queued/);
      await refused(member, d, { ...l, doNotContact: true }, /do-not-contact list/);
      await refused(member, d, { ...l, contactRoutes: [{ kind: "phone", value: "98765 43210" }] }, /no email address/);
      // A teammate who isn't the lead's owner can't send it; a read-only person neither.
      await refused(await ctxFor("member2"), d, l, /Only the lead's owner or a venture head can send this draft/);
      await refused(await ctxFor("learner"), d, l, /read-only/);
      // The version rule: another version of this first message is being sent.
      const whatsappVersion = (await expect(201, "POST", `/sales/leads/${lead.id}/drafts`, "member", { channel: "whatsapp", body: "Hello Asha", submit: true })).data;
      await db.collection("sales_drafts").updateOne({ _id: whatsappVersion.id }, { $set: { sendLock: { requestId: "other" } } });
      await refused(member, d, l, /WhatsApp version of this first message is being sent/);
      await db.collection("sales_drafts").updateOne({ _id: whatsappVersion.id }, { $unset: { sendLock: "" } });
      // A mailbox named that isn't usable.
      const other = (await expect(201, "POST", "/sales/channels", "member2", mailbox("member2@acme.example"))).data;
      const named = await enqueueDraft(member, config, d, l, { now: T0, accountId: other.id });
      assert.equal(named.queued, false);
      assert.equal(email.sends.length, 0);
      assert.equal((await stored(draft.id)).sendQueue, undefined, "nothing refused was queued");

      // Queued: the first goes now, the next ones 4 minutes apart (the injected gap); `version` is the updatedAt this write set.
      const queued = await enqueueDraft(member, config, d, l, { now: T0, gapMs: () => 4 * MIN });
      assert.deepEqual(queued, { queued: true, notBefore: T0 });
      const entry = (await stored(draft.id)).sendQueue;
      assert.deepEqual([entry.by, entry.version.getTime(), entry.notBefore.getTime(), entry.attempts, entry.auto], ["user-member", T0.getTime(), T0.getTime(), 0, undefined]);
      assert.equal((await stored(draft.id)).updatedAt.getTime(), T0.getTime());
      assert.ok(await db.collection("audit_events").findOne({ action: "sales.draft.queue", objectId: draft.id }));
      await refused(member, await stored(draft.id), l, /already queued/);
      const notBefores: number[] = [];
      for (let index = 0; index < 2; index++) {
        const next = await newLead(expect);
        const nextDraft = await readyDraft(expect, next.id);
        const result = await enqueueDraft(member, config, await stored(nextDraft.id), await storedLead(next.id), { now: T0, gapMs: () => 4 * MIN, auto: true });
        assert.equal(result.queued, true);
        notBefores.push((result as { notBefore: Date }).notBefore.getTime());
      }
      assert.deepEqual(notBefores, [T0.getTime() + 4 * MIN, T0.getTime() + 8 * MIN]);
      // Late in the day: now is later than the last slot plus the gap, so it goes now; the one after falls past 19:00 and waits for the next
      // working day at 10:00.
      const lateSlots: Date[] = [];
      for (let index = 0; index < 2; index++) {
        const late = await newLead(expect);
        const lateDraft = await readyDraft(expect, late.id);
        const lateResult = await enqueueDraft(member, config, await stored(lateDraft.id), await storedLead(late.id), { now: ist("2026-11-23T18:58:00"), gapMs: () => 4 * MIN });
        lateSlots.push((lateResult as { notBefore: Date }).notBefore);
      }
      assert.deepEqual(lateSlots.map((slot) => slot.toISOString()), [ist("2026-11-23T18:58:00").toISOString(), ist("2026-11-24T10:00:00").toISOString()]);
      // Another sender is spaced on their own.
      const theirs = await newLead(expect, "member2");
      const theirDraft = await readyDraft(expect, theirs.id, {}, "member2");
      assert.deepEqual(await enqueueDraft(await ctxFor("member2"), config, await stored(theirDraft.id), await storedLead(theirs.id), { now: T0, gapMs: () => 4 * MIN }), { queued: true, notBefore: T0 });

      // Out of the queue: the person who queued it, a head or an admin; nobody else.
      await assert.rejects(unqueueDraft(await ctxFor("member2"), await stored(draft.id)), /Only the person who queued it, a venture head or an admin/);
      assert.equal(await unqueueDraft(await ctxFor("lead"), await stored(draft.id)), true);
      assert.equal((await stored(draft.id)).sendQueue, undefined);
      assert.equal(await unqueueDraft(member, await stored(draft.id)), false);
      assert.ok(await db.collection("audit_events").findOne({ action: "sales.draft.unqueue", objectId: draft.id, actorId: "user-lead" }));
    }, "queue_enqueue");
  } finally { email.restore(); }
});

test("the worker: sends as the sender, spaced, once even with two workers; a changed draft, a blocker or a lost member leaves the queue unsent, with a notice", { skip }, async () => {
  const email = standIn();
  try {
    await withSalesApp(async ({ api, db, database, config }) => {
      const { expect } = caller(api);
      const member = { database, db, actor: (await actorFor(db, { id: "user-member", email: "member@example.invalid", name: "Person member" }))!, via: "app" as const, channel: "api" as const, workspaceId: "workspace-a", settings: new Map() };
      const stored = async (id: string) => (await db.collection("sales_drafts").findOne({ _id: id }))!;
      await expect(201, "POST", "/sales/channels", "member", mailbox("member@acme.example"));
      const queue = async (now = T0, owner = member, handle = "member") => {
        const lead = await newLead(expect, handle);
        const draft = await readyDraft(expect, lead.id, {}, handle);
        const result = await enqueueDraft(owner, config, await stored(draft.id), (await db.collection("opportunities").findOne({ _id: lead.id }))!, { now, gapMs: () => 4 * MIN });
        assert.equal(result.queued, true, JSON.stringify(result));
        return { lead, draft };
      };
      const logs: Record<string, unknown>[] = [];
      let clock = T0;
      const worker = (gap = 5 * MIN) => createSendQueue({ database, env: config, now: () => clock, gapMs: () => gap, log: (line) => logs.push(line) });
      const notices = async (draftId: string) => db.collection("notification_outbox").find({ resourceType: "draft", resourceId: draftId }).toArray();

      // Two due for the same sender: one per tick, and the other is pushed to at least the gap after this send.
      const first = await queue();
      const second = await queue();
      const q = worker();
      clock = new Date(T0.getTime() - MIN);
      assert.equal(await q.runOnce(), 0, "nothing is due before its time");
      clock = new Date(T0.getTime() + 10 * MIN);
      assert.equal(await q.runOnce(), 1);
      assert.equal(email.sends.length, 1);
      const sent = await stored(first.draft.id);
      assert.deepEqual([sent.status, sent.sendQueue, sent.sentBy, sent.sentVia, sent.queueClaim], ["sent", undefined, "user-member", "smtp", undefined]);
      assert.equal(email.sends[0]!.idempotencyKey, `draft-${first.draft.id}-1`);
      assert.equal(sent.sendLog[0].requestId, `queue-${first.draft.id}-${T0.getTime()}-0`, "the requestId is fixed per draft, queue entry and attempt");
      const activity = (await db.collection("sales_activities").findOne({ draftId: first.draft.id, direction: "out" }))!;
      assert.deepEqual([activity.via, activity.actorId], ["app", "user-member"]);
      const sentAudit = (await db.collection("audit_events").findOne({ action: "sales.draft.sent", objectId: first.draft.id }))!;
      assert.deepEqual([sentAudit.channel, sentAudit.actorId], ["engine", "user-member"]);
      assert.equal((await stored(second.draft.id)).sendQueue.notBefore.getTime(), clock.getTime() + 5 * MIN);
      assert.equal(await q.runOnce(), 0, "the next one waits for the gap");
      clock = new Date(clock.getTime() + 5 * MIN);
      assert.equal(await q.runOnce(), 1);
      assert.equal((await stored(second.draft.id)).status, "sent");
      // One log line per send, without the message or the address.
      const sendLines = logs.filter((line) => line.event === "sales.send_queue.send");
      assert.deepEqual(sendLines.map((line) => line.outcome), ["sent", "sent"]);
      assert.ok(!JSON.stringify(logs).includes("@") && !JSON.stringify(logs).includes("dealer orders"));
      const day = await db.collection("sales_autopilot_days").findOne({ _id: "venture-a:2026-11-23" as never });
      assert.equal(day?.sent, 2);

      // Two workers at the same moment: the draft goes once.
      const race = await queue(clock);
      clock = new Date(clock.getTime() + 10 * MIN);
      const before = email.sends.length;
      const counts = await Promise.all([worker().runOnce(), worker().runOnce(), q.runOnce()]);
      assert.equal(counts.reduce((sum, count) => sum + count, 0), 1);
      assert.equal(email.sends.length, before + 1);
      assert.equal(await db.collection("sales_activities").countDocuments({ draftId: race.draft.id, direction: "out" }), 1);

      // A head's approval after it was queued changes no text: it stays queued and goes.
      const approvedLater = await queue(clock);
      await expect(200, "POST", `/sales/drafts/${approvedLater.draft.id}/approve`, "lead", {});
      const approvedEntry = (await stored(approvedLater.draft.id)).sendQueue;
      assert.equal(approvedEntry.version.getTime(), (await stored(approvedLater.draft.id)).updatedAt.getTime());
      clock = new Date(clock.getTime() + 10 * MIN);
      assert.equal(await q.runOnce(), 1);
      assert.equal((await stored(approvedLater.draft.id)).status, "sent");

      // A person edits a queued draft: it leaves the queue at once (back to review).
      const edited = await queue(clock);
      const patched = (await expect(200, "PATCH", `/sales/drafts/${edited.draft.id}`, "member", { body: "Hello Asha, a new text." })).data;
      assert.deepEqual([patched.status, patched.sendQueue], ["in_review", undefined]);
      // Changed some other way (the stored version moved): the worker takes it out unsent, audits why and tells the sender.
      const changed = await queue(clock);
      await db.collection("sales_drafts").updateOne({ _id: changed.draft.id }, { $set: { updatedAt: new Date(clock.getTime() + 1) } });
      clock = new Date(clock.getTime() + 10 * MIN);
      const sendsBefore = email.sends.length;
      await q.runOnce();
      assert.equal(email.sends.length, sendsBefore, "a changed draft is never sent");
      const changedNow = await stored(changed.draft.id);
      assert.deepEqual([changedNow.status, changedNow.sendQueue], ["ready", undefined]);
      const changedAudit = (await db.collection("audit_events").findOne({ action: "sales.draft.unqueue", objectId: changed.draft.id }))!;
      assert.match(String(changedAudit.metadata.reason), /changed after it was queued/);
      assert.equal(changedAudit.channel, "engine");
      const [changedNotice] = await notices(changed.draft.id);
      assert.deepEqual([changedNotice?.userId, changedNotice?.type, changedNotice?.title], ["user-member", "sales_needs_you", `Not sent: email to ${changed.lead.companyName}`]);
      assert.match(String(changedNotice?.body), /changed after it was queued.*open the draft/i);

      // A blocker: the lead is put on the do-not-contact list after it was queued (its drafts are discarded by the rule).
      const blocked = await queue(clock);
      await expect(201, "POST", "/sales/suppression", "lead", { kind: "email", value: blocked.lead.contactRoutes[0].value, reason: "Asked us to stop" });
      clock = new Date(clock.getTime() + 10 * MIN);
      await q.runOnce();
      const blockedNow = await stored(blocked.draft.id);
      assert.deepEqual([blockedNow.status, blockedNow.sendQueue], ["discarded", undefined]);
      assert.match(String((await notices(blocked.draft.id))[0]?.body), /discarded: The lead is on the do-not-contact list/);
      // A mailbox switched off meanwhile: refused at the send, out of the queue with what fixes it.
      const noBox = await queue(clock);
      await db.collection("sales_channel_accounts").updateMany({ ownerUserId: "user-member" }, { $set: { enabled: false } });
      clock = new Date(clock.getTime() + 10 * MIN);
      await q.runOnce();
      assert.equal((await stored(noBox.draft.id)).sendQueue, undefined);
      assert.match(String((await notices(noBox.draft.id))[0]?.body), /No email account is connected for you/);
      await db.collection("sales_channel_accounts").updateMany({ ownerUserId: "user-member" }, { $set: { enabled: true } });
      // The sender is no longer an active member: out of the queue, nothing sent as them.
      const gone = await queue(clock);
      await db.collection("memberships").updateOne({ userId: "user-member" }, { $set: { status: "removed" } });
      clock = new Date(clock.getTime() + 10 * MIN);
      const sendsNow = email.sends.length;
      await q.runOnce();
      assert.equal(email.sends.length, sendsNow);
      assert.equal((await stored(gone.draft.id)).sendQueue, undefined);
      assert.match(String((await db.collection("audit_events").findOne({ action: "sales.draft.unqueue", objectId: gone.draft.id }))!.metadata.reason), /no longer an active member/);
      await db.collection("memberships").updateOne({ userId: "user-member" }, { $set: { status: "active" } });

      // Outside working hours the worker waits for the next window instead of sending.
      const evening = await queue(clock);
      clock = ist("2026-11-23T20:00:00");
      await q.runOnce();
      assert.equal((await stored(evening.draft.id)).sendQueue.notBefore.toISOString(), ist("2026-11-24T10:00:00").toISOString());
    }, "queue_worker");
  } finally { email.restore(); }
});

test("the worker: a provider failure retries in 15 minutes and stops after 3 tries; an unclear send leaves the queue; the day's cap waits for the next working day", { skip }, async () => {
  const email = standIn();
  try {
    await withSalesApp(async ({ api, db, database, config }) => {
      const { expect } = caller(api);
      const member = { database, db, actor: (await actorFor(db, { id: "user-member", email: "member@example.invalid", name: "Person member" }))!, via: "app" as const, channel: "api" as const, workspaceId: "workspace-a", settings: new Map() };
      const stored = async (id: string) => (await db.collection("sales_drafts").findOne({ _id: id }))!;
      await expect(201, "POST", "/sales/channels", "member", mailbox("member@acme.example"));
      const queue = async (now: Date) => {
        const lead = await newLead(expect);
        const draft = await readyDraft(expect, lead.id);
        assert.equal((await enqueueDraft(member, config, await stored(draft.id), (await db.collection("opportunities").findOne({ _id: lead.id }))!, { now, gapMs: () => 4 * MIN })).queued, true);
        return draft;
      };
      let clock = T0;
      const q = createSendQueue({ database, env: config, now: () => clock, gapMs: () => 4 * MIN, log: () => undefined });

      email.state.answer = async () => ({ state: "failed", error: "Gmail refused the password: use an app password" });
      const failing = await queue(T0);
      for (let attempt = 1; attempt < MAX_ATTEMPTS; attempt++) {
        await q.runOnce();
        const entry = (await stored(failing.id)).sendQueue;
        assert.deepEqual([entry.attempts, entry.lastError, entry.notBefore.getTime()], [attempt, "Gmail refused the password: use an app password", clock.getTime() + RETRY_MS]);
        clock = entry.notBefore;
      }
      await q.runOnce();
      assert.equal(email.sends.length, MAX_ATTEMPTS);
      assert.deepEqual(new Set(email.sends.map((send) => send.idempotencyKey)).size, MAX_ATTEMPTS, "each try is its own attempt");
      const failed = await stored(failing.id);
      assert.deepEqual([failed.status, failed.sendQueue, failed.sendLock], ["ready", undefined, undefined]);
      const notice = (await db.collection("notification_outbox").findOne({ resourceId: failing.id }))!;
      assert.match(String(notice.body), /^It didn't go after 3 tries: Gmail refused the password/);

      // Unclear: the person says whether it went (it stays locked, out of the queue) and is told.
      email.state.answer = async () => ({ state: "uncertain", error: "The connection broke while the message was on its way" });
      clock = new Date(clock.getTime() + 10 * MIN);
      const unclear = await queue(clock);
      await q.runOnce();
      const unclearNow = await stored(unclear.id);
      assert.deepEqual([unclearNow.status, unclearNow.delivery.state, unclearNow.sendQueue, Boolean(unclearNow.sendLock)], ["ready", "uncertain", undefined, true]);
      assert.match(String((await db.collection("notification_outbox").findOne({ resourceId: unclear.id }))!.body), /couldn't confirm it went out/);
      const sends = email.sends.length;
      await q.runOnce();
      assert.equal(email.sends.length, sends, "an unclear send is never tried again by the queue");

      // The cap: 2 emails a day, one already used by the unclear send (it stays counted). The next goes; the one after waits for the next
      // working day at 10:00, quietly.
      await expect(200, "PUT", "/sales/settings?ventureId=venture-a", "lead", { dailyCaps: { email: 2 } });
      email.state.answer = async (request) => ({ state: "sent", externalId: `<${request.idempotencyKey}@acme.example>`, to: request.to });
      clock = new Date(clock.getTime() + 10 * MIN);
      const one = await queue(clock);
      const two = await queue(clock);
      assert.equal(await q.runOnce(), 1);
      assert.equal((await stored(one.id)).status, "sent");
      clock = (await stored(two.id)).sendQueue.notBefore;
      assert.equal(await q.runOnce(), 0);
      const waiting = await stored(two.id);
      assert.equal(waiting.status, "ready");
      assert.deepEqual([waiting.sendQueue.attempts, waiting.sendQueue.lastError, waiting.sendQueue.notBefore.toISOString()], [0, undefined, ist("2026-11-24T10:00:00").toISOString()]);
      assert.equal(await db.collection("notification_outbox").countDocuments({ resourceId: two.id }), 0, "a reached cap tells nobody");
    }, "queue_failures");
  } finally { email.restore(); }
});

test("POST /drafts/batch: a person only; each draft on its own; approve follows the approve route's rules; approve and send; unqueue; the Overview splits queued drafts out", { skip }, async () => {
  const email = standIn();
  try {
    await withSalesApp(async ({ api, db, origin }) => {
      const { call, expect } = caller(api);
      const stored = async (id: string) => (await db.collection("sales_drafts").findOne({ _id: id }))!;
      const batch = async (handle: string, body: unknown, status = 200) => draftBatchResultSchema.parse(successEnvelope(draftBatchResultSchema).parse((await expect(status, "POST", "/sales/drafts/batch", handle, body)).body).data);
      const lead = await newLead(expect);
      const draft = await readyDraft(expect, lead.id);

      // Claude never reaches it.
      const claude = await fetch(`${origin}/v1/sales/drafts/batch`, { method: "POST", headers: { "content-type": "application/json", ...internalHeaders("user-lead") }, body: JSON.stringify({ action: "approve", drafts: [{ id: draft.id }] }) });
      assert.equal(claude.status, 403);
      assert.equal((await stored(draft.id)).personApproval, undefined);
      await expect(400, "POST", "/sales/drafts/batch", "lead", { action: "approve", drafts: [] });

      // A play's first batch: only a head's approvals count, through the batch exactly as through the approve route.
      await db.collection("sales_plays").insertOne({ _id: "play-q", workspaceId: "workspace-a", ventureId: "venture-a", name: "Queue play", status: "running", batchSize: 2, firstBatchReviewed: false, createdAt: new Date(), updatedAt: new Date() });
      const p1 = await readyDraft(expect, (await newLead(expect, "member", { playId: "play-q" })).id);
      const p2 = await readyDraft(expect, (await newLead(expect, "member", { playId: "play-q" })).id);
      const byMember = await batch("member", { action: "approve", drafts: [{ id: p1.id }, { id: p2.id }] });
      assert.deepEqual([byMember.approved, byMember.skipped, byMember.results[0]!.reason], [0, 2, "Only a venture head or admin can approve a draft"]);
      const sendFirst = await batch("member", { action: "send", drafts: [{ id: p1.id }] });
      assert.match(String(sendFirst.results[0]!.reason), /first batch of a play needs a person's approval/);
      const byHead = await batch("lead", { action: "approve", drafts: [{ id: p1.id }, { id: p2.id }, { id: "no-such-draft" }] });
      assert.deepEqual(byHead.results.map((row) => row.outcome), ["approved", "approved", "skipped"]);
      assert.deepEqual([byHead.approved, byHead.skipped, byHead.results[2]!.reason], [2, 1, "Draft not found"]);
      assert.deepEqual([(await stored(p1.id)).personApproval.byHead, (await db.collection("sales_plays").findOne({ _id: "play-q" }))!.firstBatchReviewed], [true, true]);
      assert.equal(await db.collection("audit_events").countDocuments({ action: "sales.draft.approve", objectId: { $in: [p1.id, p2.id] } }), 2);
      // A stale version is skipped; a person's own reply is approved by its author already.
      const stale = await batch("lead", { action: "approve", drafts: [{ id: draft.id, expectedUpdatedAt: "2020-01-01T00:00:00.000Z" }] });
      assert.match(String(stale.results[0]!.reason), /changed since you opened it/);

      // Every message needs a person from here on.
      await expect(200, "PUT", "/sales/settings?ventureId=venture-a", "lead", { approvalMode: "person_approves_every_message" });
      await expect(201, "POST", "/sales/channels", "member", mailbox("member@acme.example"));
      const a = await readyDraft(expect, (await newLead(expect)).id);
      const b = await readyDraft(expect, (await newLead(expect)).id);
      const waLead = await newLead(expect);
      const wa = await readyDraft(expect, waLead.id, { channel: "whatsapp", subject: undefined, body: "Hello Asha" });
      const inReview = (await expect(201, "POST", `/sales/leads/${(await newLead(expect)).id}/drafts`, "member", { channel: "email", subject: "S", body: "Hello", submit: true })).data;
      // `send` alone doesn't approve.
      const notApproved = await batch("member", { action: "send", drafts: [{ id: b.id }] });
      assert.deepEqual([notApproved.queued, notApproved.results[0]!.reason], [0, "This venture needs a person's approval for every message before it is sent"]);
      // Someone who may not approve (not the lead's owner) gets the reason, and nothing changes.
      const notTheirs = await batch("member2", { action: "approve_and_send", drafts: [{ id: b.id }] });
      assert.deepEqual([notTheirs.approved, notTheirs.queued], [0, 0]);
      assert.match(String(notTheirs.results[0]!.reason), /Only the lead's owner or a venture head can send this draft/);
      assert.equal((await stored(b.id)).personApproval, undefined);

      const result = await batch("member", { action: "approve_and_send", drafts: [{ id: a.id }, { id: b.id }, { id: wa.id }, { id: inReview.id }, { id: a.id }] });
      assert.deepEqual(result.results.map((row) => [row.id, row.outcome]), [[a.id, "approved_and_queued"], [b.id, "approved_and_queued"], [wa.id, "approved"], [inReview.id, "skipped"]]);
      assert.deepEqual([result.approved, result.queued, result.unqueued, result.skipped], [3, 2, 0, 1]);
      assert.equal(result.results[2]!.reason, "WhatsApp is sent by hand: only emails go out from the send queue");
      assert.match(String(result.results[3]!.reason), /Only a draft that passed review/);
      const times = [result.results[0]!.notBefore!, result.results[1]!.notBefore!];
      assert.deepEqual([result.firstSendAt, result.lastSendAt], times);
      const spacing = Date.parse(times[1]!) - Date.parse(times[0]!);
      assert.ok(spacing >= 4 * MIN && spacing <= 10 * MIN, `spaced 4 to 10 minutes (${spacing} ms)`);
      const queuedA = await stored(a.id);
      assert.deepEqual([queuedA.sendQueue.by, queuedA.personApproval.by, queuedA.sendQueue.version.getTime()], ["user-member", "user-member", queuedA.updatedAt.getTime()]);
      assert.equal((await stored(wa.id)).personApproval.by, "user-member", "the WhatsApp draft stays approved");
      // No mailbox: approved, with what fixes it.
      const theirs = await readyDraft(expect, (await newLead(expect, "member2")).id, {}, "member2");
      const noBox = await batch("member2", { action: "approve_and_send", drafts: [{ id: theirs.id }] });
      assert.deepEqual([noBox.results[0]!.outcome, noBox.results[0]!.reason], ["approved", NO_MAILBOX]);

      // Lists: a queued draft is in neither "to review" nor "ready to send"; counts say how many wait for approval and how many are queued.
      const overview = (await expect(200, "GET", "/sales/overview?ventureId=venture-a", "lead")).data;
      const listed = [...overview.toReview, ...overview.readyToSend].map((row: { id: string }) => row.id);
      assert.ok(!listed.includes(a.id) && !listed.includes(b.id));
      assert.equal(overview.counts.queuedToSend, 2);
      const toApprove = await db.collection("sales_drafts").countDocuments({ status: "ready", personApproval: null, channel: { $ne: "call_opener" } });
      assert.equal(overview.counts.toApprove, toApprove);
      assert.ok(overview.counts.toApprove >= 1 && overview.counts.toReview >= overview.counts.toApprove);
      const ready = (await expect(200, "GET", "/sales/drafts?status=ready&ventureId=venture-a", "member")).data as unknown[];
      const row = draftSchema.parse(ready.find((item: any) => item.id === a.id));
      assert.equal(row.sendQueue?.by, "user-member");
      assert.equal((ready.find((item: any) => item.id === a.id) as any).queueClaim, undefined);

      // Out of the queue: not by a teammate; by the person who queued it or a head.
      const denied = await batch("member2", { action: "unqueue", drafts: [{ id: a.id }] });
      assert.match(String(denied.results[0]!.reason), /Only the person who queued it, a venture head or an admin/);
      const out = await batch("lead", { action: "unqueue", drafts: [{ id: a.id }, { id: inReview.id }] });
      assert.deepEqual([out.unqueued, out.skipped, out.results[1]!.reason], [1, 1, "This draft is not queued to send"]);
      assert.equal((await stored(a.id)).sendQueue, undefined);
      assert.equal((await expect(200, "GET", "/sales/overview?ventureId=venture-a", "lead")).data.counts.queuedToSend, 1);

      // Vetoing, discarding, marking sent by hand and sending through the mailbox each take a queued draft out of the queue.
      const requeue = async (id: string) => assert.equal((await batch("member", { action: "send", drafts: [{ id }] })).queued, 1);
      await requeue(a.id);
      await expect(200, "POST", `/sales/drafts/${a.id}/veto`, "member2", { reason: "Wrong tone" });
      assert.equal((await stored(a.id)).sendQueue, undefined);
      assert.equal((await stored(b.id)).sendQueue?.by, "user-member");
      await expect(200, "POST", `/sales/drafts/${b.id}/discard`, "member", {});
      assert.equal((await stored(b.id)).sendQueue, undefined);
      const c = await readyDraft(expect, (await newLead(expect)).id);
      assert.equal((await batch("member", { action: "approve_and_send", drafts: [{ id: c.id }] })).queued, 1);
      await expect(201, "POST", `/sales/drafts/${c.id}/sent`, "member", {});
      assert.deepEqual([(await stored(c.id)).status, (await stored(c.id)).sendQueue], ["sent", undefined]);
      const e = await readyDraft(expect, (await newLead(expect)).id);
      assert.equal((await batch("member", { action: "approve_and_send", drafts: [{ id: e.id }] })).queued, 1);
      await expect(201, "POST", `/sales/drafts/${e.id}/send`, "member", { requestId: "req-by-hand-0001" });
      assert.deepEqual([(await stored(e.id)).status, (await stored(e.id)).sendQueue], ["sent", undefined]);
      assert.equal((await call("GET", "/sales/overview?ventureId=venture-a", "lead")).data.counts.queuedToSend, 0);
    }, "queue_batch");
  } finally { email.restore(); }
});

test("send later: a local date and time in the venture's zone; a time that passed, a date that doesn't exist or one over 30 days ahead is refused", () => {
  const at = sendAtInstant("2026-11-24T15:00", DEFAULT_CALENDAR, T0);
  assert.deepEqual(at, { at: ist("2026-11-24T15:00:00") });
  const london = workCalendar({ workingDays: [1, 2, 3, 4, 5], blackoutDates: [], timezone: "Europe/London" });
  assert.deepEqual(sendAtInstant("2026-11-24T15:00", london, T0), { at: new Date("2026-11-24T15:00:00Z") });
  assert.match((sendAtInstant("2026-11-23T09:00", DEFAULT_CALENDAR, T0) as { reason: string }).reason, /That time has passed/);
  // Within the minute's grace it goes as soon as it can.
  assert.deepEqual(sendAtInstant("2026-11-23T10:30", DEFAULT_CALENDAR, new Date(T0.getTime() + 30_000)), { at: new Date(T0.getTime() + 30_000) });
  assert.match((sendAtInstant("2026-02-30T10:00", DEFAULT_CALENDAR, new Date("2026-02-01T05:00:00Z")) as { reason: string }).reason, /doesn't exist/);
  assert.match((sendAtInstant("2026-12-24T10:00", DEFAULT_CALENDAR, T0) as { reason: string }).reason, /up to 30 days ahead/);
  assert.match((sendAtInstant("2026-11-24 15:00", DEFAULT_CALENDAR, T0) as { reason: string }).reason, /Pick a date and a time/);
});

test("send later: scheduled entries keep their time (inside working hours, spaced), never hold up a plain queue, and are a person's choice only", { skip }, async () => {
  const email = standIn();
  try {
    await withSalesApp(async ({ api, db, database, config }) => {
      const { expect } = caller(api);
      const member: SalesCtx = { database, db, actor: (await actorFor(db, { id: "user-member", email: "member@example.invalid", name: "Person member" }))!, via: "app", channel: "api", workspaceId: "workspace-a", settings: new Map() };
      const stored = async (id: string) => (await db.collection("sales_drafts").findOne({ _id: id }))!;
      const storedLead = async (id: string) => (await db.collection("opportunities").findOne({ _id: id }))!;
      await expect(201, "POST", "/sales/channels", "member", mailbox("member@acme.example"));
      const fresh = async () => { const lead = await newLead(expect); const draft = await readyDraft(expect, lead.id); return { draft: await stored(draft.id), lead: await storedLead(lead.id) }; };
      const queue = async (sendAt?: string, extra: { auto?: boolean } = {}) => {
        const { draft, lead } = await fresh();
        return { id: String(draft._id), result: await enqueueDraft(member, config, draft, lead, { now: T0, gapMs: () => 4 * MIN, ...(sendAt ? { sendAt } : {}), ...extra }) };
      };
      const when = (result: Awaited<ReturnType<typeof enqueueDraft>>) => { assert.equal(result.queued, true, JSON.stringify(result)); return (result as { notBefore: Date }).notBefore.toISOString(); };

      const first = await queue();
      assert.equal(when(first.result), T0.toISOString());
      // Tomorrow 15:00 India time: exactly then, with the pick kept on the entry and in the audit.
      const later = await queue("2026-11-24T15:00");
      assert.equal(when(later.result), ist("2026-11-24T15:00:00").toISOString());
      assert.equal((await stored(later.id)).sendQueue.sendAt.toISOString(), ist("2026-11-24T15:00:00").toISOString());
      assert.equal((await db.collection("audit_events").findOne({ action: "sales.draft.queue", objectId: later.id }))!.metadata.sendAt, ist("2026-11-24T15:00:00").toISOString());
      // A plain "queue to send" after it still goes today, 4 minutes after the first: never behind tomorrow's.
      const plain = await queue();
      assert.equal(when(plain.result), new Date(T0.getTime() + 4 * MIN).toISOString());
      // A second pick at 15:02 keeps the gap from the one at 15:00.
      const close = await queue("2026-11-24T15:02");
      assert.equal(when(close.result), ist("2026-11-24T15:04:00").toISOString());
      // After 19:00 waits for the next working morning (10:00); one at 10:00 then goes 4 minutes later.
      const evening = await queue("2026-11-23T21:00");
      assert.equal(when(evening.result), ist("2026-11-24T10:00:00").toISOString());
      const morning = await queue("2026-11-24T10:00");
      assert.equal(when(morning.result), ist("2026-11-24T10:04:00").toISOString());
      // A plain queue fits between scheduled ones today: 10:38, clear of the two entries before it.
      const third = await queue();
      assert.equal(when(third.result), new Date(T0.getTime() + 8 * MIN).toISOString());

      // Refused: a time that passed; the autopilot never schedules.
      const passed = await queue("2026-11-23T09:00");
      assert.deepEqual([passed.result.queued, (passed.result as { reason: string }).reason], [false, "That time has passed: pick a later one"]);
      const auto = await queue("2026-11-24T12:00", { auto: true });
      assert.deepEqual([auto.result.queued, (auto.result as { reason: string }).reason], [false, "Only a person can schedule an email for later"]);
      assert.equal((await stored(passed.id)).sendQueue, undefined);

      // A mailbox pause lifted early brings waiting emails forward, but never one earlier than its pick.
      const account = (await db.collection("sales_channel_accounts").findOne({ ownerUserId: "user-member" }))!;
      await db.collection("sales_channel_accounts").updateOne({ _id: account._id }, { $set: { "guard.pauseKind": "password", "guard.pausedUntil": new Date(T0.getTime() + 48 * 60 * MIN) } });
      await db.collection("sales_drafts").updateOne({ _id: plain.id }, { $set: { "sendQueue.notBefore": new Date(T0.getTime() + 47 * 60 * MIN) } });
      assert.equal(await clearPause(db, (await db.collection("sales_channel_accounts").findOne({ _id: account._id }))!, "password", T0), true);
      assert.equal((await stored(plain.id)).sendQueue.notBefore.toISOString(), T0.toISOString());
      assert.equal((await stored(later.id)).sendQueue.notBefore.toISOString(), ist("2026-11-24T15:00:00").toISOString());

      // The worker leaves a scheduled entry alone until its time.
      const worker = createSendQueue({ database, env: config, now: () => new Date(T0.getTime() + 60 * MIN), gapMs: () => 4 * MIN, log: () => undefined });
      assert.equal(await worker.runOnce(), 1, "one of today's goes");
      assert.equal((await stored(later.id)).status, "ready");
      assert.ok((await stored(later.id)).sendQueue, "still queued for tomorrow");
    }, "queue_send_later");
  } finally { email.restore(); }
});

test("POST /drafts/batch with sendAt: only a send can be scheduled; a bad time is refused before anything is approved; a good one is kept", { skip }, async () => {
  const email = standIn();
  try {
    await withSalesApp(async ({ api, db }) => {
      const { expect } = caller(api);
      const stored = async (id: string) => (await db.collection("sales_drafts").findOne({ _id: id }))!;
      const batch = async (handle: string, body: unknown) => draftBatchResultSchema.parse(successEnvelope(draftBatchResultSchema).parse((await expect(200, "POST", "/sales/drafts/batch", handle, body)).body).data);
      await expect(201, "POST", "/sales/channels", "member", mailbox("member@acme.example"));
      const a = await readyDraft(expect, (await newLead(expect)).id);
      const b = await readyDraft(expect, (await newLead(expect)).id);
      // Local India date and time `days` from now.
      const local = (days: number, time: string) => `${new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(Date.now() + days * 24 * 60 * MIN))}T${time}`;
      await expect(400, "POST", "/sales/drafts/batch", "member", { action: "approve", drafts: [{ id: a.id }], sendAt: local(2, "11:00") });
      await expect(400, "POST", "/sales/drafts/batch", "member", { action: "send", drafts: [{ id: a.id }], sendAt: "tomorrow" });
      const tooFar = await batch("member", { action: "send", drafts: [{ id: a.id }], sendAt: local(40, "11:00") });
      assert.deepEqual([tooFar.queued, tooFar.results[0]!.reason], [0, "It can be scheduled up to 30 days ahead: pick an earlier day"]);
      // Every message needs a person: a bad time skips the draft before it is approved.
      await expect(200, "PUT", "/sales/settings?ventureId=venture-a", "lead", { approvalMode: "person_approves_every_message" });
      const past = await batch("member", { action: "approve_and_send", drafts: [{ id: b.id }], sendAt: local(-2, "11:00") });
      assert.deepEqual([past.approved, past.skipped, past.results[0]!.reason], [0, 1, "That time has passed: pick a later one"]);
      assert.equal((await stored(b.id)).personApproval, undefined);
      const good = await batch("member", { action: "approve_and_send", drafts: [{ id: b.id }], sendAt: local(3, "11:00") });
      assert.deepEqual(good.results.map((row) => row.outcome), ["approved_and_queued"]);
      const entry = (await stored(b.id)).sendQueue;
      assert.ok(entry.sendAt instanceof Date);
      assert.ok(entry.notBefore.getTime() >= entry.sendAt.getTime(), "no earlier than the time picked");
      assert.equal(good.results[0]!.notBefore, entry.notBefore.toISOString());
      // Listed with its pick, and taken back like any other.
      const ready = (await expect(200, "GET", "/sales/drafts?status=ready&ventureId=venture-a", "member")).data as any[];
      assert.equal(draftSchema.parse(ready.find((item) => item.id === b.id)).sendQueue?.sendAt, entry.sendAt.toISOString());
      assert.equal((await batch("member", { action: "unqueue", drafts: [{ id: b.id }] })).unqueued, 1);
    }, "queue_batch_later");
  } finally { email.restore(); }
});

test("holds and the venture's switch: taken out stays out for the autopilot, automatic entries stop when automatic sending stops, a person's stay", { skip }, async () => {
  const email = standIn();
  try {
    await withSalesApp(async ({ api, db, database, config }) => {
      const { expect } = caller(api);
      const ctxFor = async (handle: string): Promise<SalesCtx> => ({ database, db, actor: (await actorFor(db, { id: `user-${handle}`, email: `${handle}@example.invalid`, name: `Person ${handle}` }))!, via: "app", channel: "api", workspaceId: "workspace-a", settings: new Map() });
      const member = await ctxFor("member");
      const stored = async (id: string) => (await db.collection("sales_drafts").findOne({ _id: id }))!;
      const leadOf = async (id: string) => (await db.collection("opportunities").findOne({ _id: id }))!;
      await expect(201, "POST", "/sales/channels", "member", mailbox("member@acme.example"));
      const fresh = async () => { const lead = await newLead(expect); return { lead, draft: await readyDraft(expect, lead.id) }; };
      const enqueue = async (id: string, leadId: string, now: Date, auto = false) => enqueueDraft(member, config, await stored(id), await leadOf(leadId), { now, gapMs: () => 4 * MIN, ...(auto ? { auto: true } : {}) });
      const autopilot = async (value: Record<string, unknown>) => db.collection("sales_settings").updateOne({ _id: "venture-a" as never, workspaceId: "workspace-a" }, { $set: { autopilot: value } }, { upsert: true });
      let clock = T0;
      const q = createSendQueue({ database, env: config, now: () => clock, gapMs: () => 5 * MIN, log: () => undefined });

      // A head takes it back: held; the autopilot can't queue it again, a person can (which lifts the hold).
      const a = await fresh();
      assert.equal((await enqueue(a.draft.id, a.lead.id, clock)).queued, true);
      assert.equal(await unqueueDraft(await ctxFor("lead"), await stored(a.draft.id), clock), true);
      assert.deepEqual([(await stored(a.draft.id)).queueHold.by, (await stored(a.draft.id)).queueHold.reason], ["user-lead", "Taken out of the send queue by Person lead"]);
      assert.deepEqual(await enqueue(a.draft.id, a.lead.id, clock, true), { queued: false, reason: HELD });
      assert.equal((await stored(a.draft.id)).sendQueue, undefined);
      assert.equal((await enqueue(a.draft.id, a.lead.id, clock)).queued, true);
      assert.equal((await stored(a.draft.id)).queueHold, undefined, "a person queueing it lifts the hold");
      await unqueueDraft(member, await stored(a.draft.id), clock);
      // The worker takes one out (it changed): held too, so the autopilot doesn't queue the same failure round after round.
      const b = await fresh();
      assert.equal((await enqueue(b.draft.id, b.lead.id, clock, true)).queued, true);
      await db.collection("sales_drafts").updateOne({ _id: b.draft.id }, { $set: { updatedAt: new Date(clock.getTime() + 1) } });
      await autopilot({ enabled: true, runAsUserId: "user-member", send: "automatic" });
      await q.runOnce();
      assert.match(String((await stored(b.draft.id)).queueHold?.reason), /changed after it was queued/);
      assert.deepEqual(await enqueue(b.draft.id, b.lead.id, clock, true), { queued: false, reason: HELD });

      // dropAutoQueued: the autopilot's entries leave (no hold), not one locked by a send in progress, not a person's.
      clock = new Date(clock.getTime() + 10 * MIN);
      const [auto1, auto2, own] = [await fresh(), await fresh(), await fresh()];
      for (const [row, auto] of [[auto1, true], [auto2, true], [own, false]] as const) assert.equal((await enqueue(row.draft.id, row.lead.id, clock, auto)).queued, true);
      await db.collection("sales_drafts").updateOne({ _id: auto2.draft.id }, { $set: { sendLock: { requestId: "in-flight" } } });
      assert.equal(await dropAutoQueued({ db, workspaceId: "workspace-a" }, "venture-a", "The autopilot was switched off", clock), 1);
      const dropped = await stored(auto1.draft.id);
      assert.deepEqual([dropped.sendQueue, dropped.queueHold], [undefined, undefined]);
      assert.ok((await stored(auto2.draft.id)).sendQueue && (await stored(own.draft.id)).sendQueue);
      assert.equal((await db.collection("audit_events").findOne({ action: "sales.draft.unqueue", objectId: auto1.draft.id }))!.metadata.reason, "The autopilot was switched off");
      assert.equal((await enqueue(auto1.draft.id, auto1.lead.id, clock, true)).queued, true, "no hold: the autopilot may queue it again once it sends automatically");
      await db.collection("sales_drafts").updateMany({ _id: { $in: [auto1.draft.id, auto2.draft.id, own.draft.id] } }, { $unset: { sendQueue: "", sendLock: "" } });

      // The worker checks the switch itself before sending an automatic entry.
      const sends = () => email.sends.length;
      clock = new Date(clock.getTime() + 10 * MIN);
      const goes = await fresh();
      assert.equal((await enqueue(goes.draft.id, goes.lead.id, clock, true)).queued, true);
      assert.equal(await q.runOnce(), 1, "on, automatic, as this person: it goes");
      for (const [setting, why] of [[{ enabled: true, runAsUserId: "user-member", send: "by_hand" }, "by hand"], [{ enabled: false, runAsUserId: "user-member", send: "automatic" }, "off"], [{ enabled: true, runAsUserId: "user-lead", send: "automatic" }, "another person"]] as const) {
        await autopilot(setting);
        clock = new Date(clock.getTime() + 10 * MIN);
        const auto = await fresh();
        assert.equal((await enqueue(auto.draft.id, auto.lead.id, clock, true)).queued, true);
        const mine = await fresh();
        assert.equal((await enqueue(mine.draft.id, mine.lead.id, clock)).queued, true);
        const before = sends();
        await q.runOnce();
        const autoNow = await stored(auto.draft.id);
        assert.deepEqual([autoNow.status, autoNow.sendQueue, autoNow.queueHold, sends()], ["ready", undefined, undefined, before], why);
        const why2 = (await db.collection("audit_events").findOne({ action: "sales.draft.unqueue", objectId: auto.draft.id }))!;
        assert.equal(why2.metadata.reason, AUTO_OFF);
        assert.equal(await db.collection("notification_outbox").countDocuments({ resourceId: auto.draft.id }), 0);
        // A person's own entry is untouched by the switch: it goes on the next tick.
        clock = new Date((await stored(mine.draft.id)).sendQueue.notBefore.getTime() + 6 * MIN);
        assert.equal(await q.runOnce(), 1, why);
        assert.equal((await stored(mine.draft.id)).status, "sent");
      }
    }, "queue_holds");
  } finally { email.restore(); }
});

test("one sender's sends across two API processes: a second worker never sends for the same sender at once, and waits for the gap", { skip }, async () => {
  const email = standIn();
  try {
    await withSalesApp(async ({ api, db, database, config }) => {
      const { expect } = caller(api);
      const member = { database, db, actor: (await actorFor(db, { id: "user-member", email: "member@example.invalid", name: "Person member" }))!, via: "app" as const, channel: "api" as const, workspaceId: "workspace-a", settings: new Map() };
      const stored = async (id: string) => (await db.collection("sales_drafts").findOne({ _id: id }))!;
      await expect(201, "POST", "/sales/channels", "member", mailbox("member@acme.example"));
      const queueTwo = async (at: Date) => {
        const ids: string[] = [];
        for (let index = 0; index < 2; index++) {
          const lead = await newLead(expect);
          const draft = await readyDraft(expect, lead.id);
          assert.equal((await enqueueDraft(member, config, await stored(draft.id), (await db.collection("opportunities").findOne({ _id: lead.id }))!, { now: at, gapMs: () => 4 * MIN })).queued, true);
          ids.push(draft.id);
        }
        // Both due at the same instant (as after the cap, or the night).
        await db.collection("sales_drafts").updateMany({ _id: { $in: ids } }, { $set: { "sendQueue.notBefore": at } });
        return ids;
      };
      let clock = T0;
      const worker = () => createSendQueue({ database, env: config, now: () => clock, gapMs: () => 5 * MIN, log: () => undefined });
      const sentOf = async (ids: string[]) => (await db.collection("sales_drafts").find({ _id: { $in: ids }, status: "sent" }).toArray()).map((row) => String(row._id));

      // Worker B runs while worker A is in the middle of sending (inside the provider call): B sends nothing for this sender.
      const first = await queueTwo(clock);
      const a = worker();
      const b = worker();
      let fromB: number | undefined;
      const sendAnswer = email.state.answer;
      email.state.answer = async (request) => { if (fromB === undefined) fromB = await b.runOnce(); return sendAnswer(request); };
      assert.equal(await a.runOnce(), 1);
      email.state.answer = sendAnswer;
      assert.equal(fromB, 0);
      assert.equal((await sentOf(first)).length, 1);
      const waiting = first.find((id) => !(email.sends.map((send) => send.idempotencyKey).includes(`draft-${id}-1`)))!;
      assert.ok((await stored(waiting)).sendQueue.notBefore.getTime() >= clock.getTime() + 5 * MIN, "the other waits at least the gap");

      // Two workers at the same moment: exactly one goes.
      clock = new Date(clock.getTime() + 30 * MIN);
      await db.collection("sales_drafts").updateOne({ _id: waiting }, { $unset: { sendQueue: "" } });
      const second = await queueTwo(clock);
      const counts = await Promise.all([worker().runOnce(), worker().runOnce()]);
      assert.equal(counts[0]! + counts[1]!, 1);
      assert.equal((await sentOf(second)).length, 1);

      // The last send was less than the gap ago (another process put a draft back on that instant): it waits, never sent in the same second.
      const other = (await stored(second[0]!)).status === "sent" ? second[1]! : second[0]!;
      await db.collection("sales_drafts").updateOne({ _id: other }, { $set: { "sendQueue.notBefore": clock } });
      const before = email.sends.length;
      assert.equal(await worker().runOnce(), 0);
      assert.equal(email.sends.length, before);
      assert.ok((await stored(other)).sendQueue.notBefore.getTime() >= clock.getTime() + 5 * MIN);
    }, "queue_senders");
  } finally { email.restore(); }
});

test("replies, proposals and other messages are never queued; the batch approves them and says why they weren't queued", { skip }, async () => {
  const email = standIn();
  try {
    await withSalesApp(async ({ api, db, database, config }) => {
      const { expect } = caller(api);
      const member = { database, db, actor: (await actorFor(db, { id: "user-member", email: "member@example.invalid", name: "Person member" }))!, via: "app" as const, channel: "api" as const, workspaceId: "workspace-a", settings: new Map() };
      await expect(201, "POST", "/sales/channels", "member", mailbox("member@acme.example"));
      await expect(200, "PUT", "/sales/settings?ventureId=venture-a", "lead", { approvalMode: "person_approves_every_message" });
      const lead = await newLead(expect);
      const now = new Date();
      await db.collection("sales_activities").insertOne({ _id: "inbound-q1", workspaceId: "workspace-a", ventureId: "venture-a", leadId: lead.id, actorId: "user-member", via: "app", kind: "email", direction: "in", body: "Interested, send details", at: now, createdAt: now });
      const reply = await readyDraft(expect, lead.id, { purpose: "reply", inReplyTo: "inbound-q1", subject: "Re: Orders", checkByClaude: true });
      const storedReply = (await db.collection("sales_drafts").findOne({ _id: reply.id }))!;
      const storedLead = (await db.collection("opportunities").findOne({ _id: lead.id }))!;
      assert.equal(storedReply.status, "ready");
      assert.deepEqual(await enqueueDraft(member, config, { ...storedReply, personApproval: { by: "user-member" } }, storedLead), { queued: false, reason: "A reply is sent right away from the Inbox, not from the queue" });
      for (const purpose of ["proposal", "other"]) {
        const refused = await enqueueDraft(member, config, { ...storedReply, purpose, personApproval: { by: "user-member" } }, storedLead);
        assert.deepEqual(refused, { queued: false, reason: "Only first messages and follow-ups go out from the send queue: send this one yourself" });
      }
      const result = draftBatchResultSchema.parse((await expect(200, "POST", "/sales/drafts/batch", "member", { action: "approve_and_send", drafts: [{ id: reply.id }] })).data);
      assert.deepEqual([result.results[0]!.outcome, result.results[0]!.reason, result.approved, result.queued], ["approved", "A reply is sent right away from the Inbox, not from the queue", 1, 0]);
      assert.equal((await db.collection("sales_drafts").findOne({ _id: reply.id }))!.sendQueue, undefined);
    }, "queue_replies");
  } finally { email.restore(); }
});

// ---- The one reply the app sends by itself: the practice sample's link to a creator who clearly said yes (docs/sales-autopilot.md rule 10).
const SAMPLE_LINK = "https://drive.google.com/file/d/1QVTHBZ_ZiFXv2cW97oFlxDXmkgveruTw/view";
const YES_BODY = `Thank you, here it is:\n${SAMPLE_LINK}\nIf you like it, I can cut one from your next video too.`;
const approvedSample = () => ({ link: SAMPLE_LINK, video: "https://www.youtube.com/watch?v=AAAAAAAAAAA", version: 1, note: "cut from the 'terms' moment", state: "approved", check: { state: "opens", at: new Date() }, attachedAt: new Date(), attachedBy: "user-lead", attachedVia: "claude", approvedAt: new Date(), approvedBy: "user-lead" });
/** The autopilot on for venture-a, as `runAs`, with its reply step and the switch on (send mode by hand: the switch doesn't depend on it). */
const YES_ON = { enabled: true, runAsUserId: "user-member", replies: true, sampleOnYes: true, send: "by_hand" };
let yesCount = 0;
/**
 * A creator's yes and the autopilot's reviewed answer to it, as the reply step leaves them: their message (sorted "interested", in a
 * thread for email, on an account for Instagram) and the answer that carries the sample's link (`autoSend`), on a lead whose sample is approved.
 */
async function answeredYes(db: any, leadId: string, at: Date, input: { channel?: "email" | "instagram"; accountId: string }) {
  const n = ++yesCount;
  const channel = input.channel ?? "email";
  const activityId = `yes-in-${n}`;
  // An email from an address that isn't the lead's first one: the answer goes back to the address that wrote.
  const message = channel === "email" ? { accountId: input.accountId, externalId: `<yes-${n}@creator.example>`, threadKey: `<thread-${n}@creator.example>`, subject: "Your reel", from: `Reels${n}@Creator${n}.example` } : { accountId: input.accountId, externalId: `mid.yes-${n}` };
  await db.collection("sales_activities").insertOne({ _id: activityId, workspaceId: "workspace-a", ventureId: "venture-a", leadId, actorId: "user-member", via: "system", kind: channel, direction: "in", body: "Yes please, send it over!", replyType: "interested", at, createdAt: at, message });
  await db.collection("opportunities").updateOne({ _id: leadId }, { $set: { sample: approvedSample() } });
  const session = `auto-w:queue-yes-${n}`;
  const draftId = `yes-draft-${n}`;
  await db.collection("sales_drafts").insertOne({
    _id: draftId, workspaceId: "workspace-a", ventureId: "venture-a", leadId, inReplyTo: activityId, channel, purpose: "reply", ...(channel === "email" ? { subject: "Re: Your reel" } : {}), body: YES_BODY,
    status: "ready", authorId: "user-member", authorVia: "claude", authorSessionId: session, review: { result: "pass", issues: [], notes: "", via: "claude", by: "user-member", at, sessionId: "auto-r:queue-yes" },
    autoSend: { kind: "sample_yes", activityId, at, sessionId: session }, createdAt: at, updatedAt: at,
  });
  return { activityId, draftId };
}

test("the answer to a yes to the practice sample: queued only by the autopilot as the run-as person, a few minutes later on any day and hour, sent in their thread; every check again before it goes", { skip }, async () => {
  const email = standIn();
  try {
    await withSalesApp(async ({ api, db, database, config }) => {
      const { expect } = caller(api);
      const ctxFor = async (handle: string): Promise<SalesCtx> => ({ database, db, actor: (await actorFor(db, { id: `user-${handle}`, email: `${handle}@example.invalid`, name: `Person ${handle}` }))!, via: "app", channel: "api", workspaceId: "workspace-a", settings: new Map() });
      const stored = async (id: string) => (await db.collection("sales_drafts").findOne({ _id: id }))!;
      const leadOf = async (id: string) => (await db.collection("opportunities").findOne({ _id: id }))!;
      const autopilot = async (value: Record<string, unknown>) => db.collection("sales_settings").updateOne({ _id: "venture-a" as never, workspaceId: "workspace-a" }, { $set: { autopilot: value } }, { upsert: true });
      const box = (await expect(201, "POST", "/sales/channels", "member", mailbox("member@acme.example"))).data.id as string;
      await autopilot(YES_ON);
      // Sunday 23:30 in India: not a working day, and past the window. A cold email queued now would wait for Monday 10:00; this answer doesn't.
      let clock = ist("2026-11-29T23:30:00");
      const q = createSendQueue({ database, env: config, now: () => clock, gapMs: () => 5 * MIN, log: () => undefined });
      const lead = await newLead(expect);
      const yes = await answeredYes(db, lead.id, new Date(clock.getTime() - 10 * MIN), { accountId: box });
      const d = await stored(yes.draftId);
      const l = await leadOf(lead.id);
      // A fresh context per call: a context keeps the venture settings it read once, and these change between calls.
      const enqueue = async (handle: string, draft: any, leadDoc: any, auto = true) => enqueueDraft(await ctxFor(handle), config, draft, leadDoc, { now: clock, delayMs: () => 3 * MIN, ...(auto ? { auto: true } : {}) });

      // Only the autopilot queues it, and only that answer: a person's queueing, or a plain reply, is refused as every reply is.
      assert.deepEqual(await enqueue("member", d, l, false), { queued: false, reason: REPLY_NOT_QUEUED });
      const { autoSend: _auto, ...plain } = d;
      assert.deepEqual(await enqueue("member", plain, l), { queued: false, reason: REPLY_NOT_QUEUED }, "a plain reply never enters the queue");
      // Only as the run-as person, and only while the switch, the reply step and the autopilot are on.
      assert.deepEqual(await enqueue("lead", d, l), { queued: false, reason: SAMPLE_YES_OFF });
      for (const off of [{ sampleOnYes: false }, { replies: false }, { review: false }, { enabled: false }]) {
        await autopilot({ ...YES_ON, ...off });
        assert.deepEqual(await enqueue("member", d, l), { queued: false, reason: SAMPLE_YES_OFF }, JSON.stringify(off));
      }
      await autopilot(YES_ON);
      // The records' checks (sampleYesBlocker), each in plain words.
      const refused = async (draft: any, leadDoc: any, pattern: RegExp) => {
        const result = await enqueue("member", draft, leadDoc);
        assert.equal(result.queued, false, String(pattern));
        assert.match((result as { reason: string }).reason, pattern);
      };
      await refused(d, { ...l, sample: { ...l.sample, state: "to_approve" } }, /isn't approved for sending/);
      await refused(d, { ...l, sample: { ...l.sample, state: "shared" } }, /already sent/);
      await refused({ ...d, body: `${YES_BODY}\nMore of our work: https://acme.example/work` }, l, /link other than the practice sample's/);
      await refused({ ...d, body: "Thank you, sending it soon." }, l, /doesn't carry the practice sample's link/);
      await refused(d, { ...l, doNotContact: true }, /do-not-contact/);
      await refused({ ...d, authorSessionId: "chat-session-1" }, l, /changed after it was written/);
      await refused({ ...d, review: undefined }, l, /hasn't passed the separate review/);
      // Only the autopilot's own check counts: a person's pass in the app, or a Claude chat's, leaves it for a person.
      await refused({ ...d, review: { ...d.review, via: "app" } }, l, /checked by a person or in a Claude chat/);
      await refused({ ...d, review: { ...d.review, sessionId: "ses_reviewchat_000001" } }, l, /checked by a person or in a Claude chat/);
      assert.equal((await stored(yes.draftId)).sendQueue, undefined);

      // Queued: an automatic entry of its own kind, 3 minutes from now (not moved to Monday's window).
      assert.deepEqual(await enqueue("member", d, l), { queued: true, notBefore: new Date(clock.getTime() + 3 * MIN) });
      const entry = (await stored(yes.draftId)).sendQueue;
      assert.deepEqual([entry.by, entry.auto, entry.kind, entry.accountId], ["user-member", true, "sample_yes", box], "from the mailbox their email came in on");
      assert.equal((await db.collection("audit_events").findOne({ action: "sales.draft.queue", objectId: yes.draftId }))!.metadata.kind, "sample_yes");
      clock = new Date(clock.getTime() + 2 * MIN);
      assert.equal(await q.runOnce(), 0, "not before its time");
      clock = new Date(entry.notBefore.getTime() + 1_000);
      assert.equal(await q.runOnce(), 1, "sent on a Sunday night, a few minutes after the yes");
      assert.equal(email.sends.length, 1);
      const sent = email.sends[0]!;
      const their = (await db.collection("sales_activities").findOne({ _id: yes.activityId }))!.message;
      assert.deepEqual([String(sent.account._id), sent.inReplyTo?.externalId, sent.inReplyTo?.threadKey, sent.subject], [box, their.externalId, their.threadKey, "Re: Your reel"], "from the mailbox they wrote to, in their thread");
      assert.equal(sent.to, their.from.toLowerCase(), "to the address that wrote, not the lead's first one");
      assert.notEqual(sent.to, lead.contactRoutes.find((route: { kind: string }) => route.kind === "email").value);
      assert.equal(sent.body.split(SAMPLE_LINK).length, 2, "the link once");
      const after = await stored(yes.draftId);
      assert.deepEqual([after.status, after.sentBy, after.sendQueue, after.queueHold], ["sent", "user-member", undefined, undefined]);
      assert.ok(after.autoSend.sentAt instanceof Date);
      assert.equal((await leadOf(lead.id)).sample.state, "shared");
      const notice = (await db.collection("notification_outbox").findOne({ idempotencyKey: `draft:${yes.draftId}:sample_yes_sent` }))!;
      assert.deepEqual([notice.userId, notice.title, notice.resourceType, notice.resourceId], ["user-member", `Sent the sample link to ${lead.companyName} (they said yes)`, "opportunity", lead.id]);
      assert.match(notice.body, /by email/);
      assert.ok(await db.collection("audit_events").findOne({ action: "sales.draft.auto_reply_sent", objectId: yes.draftId, actorId: "user-member" }));
      assert.equal(await q.runOnce(), 0, "never twice");
      assert.equal(email.sends.length, 1);

      // At send time the switch is checked again: off, it leaves the queue unsent, without a hold or a notice.
      clock = new Date(clock.getTime() + 10 * MIN);
      const second = await newLead(expect);
      const yes2 = await answeredYes(db, second.id, new Date(clock.getTime() - 5 * MIN), { accountId: box });
      assert.equal((await enqueue("member", await stored(yes2.draftId), await leadOf(second.id))).queued, true);
      await autopilot({ ...YES_ON, sampleOnYes: false });
      clock = new Date(clock.getTime() + 4 * MIN);
      await q.runOnce();
      const off = await stored(yes2.draftId);
      assert.deepEqual([off.status, off.sendQueue, off.queueHold, email.sends.length], ["ready", undefined, undefined, 1]);
      assert.equal((await db.collection("audit_events").findOne({ action: "sales.draft.unqueue", objectId: yes2.draftId }))!.metadata.reason, SAMPLE_YES_OFF);
      assert.equal(await db.collection("notification_outbox").countDocuments({ resourceId: yes2.draftId }), 0);
      await autopilot(YES_ON);

      // And the records: they wrote again meanwhile, so it leaves the queue for a person, who is told.
      clock = new Date(clock.getTime() + 10 * MIN);
      const third = await newLead(expect);
      const yes3 = await answeredYes(db, third.id, new Date(clock.getTime() - 5 * MIN), { accountId: box });
      assert.equal((await enqueue("member", await stored(yes3.draftId), await leadOf(third.id))).queued, true);
      await db.collection("sales_activities").insertOne({ _id: "yes-again", workspaceId: "workspace-a", ventureId: "venture-a", leadId: third.id, actorId: "user-member", via: "system", kind: "email", direction: "in", body: "Also, what would it cost?", at: clock, createdAt: clock });
      clock = new Date(clock.getTime() + 4 * MIN);
      await q.runOnce();
      const waits = await stored(yes3.draftId);
      assert.deepEqual([waits.status, waits.sendQueue, email.sends.length], ["ready", undefined, 1]);
      assert.equal(waits.queueHold?.reason, "They wrote again after it, so it waits for you");
      const told = (await db.collection("notification_outbox").findOne({ resourceType: "draft", resourceId: yes3.draftId }))!;
      assert.deepEqual([told.userId, told.title], ["user-member", `Not sent: email to ${third.companyName}`]);

      // Switching only the answers off drops only theirs; switching only automatic cold sending off drops only the cold ones.
      clock = new Date(clock.getTime() + 10 * MIN);
      const fourth = await newLead(expect);
      const yes4 = await answeredYes(db, fourth.id, new Date(clock.getTime() - 5 * MIN), { accountId: box });
      assert.equal((await enqueue("member", await stored(yes4.draftId), await leadOf(fourth.id))).queued, true);
      const coldLead = await newLead(expect);
      const cold = await readyDraft(expect, coldLead.id);
      assert.equal((await enqueueDraft(await ctxFor("member"), config, await stored(cold.id), await leadOf(coldLead.id), { now: clock, gapMs: () => 4 * MIN, auto: true })).queued, true);
      assert.ok((await stored(cold.id)).sendQueue.notBefore.getTime() >= ist("2026-11-30T10:00:00").getTime(), "a cold email keeps the working window");
      assert.equal(await dropAutoQueued({ db, workspaceId: "workspace-a" }, "venture-a", AUTO_OFF, clock, "cold"), 1);
      assert.deepEqual([(await stored(cold.id)).sendQueue, (await stored(yes4.draftId)).sendQueue?.kind], [undefined, "sample_yes"]);
      assert.equal(await dropAutoQueued({ db, workspaceId: "workspace-a" }, "venture-a", SAMPLE_YES_OFF, clock, "sample_yes"), 1);
      assert.equal((await stored(yes4.draftId)).sendQueue, undefined);
      const dropped = (await db.collection("audit_events").findOne({ action: "sales.draft.unqueue", objectId: yes4.draftId }))!;
      assert.deepEqual([dropped.metadata.reason, dropped.metadata.kind], [SAMPLE_YES_OFF, "sample_yes"]);
    }, "queue_sample_yes");
  } finally { email.restore(); }
});

test("the answer to a yes goes only from the mailbox and to the address the yes came from; a handled message, an answer by hand or a change before it goes leaves it for a person", { skip }, async () => {
  const email = standIn();
  try {
    await withSalesApp(async ({ api, db, database, config }) => {
      const { expect } = caller(api);
      const ctxFor = async (handle: string): Promise<SalesCtx> => ({ database, db, actor: (await actorFor(db, { id: `user-${handle}`, email: `${handle}@example.invalid`, name: `Person ${handle}` }))!, via: "app", channel: "api", workspaceId: "workspace-a", settings: new Map() });
      const stored = async (id: string) => (await db.collection("sales_drafts").findOne({ _id: id }))!;
      const leadOf = async (id: string) => (await db.collection("opportunities").findOne({ _id: id }))!;
      const box = (await expect(201, "POST", "/sales/channels", "member", mailbox("member@acme.example"))).data.id as string;
      const teammates = (await expect(201, "POST", "/sales/channels", "member2", mailbox("member2@acme.example"))).data.id as string;
      await db.collection("sales_settings").updateOne({ _id: "venture-a" as never, workspaceId: "workspace-a" }, { $set: { autopilot: YES_ON } });
      // Monday 21:00 in India: past the window.
      let clock = ist("2026-11-30T21:00:00");
      const q = createSendQueue({ database, env: config, now: () => clock, gapMs: () => 5 * MIN, log: () => undefined });
      const enqueue = async (draftId: string, leadId: string) => enqueueDraft(await ctxFor("member"), config, await stored(draftId), await leadOf(leadId), { now: clock, auto: true, delayMs: () => 3 * MIN });
      const refusedNow = async (row: { draftId: string; lead: { id: string } }, pattern: RegExp) => {
        const result = await enqueue(row.draftId, row.lead.id);
        assert.equal(result.queued, false, String(pattern));
        assert.match((result as { reason: string }).reason, pattern);
      };
      const fresh = async (accountId = box) => { const lead = await newLead(expect); return { lead, ...await answeredYes(db, lead.id, new Date(clock.getTime() - 5 * MIN), { accountId }) }; };
      const answeredByHand = (row: { lead: { id: string }; activityId: string }) => db.collection("sales_activities").insertOne({ _id: `out-${row.activityId}`, workspaceId: "workspace-a", ventureId: "venture-a", leadId: row.lead.id, actorId: "user-member", via: "app", kind: "email", direction: "out", body: "Here you go", at: clock, createdAt: clock });

      // Their email came in on a teammate's mailbox, which the person it works as can't send from: a person answers (no other mailbox).
      await refusedNow(await fresh(teammates), /can't go from the mailbox their email came in on/);
      // Logged by hand (no mailbox it came in on), marked handled, or answered by hand since: a person's.
      const logged = await fresh();
      await db.collection("sales_activities").updateOne({ _id: logged.activityId }, { $unset: { "message.accountId": "" } });
      await refusedNow(logged, /didn't come in on a connected mailbox/);
      const handled = await fresh();
      await db.collection("sales_activities").updateOne({ _id: handled.activityId }, { $set: { handledAt: clock, handledBy: "user-member" } });
      await refusedNow(handled, /marked handled/);
      const byHand = await fresh();
      await answeredByHand(byHand);
      await refusedNow(byHand, /Someone answered them after it/);

      // Every check again right before it goes: anything that changed since it was queued leaves it for a person, who is told.
      const changes: [string, (row: Awaited<ReturnType<typeof fresh>>) => Promise<unknown>, RegExp][] = [
        ["waits for a person", (row) => db.collection("opportunities").updateOne({ _id: row.lead.id }, { $set: { needsYou: true } }), /The lead waits for a person's decision/],
        ["closed", (row) => db.collection("opportunities").updateOne({ _id: row.lead.id }, { $set: { stage: "lost" } }), /The lead is closed \(lost\)/],
        ["rewritten", (row) => db.collection("sales_drafts").updateOne({ _id: row.draftId }, { $set: { autoRevisions: 1 } }), /changed after it was written/],
        ["sorted again by a person", (row) => db.collection("sales_activities").updateOne({ _id: row.activityId }, { $set: { replyType: "price_first" } }), /isn't sorted as a yes/],
        ["marked handled", (row) => db.collection("sales_activities").updateOne({ _id: row.activityId }, { $set: { handledAt: clock } }), /marked handled/],
        ["answered by hand", (row) => answeredByHand(row), /Someone answered them after it/],
      ];
      for (const [why, change, pattern] of changes) {
        clock = new Date(clock.getTime() + 2 * MIN);
        const row = await fresh();
        assert.equal((await enqueue(row.draftId, row.lead.id)).queued, true, why);
        await change(row);
        clock = new Date(clock.getTime() + 4 * MIN);
        await q.runOnce();
        const left = await stored(row.draftId);
        assert.deepEqual([left.status, left.sendQueue], ["ready", undefined], why);
        assert.match(String(left.queueHold?.reason), pattern, why);
        assert.match(String(left.queueHold?.reason), /, so it waits for you$/, why);
        assert.equal((await db.collection("notification_outbox").findOne({ resourceType: "draft", resourceId: row.draftId }))!.title, `Not sent: email to ${row.lead.companyName}`, why);
      }

      // A message that comes in after the worker's own check (here, while the lead's mail server is looked up) is caught under the send's
      // claims, right before the mail server is asked: nothing goes, and every claim is given back.
      clock = new Date(clock.getTime() + 2 * MIN);
      const late = await fresh();
      assert.equal((await enqueue(late.draftId, late.lead.id)).queued, true);
      await db.collection("sales_channel_accounts").updateOne({ _id: box }, { $set: { "guard.dns": { checkedAt: clock, spf: "ok", dmarc: "ok" } } });
      const restoreDns = useGuardDnsForTests({
        resolveTxt: async () => { throw Object.assign(new Error("ETIMEOUT"), { code: "ETIMEOUT" }); },
        resolveMx: async () => {
          await db.collection("sales_activities").insertOne({ _id: "yes-while-looking-up", workspaceId: "workspace-a", ventureId: "venture-a", leadId: late.lead.id, actorId: "user-member", via: "system", kind: "email", direction: "in", body: "Actually, what would it cost?", at: new Date(clock.getTime() - MIN), createdAt: clock });
          return [{ exchange: "mx.creator.example" }];
        },
        resolve4: async () => [], resolve6: async () => [],
      });
      try {
        clock = new Date(clock.getTime() + 4 * MIN);
        await q.runOnce();
      } finally { restoreDns(); }
      const caught = await stored(late.draftId);
      assert.deepEqual([caught.status, caught.sendQueue, caught.sendLock, caught.queueHold?.reason], ["ready", undefined, undefined, "They wrote again after it, so it waits for you"]);
      assert.ok(await db.collection("sales_activities").findOne({ _id: "yes-while-looking-up" }), "the lookup ran: the message came in during the send");
      assert.equal(Number((await db.collection("sales_send_counters").findOne({ userId: "user-member", channel: "email" }))?.count ?? 0), 0, "its send was given back");
      assert.equal(email.sends.length, 0, "nothing went out in this test");

      // A mailbox's pause cleared early (its password entered again) makes the sender's waiting emails due at once, but not an answer to a
      // yes: it keeps its few minutes.
      clock = new Date(clock.getTime() + 10 * MIN);
      const waiting = await fresh();
      assert.deepEqual(await enqueue(waiting.draftId, waiting.lead.id), { queued: true, notBefore: new Date(clock.getTime() + 3 * MIN) });
      const coldLead = await newLead(expect);
      const cold = await readyDraft(expect, coldLead.id);
      assert.equal((await enqueueDraft(await ctxFor("member"), config, await stored(cold.id), await leadOf(coldLead.id), { now: clock, gapMs: () => 4 * MIN })).queued, true);
      await db.collection("sales_channel_accounts").updateOne({ _id: box }, { $set: { "guard.pauseKind": "password", "guard.pausedUntil": new Date(clock.getTime() + 3_600_000) } });
      assert.equal(await clearPause(db, (await db.collection("sales_channel_accounts").findOne({ _id: box }))!, "password", clock), true);
      assert.equal((await stored(cold.id)).sendQueue.notBefore.getTime(), clock.getTime(), "the cold email is due now");
      assert.equal((await stored(waiting.draftId)).sendQueue.notBefore.getTime(), clock.getTime() + 3 * MIN, "the answer keeps its delay");
    }, "queue_sample_yes_checks");
  } finally { email.restore(); }
});

test("a yes on Instagram: answered from the account it came in on, within Meta's 24 hours; past them it leaves the queue and the person is told", { skip }, async () => {
  const sends: SendRequest[] = [];
  const instagram = useProviderForTests({ kind: "instagram", test: async () => ({ ok: true, message: "Connected", checks: [] }), send: async (request) => { sends.push(request); return { state: "sent", externalId: `mid.${request.idempotencyKey}`, to: request.to }; } });
  try {
    await withSalesApp(async ({ api, db, database, config }) => {
      const { expect } = caller(api);
      const member = { database, db, actor: (await actorFor(db, { id: "user-member", email: "member@example.invalid", name: "Person member" }))!, via: "app" as const, channel: "api" as const, workspaceId: "workspace-a", settings: new Map() };
      const stored = async (id: string) => (await db.collection("sales_drafts").findOne({ _id: id }))!;
      const leadOf = async (id: string) => (await db.collection("opportunities").findOne({ _id: id }))!;
      await expect(200, "PUT", "/sales/settings?ventureId=venture-a", "lead", { allowedChannels: ["call", "email", "whatsapp", "linkedin", "instagram"] });
      await db.collection("sales_settings").updateOne({ _id: "venture-a" as never, workspaceId: "workspace-a" }, { $set: { autopilot: YES_ON } });
      const insta = (await expect(201, "POST", "/sales/channels", "lead", { kind: "instagram", label: "Alpha Instagram", ventureIds: ["venture-a"], defaultFor: ["venture-a"], settings: { instagramAccountId: "17841400000000" }, secrets: { accessToken: "EAAGfake-queue-token-7x2", appSecret: "queue-app-secret-31zz" } })).data.id as string;
      // Meta's 24 hours are measured on the real clock (dispatch.ts), so the worker runs a few minutes ahead of it.
      let ahead = 3 * MIN;
      const q = createSendQueue({ database, env: config, now: () => new Date(Date.now() + ahead), gapMs: () => 5 * MIN, log: () => undefined });
      const creator = async (handle: string, userId: string) => {
        const lead = await newLead(expect, "member", { contactRoutes: [{ kind: "instagram", value: `@${handle}` }] });
        await db.collection("sales_channel_contacts").insertOne({ _id: `contact-${handle}`, workspaceId: "workspace-a", accountId: insta, kind: "instagram", externalUserId: userId, leadId: lead.id, how: "attached", createdAt: new Date(), updatedAt: new Date() });
        return lead;
      };

      // They wrote 5 minutes ago: answered on Instagram, from that account, to them.
      const lead = await creator("yescreator", "998877665544");
      const yes = await answeredYes(db, lead.id, new Date(Date.now() - 5 * MIN), { channel: "instagram", accountId: insta });
      assert.deepEqual(await enqueueDraft(member, config, await stored(yes.draftId), await leadOf(lead.id), { now: new Date(), delayMs: () => 2 * MIN }), { queued: false, reason: REPLY_NOT_QUEUED }, "a person can't queue it");
      const queued = await enqueueDraft(member, config, await stored(yes.draftId), await leadOf(lead.id), { now: new Date(), auto: true, delayMs: () => 2 * MIN });
      assert.equal(queued.queued, true, JSON.stringify(queued));
      const entry = (await stored(yes.draftId)).sendQueue;
      assert.deepEqual([entry.kind, entry.auto, entry.accountId], ["sample_yes", true, insta]);
      assert.equal(await q.runOnce(), 1);
      assert.equal(sends.length, 1);
      assert.deepEqual([sends[0]!.to, String(sends[0]!.account._id), sends[0]!.body, sends[0]!.subject], ["998877665544", insta, YES_BODY, undefined]);
      const sent = await stored(yes.draftId);
      assert.deepEqual([sent.status, sent.sentVia, sent.sendQueue], ["sent", "instagram_api", undefined]);
      assert.ok(sent.autoSend.sentAt instanceof Date);
      assert.equal((await leadOf(lead.id)).sample.state, "shared");
      assert.match((await db.collection("notification_outbox").findOne({ idempotencyKey: `draft:${yes.draftId}:sample_yes_sent` }))!.body, /on Instagram/);

      // No conversation with them linked to the account: nothing to answer to, so a person does.
      const unlinked = await newLead(expect, "member", { contactRoutes: [{ kind: "instagram", value: "@unlinkedcreator" }] });
      const loose = await answeredYes(db, unlinked.id, new Date(Date.now() - 5 * MIN), { channel: "instagram", accountId: insta });
      const looseResult = await enqueueDraft(member, config, await stored(loose.draftId), await leadOf(unlinked.id), { now: new Date(), auto: true, delayMs: () => 2 * MIN });
      assert.equal(looseResult.queued, false);
      assert.match((looseResult as { reason: string }).reason, /No Instagram conversation with this lead is linked/);

      // They wrote 25 hours ago: Instagram no longer lets the app answer, so it leaves the queue unsent and the person is told.
      ahead = 10 * MIN;
      const late = await creator("latecreator", "998877665545");
      const old = await answeredYes(db, late.id, new Date(Date.now() - 25 * 3_600_000), { channel: "instagram", accountId: insta });
      assert.equal((await enqueueDraft(member, config, await stored(old.draftId), await leadOf(late.id), { now: new Date(), auto: true, delayMs: () => 2 * MIN })).queued, true);
      await q.runOnce();
      assert.equal(sends.length, 1, "nothing more went");
      const left = await stored(old.draftId);
      assert.deepEqual([left.status, left.sendQueue, left.autoSend.sentAt], ["ready", undefined, undefined]);
      assert.match(String(left.queueHold?.reason), /24 hours/);
      const told = (await db.collection("notification_outbox").findOne({ resourceType: "draft", resourceId: old.draftId }))!;
      assert.equal(told.title, `Not sent: Instagram message to ${late.companyName}`);
      assert.match(told.body, /24 hours/);
      assert.equal((await leadOf(late.id)).sample.state, "approved", "its link wasn't sent");
    }, "queue_sample_yes_ig");
  } finally { instagram(); }
});

test("PUT /sales/settings keeps the stored autopilot; GET returns it", { skip }, async () => {
  await withSalesApp(async ({ api, db }) => {
    const { expect } = caller(api);
    const autopilot = { enabled: true, runAsUserId: "user-lead", find: { enabled: false, request: "", places: [], perDay: 10 }, judge: true, write: true, review: true, followUps: true, replies: false, send: "automatic", dailyLeadLimit: 30 };
    await db.collection("sales_settings").updateOne({ _id: "venture-a" as never, workspaceId: "workspace-a" }, { $set: { autopilot } }, { upsert: true });
    const saved = (await expect(200, "PUT", "/sales/settings?ventureId=venture-a", "lead", { workingDays: [1, 2, 3, 4, 5], autopilot: { enabled: false } })).data;
    assert.deepEqual([saved.workingDays, saved.autopilot.enabled, saved.autopilot.send, saved.autopilot.replies], [[1, 2, 3, 4, 5], true, "automatic", false]);
    assert.deepEqual((await db.collection("sales_settings").findOne({ _id: "venture-a" as never }))!.autopilot, autopilot);
    const read = (await expect(200, "GET", "/sales/settings?ventureId=venture-a", "member")).data;
    assert.deepEqual([read.autopilot.enabled, read.autopilot.runAsUserId, read.autopilot.dailyLeadLimit, read.workingDays], [true, "user-lead", 30, [1, 2, 3, 4, 5]]);
  }, "queue_settings");
});
