import assert from "node:assert/strict";
import test from "node:test";
import { simpleParser } from "mailparser";
import { placeholderIn } from "@venture-studio/contracts";
import { actorFor } from "../src/middleware.js";
import { buildMessage, withSignature } from "../src/sales/channels/email/provider.js";
import { useMailSenderForTests } from "../src/sales/channels/email/mailbox.js";
import { openPixelUrl, readOpenToken } from "../src/sales/channels/opens.js";
import { pickMailbox } from "../src/sales/channels/pool.js";
import { useProviderForTests, type SendOutcome, type SendRequest } from "../src/sales/channels/provider.js";
import { createSendQueue, enqueueDraft } from "../src/sales/channels/send-queue.js";
import { settingsFor, type SalesCtx } from "../src/sales/ctx.js";
import { calendarOf } from "../src/sales/settings.js";
import { withSalesApp } from "./mcp-sales-harness.js";

// The outreach pool (docs/sales-channels.md sections 3b and 3c; sales/channels/pool.ts, opens.ts): cold email rotates across a person's
// mailboxes for a venture, a lead stays on its first email's mailbox, the main domain's mailbox only answers, each mailbox has its own
// ceiling and signature, placeholders never go out, and open tracking is a switch that is off by default. No real mail server is reached.

const skip = !process.env.TEST_MONGODB_URI;
const PASSWORD = "pool-app-pass-5531-hidden";
const MIN = 60_000;
/** Monday 2026-11-23, 10:30 in India: inside a working window. */
const T0 = new Date("2026-11-23T05:00:00Z");

test("a signature goes under the text once, placeholders are found, and the open-tracking address is signed", async () => {
  assert.equal(withSignature("Hi Ravi,\n\nThursday works.\n\nDivyansh", "Divyansh Dwivedi\nEdithood Media"), "Hi Ravi,\n\nThursday works.\n\nDivyansh Dwivedi\nEdithood Media", "a sign-off that repeats the signature's start is dropped");
  assert.equal(withSignature("Hi.\n\nBest,\nDivyansh.", "Divyansh Dwivedi"), "Hi.\n\nBest,\n\nDivyansh Dwivedi");
  assert.equal(withSignature("Hi Ravi,\nThanks.", "Divyansh Dwivedi"), "Hi Ravi,\nThanks.\n\nDivyansh Dwivedi");
  assert.equal(withSignature("Hi.", ""), "Hi.");
  assert.equal(withSignature("Hi.", undefined), "Hi.");

  assert.equal(withSignature("Hi.\n\nDivyansh Dwivedi\nEdithood  Media\n", "Divyansh Dwivedi\nEdithood Media"), "Hi.\n\nDivyansh Dwivedi\nEdithood  Media", "a body that already ends with the signature doesn't get it twice");

  assert.equal(placeholderIn("Hello", "Hi,\n[REEL LINK]\nok"), "[REEL LINK]");
  assert.equal(placeholderIn("Re: hello", "see {{ company }}"), "{{ company }}");
  assert.equal(placeholderIn("Hello", "Best,\n[Your Name]"), "[Your Name]", "a placeholder written in ordinary case");
  assert.equal(placeholderIn("A quick idea for [Company]", "Hi"), "[Company]");
  assert.equal(placeholderIn("Hello", "We grew [CLIENT WIN] for them"), "[CLIENT WIN]");
  // A mail system's tags, references and Markdown links are ordinary text.
  assert.equal(placeholderIn("Re: [EXTERNAL] Dealer orders", "Thanks, see you Monday"), undefined);
  assert.equal(placeholderIn("[ACME-42] Re: price", "Our order is [PO 4567]."), undefined);
  assert.equal(placeholderIn("Re: [Buildory Website] New enquiry", "Read [the guide](https://example.com) and [1]."), undefined);

  const env = { BETTER_AUTH_SECRET: "test-secret-that-is-at-least-32-characters", APP_ORIGIN: "https://os.example/" };
  const url = openPixelUrl(env, "draft-abc", 2);
  assert.match(url, /^https:\/\/os\.example\/v1\/o\/draft-abc\.2\.[A-Za-z0-9_-]{22}\.gif$/);
  const token = url.slice(url.lastIndexOf("/") + 1);
  assert.deepEqual(readOpenToken(env, token), { draftId: "draft-abc", attempt: 2 });
  assert.equal(readOpenToken(env, token.replace("draft-abc", "draft-abd")), undefined, "another draft's id with this signature");
  assert.equal(readOpenToken({ BETTER_AUTH_SECRET: "another-secret-that-is-at-least-32-chars" }, token), undefined);
  assert.equal(readOpenToken(env, "../../etc"), undefined);

  // The message as built: plain text with the signature; with tracking, also HTML with the 1-pixel picture.
  const plain = await simpleParser((await buildMessage({ address: "out1@acme.example", senderName: "Mem Ber", signature: "Mem Ber\nAcme Outreach" }, { to: "asha@lead.example", subject: "Orders", body: "Hello Asha.\n\nMem", idempotencyKey: "draft-x-1" })).raw);
  assert.equal(plain.text?.trim(), "Hello Asha.\n\nMem Ber\nAcme Outreach");
  assert.equal(plain.html, false);
  const tracked = await simpleParser((await buildMessage({ address: "out1@acme.example", senderName: "Mem Ber", signature: "" }, { to: "asha@lead.example", subject: "Orders", body: "Hello <Asha> & co.", idempotencyKey: "draft-x-1", trackUrl: url })).raw);
  assert.equal(tracked.text?.trim(), "Hello <Asha> & co.");
  assert.match(String(tracked.html), /Hello &lt;Asha&gt; &amp; co\./);
  assert.ok(String(tracked.html).includes(`<img src="${url}" width="1" height="1"`));
  // Line breaks are <br> (desktop Outlook ignores CSS white-space) and web addresses are links.
  const linked = await simpleParser((await buildMessage({ address: "out1@acme.example", senderName: "Mem Ber", signature: "" }, { to: "asha@lead.example", subject: "Orders", body: "Hi Asha,\nThe reel: https://example.com/r?a=1&b=2.\nMem", idempotencyKey: "draft-x-1", trackUrl: url })).raw);
  assert.match(String(linked.html), /Hi Asha,<br>\nThe reel: <a href="https:\/\/example\.com\/r\?a=1&amp;b=2">https:\/\/example\.com\/r\?a=1&amp;b=2<\/a>\.<br>\nMem/);
});

const mailbox = (address: string, settings: Record<string, unknown> = {}, defaultFor: string[] = []) => ({
  kind: "email", label: `Mail ${address}`, ventureIds: ["venture-a"], defaultFor,
  settings: { address, senderName: "Mem Ber", username: address, smtp: { host: "smtp.gmail.com", port: 465, security: "ssl" }, imap: { host: "imap.gmail.com", port: 993, security: "ssl" }, ...settings },
  secrets: { password: PASSWORD },
});

test("cold email rotates across the outreach mailboxes, never from the replies-only one; a follow-up keeps its mailbox; an answer goes from the mailbox the lead wrote to; placeholders never go", { skip }, async () => {
  const sends: SendRequest[] = [];
  const restore = useProviderForTests({ kind: "email", test: async () => ({ ok: true, message: "Connected", checks: [] }), send: async (request) => { sends.push(request); return { state: "sent", externalId: `<${request.idempotencyKey}@acme.example>`, to: request.to }; } });
  try {
    await withSalesApp(async ({ api, db }) => {
      const call = async (method: string, path: string, handle: string, body?: unknown) => { const response = await api(method, path, handle, body); const text = await response.text(); return { status: response.status, body: JSON.parse(text || "null"), text }; };
      const ok = async (status: number, method: string, path: string, handle: string, body?: unknown) => { const reply = await call(method, path, handle, body); assert.equal(reply.status, status, `${method} ${path}: ${reply.text}`); return reply.body.data; };
      // The main domain's mailbox (the venture's default, replies only) and two outreach mailboxes with their own ceilings.
      const main = await ok(201, "POST", "/sales/channels", "member", mailbox("me@acme.example", { outreach: false }, ["venture-a"]));
      const out1 = await ok(201, "POST", "/sales/channels", "member", mailbox("out1@acmehq.example", { dailyLimit: 30, signature: "Mem Ber\nAcme" }));
      const out2 = await ok(201, "POST", "/sales/channels", "member", mailbox("out2@acmehq.example"));
      assert.deepEqual([main.settings.outreach, out1.settings.dailyLimit, out1.settings.signature, out2.settings.dailyLimit, out2.settings.outreach], [false, 30, "Mem Ber\nAcme", 25, true]);
      let count = 0;
      const lead = async () => ok(201, "POST", "/sales/leads", "member", { pipelineId: "pipeline-a", companyName: `Pool Lead ${++count}`, ownerId: "user-member", contactRoutes: [{ kind: "email", value: `owner${count}@lead${count}.example` }] });
      const ready = async (leadId: string, extra: Record<string, unknown> = {}) => {
        const draft = await ok(201, "POST", `/sales/leads/${leadId}/drafts`, "member", { channel: "email", subject: "Orders on the phone", body: "Hello, a short note about dealer orders.", submit: true, ...extra });
        return ok(200, "POST", `/sales/drafts/${draft.id}/review`, "member2", { result: "pass" });
      };
      const send = async (draftId: string, requestId: string, body: Record<string, unknown> = {}) => ok(201, "POST", `/sales/drafts/${draftId}/send`, "member", { requestId, ...body });
      const from = () => String(sends.at(-1)!.account._id);

      // Four first messages, nobody choosing: they alternate between the two outreach mailboxes (the most room left first), never the main one.
      const leads = [await lead(), await lead(), await lead(), await lead()];
      const used: string[] = [];
      for (const [index, entry] of leads.entries()) { const draft = await ready(entry.id); await send(draft.id, `req-pool-000${index}`); used.push(from()); }
      assert.deepEqual(used, [out1.id, out2.id, out1.id, out2.id]);
      // Choosing the replies-only mailbox for a first message is refused in plain words.
      const fifth = await lead();
      const named = await call("POST", `/sales/drafts/${(await ready(fifth.id)).id}/send`, "member", { requestId: "req-pool-0010", accountId: main.id });
      assert.equal(named.status, 409);
      assert.match(named.body.error.message, /^Mail me@acme\.example is set to replies only: first messages and follow-ups don't go from it/);

      // A follow-up goes from the mailbox the lead's first email went from, whichever has more room now.
      const followUp = await ready(leads[1]!.id, { purpose: "follow_up", subject: "Following up" });
      await send(followUp.id, "req-pool-0011");
      assert.equal(from(), out2.id);

      // An answer to a lead who wrote to the main mailbox goes from the main mailbox (answers are not cold).
      const wrote = await db.collection("sales_activities").insertOne({ _id: "in-main-1", workspaceId: "workspace-a", ventureId: "venture-a", leadId: leads[2]!.id, actorId: "user-member", via: "system", kind: "email", direction: "in", body: "Interested, send details.", at: new Date(), createdAt: new Date(), message: { accountId: main.id, externalId: "<asha-1@lead3.example>", subject: "Re: Orders on the phone", from: "owner3@lead3.example" } } as never);
      assert.ok(wrote.acknowledged);
      const answer = await ok(201, "POST", `/sales/leads/${leads[2]!.id}/drafts`, "member", { channel: "email", purpose: "reply", inReplyTo: "in-main-1", body: "Here are the details.", submit: true });
      assert.equal(answer.status, "ready", "a person's own answer is ready at once");
      await send(answer.id, "req-pool-0012");
      assert.equal(from(), main.id);

      // A placeholder never goes out: the send, the queue and the review list all say so.
      const sixth = await lead();
      const holey = await ready(sixth.id, { body: "Hi, I cut a short from your video:\n[REEL LINK]\nWant one more?" });
      const refused = await call("POST", `/sales/drafts/${holey.id}/send`, "member", { requestId: "req-pool-0013" });
      assert.equal(refused.status, 409);
      assert.equal(refused.body.error.message, "This message still has [REEL LINK] in it: replace it before it goes");
      assert.equal(sends.length, 6);

      // Each mailbox's day in Channels: cold email on or off, sent today, today's limit (the warm-up) and its ceiling.
      const listed = await ok(200, "GET", "/sales/channels?ventureId=venture-a&kind=email", "member");
      const pool = Object.fromEntries(listed.map((account: { id: string; pool?: unknown }) => [account.id, account.pool]));
      assert.deepEqual(pool[main.id], { cold: false, sentToday: 0, limitToday: 5, ceiling: 25 });
      assert.deepEqual(pool[out1.id], { cold: true, sentToday: 2, limitToday: 5, ceiling: 30 });
      assert.deepEqual(pool[out2.id], { cold: true, sentToday: 3, limitToday: 5, ceiling: 25 });

      // With no outreach mailbox left, a first message says what to do.
      await ok(200, "PATCH", `/sales/channels/${out1.id}`, "member", { settings: { ...out1.settings, outreach: false } });
      await ok(200, "PATCH", `/sales/channels/${out2.id}`, "member", { settings: { ...out2.settings, outreach: false } });
      const none = await call("POST", `/sales/drafts/${(await ready((await lead()).id)).id}/send`, "member", { requestId: "req-pool-0014" });
      assert.equal(none.status, 409);
      assert.match(none.body.error.message, /^None of your mailboxes for this venture sends cold email: turn on Cold email for one in Sales > Channels$/);
      // Editing a mailbox keeps its signature and ceiling when they are sent back.
      const kept = (await db.collection("sales_channel_accounts").findOne({ _id: out1.id }))!;
      assert.deepEqual([kept.settings.signature, kept.settings.dailyLimit, kept.settings.outreach], ["Mem Ber\nAcme", 30, false]);
    }, "pool_dispatch");
  } finally {
    restore();
  }
});

test("the send queue rotates: each mailbox keeps its own spacing, the sender's next email may go sooner from another, a paused mailbox is skipped, and open tracking is off until switched on", { skip }, async () => {
  const sends: SendRequest[] = [];
  const restore = useProviderForTests({ kind: "email", test: async () => ({ ok: true, message: "Connected", checks: [] }), send: async (request) => { sends.push(request); return { state: "sent", externalId: `<${request.idempotencyKey}@acme.example>`, to: request.to }; } });
  try {
    await withSalesApp(async ({ api, db, database, config }) => {
      const call = async (method: string, path: string, handle: string, body?: unknown) => { const response = await api(method, path, handle, body); const text = await response.text(); return { status: response.status, body: JSON.parse(text || "null"), text }; };
      const ok = async (status: number, method: string, path: string, handle: string, body?: unknown) => { const reply = await call(method, path, handle, body); assert.equal(reply.status, status, `${method} ${path}: ${reply.text}`); return reply.body.data; };
      const member: SalesCtx = { database, db, actor: (await actorFor(db, { id: "user-member", email: "member@example.invalid", name: "Person member" }))!, via: "app", channel: "api", workspaceId: "workspace-a", settings: new Map() };
      await ok(201, "POST", "/sales/channels", "member", mailbox("me@acme.example", { outreach: false }, ["venture-a"]));
      const out1 = await ok(201, "POST", "/sales/channels", "member", mailbox("out1@acmehq.example"));
      const out2 = await ok(201, "POST", "/sales/channels", "member", mailbox("out2@acmehq.example"));
      let count = 0;
      const queued: string[] = [];
      for (let index = 0; index < 5; index++) {
        const lead = await ok(201, "POST", "/sales/leads", "member", { pipelineId: "pipeline-a", companyName: `Queue Pool ${++count}`, ownerId: "user-member", contactRoutes: [{ kind: "email", value: `owner${count}@qp${count}.example` }] });
        const draft = await ok(201, "POST", `/sales/leads/${lead.id}/drafts`, "member", { channel: "email", subject: "Orders", body: "Hello, a short note about dealer orders.", submit: true });
        await ok(200, "POST", `/sales/drafts/${draft.id}/review`, "member2", { result: "pass" });
        const result = await enqueueDraft(member, config, (await db.collection("sales_drafts").findOne({ _id: draft.id }))!, (await db.collection("opportunities").findOne({ _id: lead.id }))!, { now: T0, gapMs: () => MIN });
        assert.equal(result.queued, true, JSON.stringify(result));
        queued.push(draft.id);
      }
      let clock = new Date(T0.getTime() + 30 * MIN);
      const q = createSendQueue({ database, env: config, now: () => clock, gapMs: () => 6 * MIN, log: () => undefined });
      const tick = async (minutes: number) => { clock = new Date(clock.getTime() + minutes * MIN); return q.runOnce(); };
      assert.equal(await tick(0), 1);
      assert.equal(await tick(3), 1, "three minutes later: the other mailbox (6 minutes between one mailbox's emails, 3 between the sender's)");
      assert.equal(await tick(3), 1);
      assert.deepEqual(sends.map((request) => String(request.account._id)), [out1.id, out2.id, out1.id]);
      assert.equal(sends.every((request) => request.trackUrl === undefined), true, "open tracking is off by default");
      // out2 is paused (its mail server pushed back): only out1 sends, when its own turn comes.
      await db.collection("sales_channel_accounts").updateOne({ _id: out2.id }, { $set: { "guard.pausedUntil": new Date(clock.getTime() + 24 * 60 * MIN), "guard.pauseKind": "slow_down", "guard.pauseReason": "The mail server asked to slow down" } });
      assert.equal(await tick(3), 0, "out1's turn hasn't come yet and out2 is paused");
      assert.equal(await tick(3), 1);
      assert.equal(String(sends.at(-1)!.account._id), out1.id);

      // Open tracking switched on: a first message carries the signed picture; loading it counts an open after the first seconds.
      const view = await ok(200, "GET", "/sales/settings?ventureId=venture-a", "lead");
      const { ventureId: _v, updatedAt: _u, updatedBy: _b, autopilot: _a, ...current } = view;
      await ok(200, "PUT", "/sales/settings?ventureId=venture-a", "lead", { ...current, trackOpens: true });
      await db.collection("sales_channel_accounts").updateOne({ _id: out2.id }, { $unset: { guard: "" } });
      assert.equal(await tick(6), 1);
      const tracked = sends.at(-1)!;
      assert.match(String(tracked.trackUrl), /\/v1\/o\/[A-Za-z0-9_-]+\.1\.[A-Za-z0-9_-]{22}\.gif$/);
      const path = new URL(String(tracked.trackUrl)).pathname;
      const draftId = path.split("/").at(-1)!.split(".")[0]!;
      const pixel = await api("GET", path.replace(/^\/v1/, ""), "nobody");
      assert.equal(pixel.status, 200);
      assert.equal(pixel.headers.get("content-type"), "image/gif");
      assert.equal((await db.collection("sales_drafts").findOne({ _id: draftId }))!.opens, undefined, "a load in the first seconds is a filter's, not a person's");
      await db.collection("sales_drafts").updateOne({ _id: draftId }, { $set: { sentAt: new Date(Date.now() - 5 * MIN) } });
      await api("GET", path.replace(/^\/v1/, ""), "nobody");
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal((await db.collection("sales_drafts").findOne({ _id: draftId }))!.opens?.count, 1);
      await api("GET", path.replace(/^\/v1/, ""), "nobody");
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal((await db.collection("sales_drafts").findOne({ _id: draftId }))!.opens?.count, 1, "loading it again within a minute is the same look");
      const forged = await api("GET", path.replace(/^\/v1/, "").replace(/\.[A-Za-z0-9_-]{22}\.gif$/, `.${"A".repeat(22)}.gif`), "nobody");
      assert.equal(forged.status, 200, "a made-up address still gets the picture, and counts nothing");
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal((await db.collection("sales_drafts").findOne({ _id: draftId }))!.opens?.count, 1);
      // The draft says so.
      const drafted = await ok(200, "GET", `/sales/drafts?ventureId=venture-a&status=sent&limit=50`, "member");
      assert.equal(drafted.find((draft: { id: string }) => draft.id === draftId)?.opens?.count, 1);
    }, "pool_queue");
  } finally {
    restore();
  }
});

test("a failing mailbox rests while the others send, a pause holds only the emails that keep that mailbox, a named mailbox waits for it, and one whose password can't be read is left out", { skip }, async () => {
  const sends: SendRequest[] = [];
  let failing: { id: string; kind?: "password" } | undefined;
  const answer = (request: SendRequest): SendOutcome => {
    if (failing && String(request.account._id) === failing.id) return failing.kind ? { state: "failed", kind: failing.kind, error: "The mailbox refused the username or password: check them" } : { state: "failed", error: "The mail server could not be reached" };
    return { state: "sent", externalId: `<${request.idempotencyKey}@acme.example>`, to: request.to };
  };
  const restore = useProviderForTests({ kind: "email", test: async () => ({ ok: true, message: "Connected", checks: [] }), send: async (request) => { sends.push(request); return answer(request); } });
  try {
    await withSalesApp(async ({ api, db, database, config }) => {
      const call = async (method: string, path: string, handle: string, body?: unknown) => { const response = await api(method, path, handle, body); const text = await response.text(); return { status: response.status, body: JSON.parse(text || "null"), text }; };
      const ok = async (status: number, method: string, path: string, handle: string, body?: unknown) => { const reply = await call(method, path, handle, body); assert.equal(reply.status, status, `${method} ${path}: ${reply.text}`); return reply.body.data; };
      const member: SalesCtx = { database, db, actor: (await actorFor(db, { id: "user-member", email: "member@example.invalid", name: "Person member" }))!, via: "app", channel: "api", workspaceId: "workspace-a", settings: new Map() };
      const out1 = await ok(201, "POST", "/sales/channels", "member", mailbox("out1@acmehq.example"));
      const out2 = await ok(201, "POST", "/sales/channels", "member", mailbox("out2@acmehq.example"));
      let count = 0;
      const lead = async () => ok(201, "POST", "/sales/leads", "member", { pipelineId: "pipeline-a", companyName: `Rest Pool ${++count}`, ownerId: "user-member", contactRoutes: [{ kind: "email", value: `owner${count}@rp${count}.example` }] });
      const ready = async (leadId: string, extra: Record<string, unknown> = {}) => {
        const draft = await ok(201, "POST", `/sales/leads/${leadId}/drafts`, "member", { channel: "email", subject: "Orders", body: "Hello, a short note about dealer orders.", submit: true, ...extra });
        return ok(200, "POST", `/sales/drafts/${draft.id}/review`, "member2", { result: "pass" });
      };
      const stored = async (draftId: string) => (await db.collection("sales_drafts").findOne({ _id: draftId }))!;
      const queue = async (draftId: string, leadId: string, now: Date) => enqueueDraft(member, config, await stored(draftId), (await db.collection("opportunities").findOne({ _id: leadId }))!, { now, gapMs: () => 6 * MIN });

      // Two mailboxes share the sender's gap: 6 minutes between one mailbox's emails is 3 minutes between the sender's.
      const a = await lead();
      const b = await lead();
      const draftA = await ready(a.id);
      const draftB = await ready(b.id);
      assert.deepEqual(await queue(draftA.id, a.id, T0), { queued: true, notBefore: T0 });
      assert.deepEqual(await queue(draftB.id, b.id, T0), { queued: true, notBefore: new Date(T0.getTime() + 3 * MIN) });

      // out1 can't reach its mail server: it rests for half an hour, the email tries again a minute later, and both go from out2.
      failing = { id: out1.id };
      let clock = T0;
      const q = createSendQueue({ database, env: config, now: () => clock, gapMs: () => 6 * MIN, log: () => undefined });
      const tick = async (minutes: number) => { clock = new Date(clock.getTime() + minutes * MIN); return q.runOnce(); };
      assert.equal(await tick(0), 0);
      assert.equal(String(sends.at(-1)!.account._id), out1.id, "the first pick is out1 (the same room, first by name)");
      assert.equal((await stored(draftA.id)).sendQueue.attempts, 1);
      assert.equal(new Date((await db.collection("sales_channel_accounts").findOne({ _id: out1.id }))!.guard.nextAt).getTime(), T0.getTime() + 30 * MIN);
      assert.equal(await tick(3), 1);
      assert.equal(await tick(3), 0, "out2's own turn hasn't come (6 minutes) and out1 rests");
      assert.equal(await tick(3), 1);
      assert.deepEqual(sends.map((request) => String(request.account._id)), [out1.id, out2.id, out2.id]);
      assert.deepEqual([(await stored(draftA.id)).status, (await stored(draftB.id)).status], ["sent", "sent"]);

      // A refused password on the mailbox a lead's follow-up keeps: only that follow-up waits; the sender's next email goes from out2.
      failing = undefined;
      const c = await lead();
      await ok(201, "POST", `/sales/drafts/${(await ready(c.id)).id}/send`, "member", { requestId: "req-rest-0001", accountId: out1.id });
      assert.equal(String(sends.at(-1)!.account._id), out1.id);
      const followC = await ready(c.id, { purpose: "follow_up", subject: "Following up" });
      const d = await lead();
      const firstD = await ready(d.id);
      clock = new Date(T0.getTime() + 60 * MIN);
      assert.equal((await queue(followC.id, c.id, clock)).queued, true);
      assert.equal((await queue(firstD.id, d.id, clock)).queued, true);
      failing = { id: out1.id, kind: "password" };
      assert.equal(await tick(0), 0);
      assert.equal(String(sends.at(-1)!.account._id), out1.id, "the follow-up keeps the lead's mailbox");
      assert.equal(await tick(3), 1, "the sender's next email goes on from out2");
      assert.equal(String(sends.at(-1)!.account._id), out2.id);
      const waiting = await stored(followC.id);
      assert.equal(waiting.status, "ready");
      assert.ok(new Date(waiting.sendQueue.notBefore).getTime() > clock.getTime() + 60 * MIN, "the follow-up waits for out1's pause to end");

      // A mailbox a person named: the queue waits for it (paused) rather than send from another; their own Send now doesn't wait.
      const cal = calendarOf(await settingsFor(member, "venture-a"));
      const e = await lead();
      const named = await pickMailbox(member, { ventureId: "venture-a", leadId: e.id, purpose: "first_touch", accountId: out1.id, now: clock, cal, queue: true });
      assert.ok("wait" in named && named.why === "paused" && named.sticky && named.pool === 2, JSON.stringify(named));
      const sendNow = await pickMailbox(member, { ventureId: "venture-a", leadId: e.id, purpose: "first_touch", accountId: out1.id, now: clock, cal });
      assert.ok(!("wait" in sendNow) && String(sendNow.account._id) === out1.id);
      // A mailbox whose saved password can't be read is left out of the rotation (out1, unpaused, has more room than out2).
      await db.collection("sales_channel_accounts").updateOne({ _id: out1.id }, { $unset: { guard: "" } });
      const free = await pickMailbox(member, { ventureId: "venture-a", leadId: e.id, purpose: "first_touch", now: clock, cal, env: config });
      assert.ok(!("wait" in free) && String(free.account._id) === out1.id, JSON.stringify(free));
      await db.collection("sales_channel_accounts").updateOne({ _id: out1.id }, { $set: { "secrets.password": "broken" } });
      const left = await pickMailbox(member, { ventureId: "venture-a", leadId: e.id, purpose: "first_touch", now: clock, cal, env: config });
      assert.ok(!("wait" in left) && String(left.account._id) === out2.id, "out1's password can't be read: out2 sends");
    }, "pool_rest");
  } finally {
    restore();
  }
});

test("Mail adds the mailbox's signature, refuses a placeholder, and the main domain's mailbox doesn't write first to a lead", { skip }, async () => {
  const sent: { to: string[]; raw: Buffer }[] = [];
  const restoreSender = useMailSenderForTests(async (_settings, _password, _signal, message) => { sent.push(message); return {}; });
  try {
    await withSalesApp(async ({ api }) => {
      const call = async (method: string, path: string, handle: string, body?: unknown) => { const response = await api(method, path, handle, body); const text = await response.text(); return { status: response.status, body: JSON.parse(text || "null"), text }; };
      const ok = async (status: number, method: string, path: string, handle: string, body?: unknown) => { const reply = await call(method, path, handle, body); assert.equal(reply.status, status, `${method} ${path}: ${reply.text}`); return reply.body.data; };
      const main = await ok(201, "POST", "/sales/channels", "member", mailbox("me@acme.example", { outreach: false, signature: "Mem Ber\nAcme Ltd" }, ["venture-a"]));
      const out = await ok(201, "POST", "/sales/channels", "member", mailbox("out@acmehq.example", { signature: "Mem Ber" }));
      await ok(201, "POST", "/sales/leads", "member", { pipelineId: "pipeline-a", companyName: "Mail Lead", ownerId: "user-member", contactRoutes: [{ kind: "email", value: "boss@maillead.example" }] });
      const accounts = await ok(200, "GET", "/sales/mail/accounts", "member");
      assert.deepEqual(accounts.map((account: { signature: string }) => account.signature).sort(), ["Mem Ber", "Mem Ber\nAcme Ltd"]);

      await ok(201, "POST", `/sales/mail/${main.id}/send`, "member", { to: ["friend@example.com"], subject: "Lunch", body: "Lunch on Friday?\n\nMem", requestId: "req-sig-0001" });
      assert.equal((await simpleParser(sent[0]!.raw)).text?.trim(), "Lunch on Friday?\n\nMem Ber\nAcme Ltd");
      const lead = await call("POST", `/sales/mail/${main.id}/send`, "member", { to: ["boss@maillead.example"], subject: "Orders", body: "Hello", requestId: "req-sig-0002" });
      assert.equal(lead.status, 409);
      assert.match(lead.body.error.message, /is set to replies only, and boss@maillead\.example is a lead: write from one of your outreach mailboxes/);
      const holey = await call("POST", `/sales/mail/${out.id}/send`, "member", { to: ["friend@example.com"], subject: "Reel", body: "Here it is: [REEL LINK]", requestId: "req-sig-0003" });
      assert.equal(holey.status, 409);
      assert.equal(holey.body.error.message, "The message still has [REEL LINK] in it: replace it before sending");
      await ok(201, "POST", `/sales/mail/${out.id}/send`, "member", { to: ["boss@maillead.example"], subject: "Orders", body: "Hello", requestId: "req-sig-0004" });
      assert.equal(sent.length, 2);
    }, "pool_mail");
  } finally {
    restoreSender();
  }
});
