import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { simpleParser } from "mailparser";
import { DEFAULT_OPT_OUT_LINE, MESSAGE_OPT_OUT_LINE, US_CANADA_OR_NO_COUNTRY, addressMissing, addressNeeded, coldEmailFooter, directMessageFooter, leadMarket, postalAddressLine } from "@venture-studio/contracts";
import { actorFor } from "../src/middleware.js";
import { NO_POSTAL_ADDRESS, footerBlocker } from "../src/sales/channels/dispatch.js";
import { buildMessage, withFooter } from "../src/sales/channels/email/provider.js";
import { createMailSync, optOutReply, type MailClient, type MailConnect } from "../src/sales/channels/email/sync.js";
import { useProviderForTests, type SendRequest } from "../src/sales/channels/provider.js";
import { createSendQueue, enqueueDraft } from "../src/sales/channels/send-queue.js";
import type { SalesCtx } from "../src/sales/ctx.js";
import { createReader, nodeFetch, type Reader } from "../src/sales/finder/fetch.js";
import { checkLead, dueFilter, pageHasAddress, pageText, saveCheck, stampRoutes, unprovenReason } from "../src/sales/reach/address-check.js";
import { videosPage } from "./youtube-fixtures.js";
import { YOUTUBE_PAGE_BYTES, notTheirSite, ownedSite, scanAndSave, scanDueFilter, youtubeAbout, youtubeChannelOf, youtubeVideoDescription, youtubeVideoOf } from "../src/sales/reach/scan.js";
import { contactRoutes, isNotCompanyHost, socialProfile } from "../src/sales/finder/extract.js";
import { parseHtml } from "../src/sales/finder/html.js";
import { TEST_POSTAL_ADDRESS, withSalesApp } from "./mcp-sales-harness.js";

const skip = !process.env.TEST_MONGODB_URI;
const PASSWORD = "reach-app-pass-77xx-hidden";

test("the cold email footer: the opt-out line over the postal address on one line, the line alone without an address, never twice", async () => {
  assert.equal(coldEmailFooter({ postalAddress: "", optOutLine: "Reply no." }), "Reply no.");
  assert.equal(coldEmailFooter({ postalAddress: "  \n " }), DEFAULT_OPT_OUT_LINE);
  assert.equal(coldEmailFooter({ postalAddress: "Edithood Media\n12 Lane,\nRaipur 492001\nIndia" }), `${DEFAULT_OPT_OUT_LINE}\nEdithood Media, 12 Lane, Raipur 492001, India`);
  assert.equal(coldEmailFooter({ postalAddress: "12 Lane, Raipur", optOutLine: "  Say stop and I'll stop.  " }), "Say stop and I'll stop.\n12 Lane, Raipur");
  const footer = coldEmailFooter({ postalAddress: "12 Lane, Raipur" });
  assert.equal(withFooter("Hello.\n\nMem", footer), `Hello.\n\nMem\n\n${footer}`);
  assert.equal(withFooter(`Hello.\n\nMem\n\n${footer}\n`, footer), `Hello.\n\nMem\n\n${footer}`, "a footer a person pasted isn't added twice");
  assert.equal(withFooter("Hello.", undefined), "Hello.");

  // Only a first message or follow-up by email to a lead in the US or Canada (or of unknown country) is held without an address; leads
  // elsewhere, replies and other channels never are.
  const us = { country: "USA" };
  assert.equal(footerBlocker({ postalAddress: "" }, "email", "first_touch", us), NO_POSTAL_ADDRESS);
  assert.equal(footerBlocker({ postalAddress: "" }, "email", "follow_up", { country: "Canada" }), NO_POSTAL_ADDRESS);
  assert.equal(footerBlocker({ postalAddress: "" }, "email", "first_touch", {}), NO_POSTAL_ADDRESS, "a lead whose country isn't written down counts as US or Canada");
  assert.equal(footerBlocker({ postalAddress: "" }, "email", "first_touch", undefined), NO_POSTAL_ADDRESS);
  assert.equal(footerBlocker({ postalAddress: "" }, "email", "first_touch", { country: "India" }), undefined);
  assert.equal(footerBlocker({ postalAddress: "" }, "email", "reply", us), undefined);
  assert.equal(footerBlocker({ postalAddress: "" }, "whatsapp", "first_touch", us), undefined);
  assert.equal(footerBlocker({ postalAddress: "12 Lane, Raipur" }, "email", "first_touch", us), undefined);

  // The built email: signature, then the footer; a List-Unsubscribe header to the sending mailbox. A reply carries neither.
  const settings = { address: "out1@acme.example", senderName: "Mem Ber", signature: "Mem Ber\nAcme Outreach" };
  const coldRaw = (await buildMessage(settings, { to: "asha@lead.example", subject: "Orders", body: "Hello Asha.\n\nMem", idempotencyKey: "draft-c-1", footer, unsubscribe: "out1@acme.example" })).raw;
  const cold = await simpleParser(coldRaw);
  assert.equal(cold.text?.trim(), `Hello Asha.\n\nMem Ber\nAcme Outreach\n\n${footer}`);
  assert.match(coldRaw.toString("utf8"), /^List-Unsubscribe: <mailto:out1@acme\.example\?subject=unsubscribe>\r$/m);
  const tracked = await simpleParser((await buildMessage(settings, { to: "asha@lead.example", subject: "Orders", body: "Hello Asha.", idempotencyKey: "draft-c-2", footer, unsubscribe: "out1@acme.example", trackUrl: "https://os.example/v1/o/t.gif" })).raw);
  assert.match(String(tracked.html), /Not for you\? Reply &quot;no&quot;/, "the HTML part carries the footer too");
  const reply = await simpleParser((await buildMessage(settings, { to: "asha@lead.example", subject: "Re: Orders", body: "Thanks Asha.", idempotencyKey: "draft-r-1" })).raw);
  assert.ok(!reply.text?.includes(footer));
  assert.equal(reply.headers.get("list"), undefined, "mailparser keeps List-* headers under \"list\"");
  assert.deepEqual((cold.headers.get("list") as { unsubscribe?: unknown } | undefined)?.unsubscribe, { mail: "out1@acme.example?subject=unsubscribe" });
});

test("where a lead is, for the law: US and Canada by country (Canada also by a plainly Canadian region or city), the address needed per channel", () => {
  for (const country of ["US", "USA", "U.S.A.", "United States", "united states of america", "America"]) assert.equal(leadMarket({ country }), "us", country);
  for (const country of ["CA", "Canada", " canada "]) assert.equal(leadMarket({ country }), "ca", country);
  for (const country of ["India", "UK", "United Kingdom", "Australia", "Germany"]) assert.equal(leadMarket({ country }), "other", country);
  assert.equal(leadMarket({}), "unknown");
  assert.equal(leadMarket({ country: "  " }), "unknown");
  assert.equal(leadMarket({ region: "Ontario" }), "ca");
  assert.equal(leadMarket({ city: "Toronto" }), "ca");
  assert.equal(leadMarket({ city: "Austin", region: "Texas" }), "unknown");
  assert.equal(leadMarket({ country: "India", city: "Toronto" }), "other", "a country written down wins over the city");
  // Free text from connectors and imports: read for what it names, never "elsewhere" by default.
  for (const country of ["United States (US)", "USA - Texas", "U.S.", "UnitedStates", "United-States", "USA 🇺🇸", "États-Unis", "estados unidos"]) assert.equal(leadMarket({ country }), "us", country);
  for (const country of ["US/Canada", "Canadá", "North America", "CAN"]) assert.equal(leadMarket({ country }), "ca", `${country}: Canada, the stricter answer`);
  for (const country of ["Unknown", "N/A", "n/a", "-", "none", "TBD", "?"]) assert.equal(leadMarket({ country }), "unknown", country);
  for (const country of ["Belarus", "Cyprus", "Austria", "South America", "Latin America", "Russia"]) assert.equal(leadMarket({ country }), "other", country);
  assert.equal(leadMarket({ region: "BC", city: "Kelowna" }), "ca");
  assert.equal(leadMarket({ country: "N/A", city: "Toronto" }), "ca");
  assert.equal(leadMarket({ region: "TX" }), "unknown");
  // The query's pattern agrees with leadMarket: what reads as the US, Canada or no country matches it, other countries don't.
  for (const country of ["USA", "United States (US)", "Canada", "Unknown", "", "UnitedStates"]) assert.ok(US_CANADA_OR_NO_COUNTRY.test(country), country);
  for (const country of ["India", "UK", "Belarus", "South America"]) assert.ok(!US_CANADA_OR_NO_COUNTRY.test(country), country);
  // Email: US, Canada and unknown need the address; an Instagram or LinkedIn message: only Canada (the US law covers email only).
  assert.deepEqual(["us", "ca", "other", "unknown"].map((market) => addressNeeded(market === "us" ? { country: "US" } : market === "ca" ? { country: "Canada" } : market === "other" ? { country: "India" } : {}, "email")), [true, true, false, true]);
  assert.deepEqual([{ country: "US" }, { country: "Canada" }, { country: "India" }, {}].map((lead) => addressNeeded(lead, "message")), [false, true, false, false]);
  assert.equal(addressMissing({ postalAddress: "" }, { country: "US" }, "email"), true);
  assert.equal(addressMissing({ postalAddress: "PO Box 12, Austin TX 78701" }, { country: "US" }, "email"), false);
  assert.equal(addressMissing({ postalAddress: "" }, { country: "US" }, "message"), false);
  assert.equal(addressMissing({ postalAddress: "" }, { country: "Canada" }, "message"), true);
  // The venture says where its leads are: a lead with no country is there (a lead's own country still wins).
  assert.equal(addressMissing({ postalAddress: "", leadsCountry: "India" }, {}, "email"), false);
  assert.equal(addressMissing({ postalAddress: "", leadsCountry: "India" }, { country: "USA" }, "email"), true);
  assert.equal(addressMissing({ postalAddress: "", leadsCountry: "Canada" }, {}, "message"), true);
  assert.equal(footerBlocker({ postalAddress: "", leadsCountry: "India" }, "email", "first_touch", { country: "" }), undefined);
  // The line under a message by hand: Canada only, and only with an address.
  assert.equal(directMessageFooter({ postalAddress: "PO Box 12\nAustin TX 78701" }, { country: "Canada" }), `${MESSAGE_OPT_OUT_LINE}\nPO Box 12, Austin TX 78701`);
  assert.equal(directMessageFooter({ postalAddress: "PO Box 12" }, { country: "US" }), undefined);
  assert.equal(directMessageFooter({ postalAddress: "" }, { country: "Canada" }), undefined);
  assert.equal(postalAddressLine({ postalAddress: " 12 Lane,\n\nRaipur " }), "12 Lane, Raipur");
});

test("a reply that only says no is a \"no\"; an unsubscribe email with at most a short note is an unsubscribe; a real answer is neither", () => {
  for (const text of ["No", "no.", "No thanks", "No, thank you!", "Not interested", "unsubscribe", "STOP", "Please remove me", "Take me off your list", "No\n\nSent from my iPhone", "No thanks\nJohn", "Nope\nThanks, Ravi", "No\n-- "]) {
    assert.equal(optOutReply("Re: Orders", text), "no", text);
  }
  for (const text of ["", "No, but call me next month", "No problem, send it over", "Not now, maybe in January", "No\nWhat does it cost?", "Yes please", "no thanks, we already have an editor. Try again in spring when we hire."]) {
    assert.equal(optOutReply("Re: Orders", text), undefined, text);
  }
  assert.equal(optOutReply("unsubscribe", "This message was automatically generated by Gmail."), "unsubscribe");
  assert.equal(optOutReply("Re: unsubscribe", ""), "unsubscribe");
  assert.equal(optOutReply("RE: Unsubscribe", "Sure, but can we talk on Tuesday about the reel?"), undefined, "a question under it is a real reply");
  assert.equal(optOutReply("How do I unsubscribe from your app?", "Long question"), undefined);
});

type Box = { uidValidity: string; uidNext: number; messages: Map<number, Buffer> };
function standInImap(boxes: Map<string, Box>) {
  const connect: MailConnect = (account) => {
    const id = String(account._id);
    const client: MailClient = {
      async connect() { /* signed in */ },
      async mailboxOpen() { const box = boxes.get(id)!; return { uidValidity: BigInt(box.uidValidity), uidNext: box.uidNext }; },
      async *fetch(range) {
        const [from, to] = range.split(":").map(Number) as [number, number];
        for (const [uid, source] of [...boxes.get(id)!.messages].sort((a, b) => a[0] - b[0])) if (uid >= from && uid <= to) yield { uid, source };
      },
      async logout() { /* done */ },
      close() { /* done */ },
    };
    return client;
  };
  return { connect };
}
const deliver = (box: Box, raw: string) => { box.messages.set(box.uidNext, Buffer.from(raw.replace(/\r?\n/g, "\r\n"))); box.uidNext++; };
const mail = (headers: Record<string, string>, body: string) => `${Object.entries({ Date: new Date(Date.now() - 60_000).toUTCString(), "MIME-Version": "1.0", "Content-Type": "text/plain; charset=utf-8", ...headers }).map(([name, value]) => `${name}: ${value}`).join("\n")}\n\n${body}\n`;

test("first emails need the venture's postal address: refused without it (send and queue), sent with the footer and List-Unsubscribe with it; a save that leaves it out keeps it; a 'no' or an unsubscribe email opts the lead out", { skip }, async () => {
  const sends: SendRequest[] = [];
  const restore = useProviderForTests({ kind: "email", test: async () => ({ ok: true, message: "Connected", checks: [] }), send: async (request) => { sends.push(request); return { state: "sent", externalId: `<${request.idempotencyKey}@acme.example>`, to: request.to }; } });
  try {
    await withSalesApp(async ({ api, db, database, config }) => {
      const call = async (method: string, path: string, handle: string, body?: unknown) => { const response = await api(method, path, handle, body); const text = await response.text(); return { status: response.status, body: JSON.parse(text || "null"), text }; };
      const ok = async (status: number, method: string, path: string, handle: string, body?: unknown) => { const reply = await call(method, path, handle, body); assert.equal(reply.status, status, `${method} ${path}: ${reply.text}`); return reply.body.data; };
      const box = await ok(201, "POST", "/sales/channels", "member", { kind: "email", label: "Outreach", ventureIds: ["venture-a"], defaultFor: ["venture-a"], settings: { address: "member@acme.example", senderName: "Mem Ber", username: "member@acme.example", smtp: { host: "smtp.gmail.com", port: 465, security: "ssl" }, imap: { host: "imap.gmail.com", port: 993, security: "ssl" } }, secrets: { password: PASSWORD } });
      const newLead = async (name: string, email: string) => ok(201, "POST", "/sales/leads", "member", { pipelineId: "pipeline-a", companyName: name, ownerId: "user-member", contactRoutes: [{ kind: "email", value: email }] });
      const readyDraft = async (leadId: string) => {
        const draft = await ok(201, "POST", `/sales/leads/${leadId}/drafts`, "member", { channel: "email", subject: "Orders on the phone", body: "Hello, a short note about dealer orders.\n\nMem", submit: true });
        return ok(200, "POST", `/sales/drafts/${draft.id}/review`, "member2", { result: "pass" });
      };
      const sharma = await newLead("Sharma Pumps", "asha@sharmapumps.example");
      const verma = await newLead("Verma Tiles", "sales@vermatiles.example");

      // The saved settings show the test venture's address; a save that leaves it out (an older page) keeps it.
      assert.equal((await ok(200, "GET", "/sales/settings?ventureId=venture-a", "lead")).postalAddress, TEST_POSTAL_ADDRESS);
      assert.equal((await ok(200, "PUT", "/sales/settings?ventureId=venture-a", "lead", { followUpAfterWorkingDays: 5 })).postalAddress, TEST_POSTAL_ADDRESS);
      // Cleared on purpose: no first email goes, from Review or the queue.
      const cleared = await ok(200, "PUT", "/sales/settings?ventureId=venture-a", "lead", { followUpAfterWorkingDays: 5, postalAddress: "", optOutLine: "Say no and I'll stop." });
      assert.deepEqual([cleared.postalAddress, cleared.optOutLine], ["", "Say no and I'll stop."]);
      const first = await readyDraft(sharma.id);
      const refused = await call("POST", `/sales/drafts/${first.id}/send`, "member", { requestId: "req-reach-0001" });
      assert.equal(refused.status, 409);
      assert.match(refused.text, /postal address in Sales settings first/);
      assert.equal(sends.length, 0);
      const ctx: SalesCtx = { database, db, actor: (await actorFor(db, { id: "user-member", email: "member@example.invalid", name: "Person member" }))!, via: "app", channel: "api", workspaceId: "workspace-a", settings: new Map() };
      const queued = await enqueueDraft(ctx, config, (await db.collection("sales_drafts").findOne({ _id: first.id }))!, (await db.collection("opportunities").findOne({ _id: sharma.id }))!, {});
      assert.deepEqual(queued, { queued: false, reason: NO_POSTAL_ADDRESS });
      // A lead in another country (India): the email goes without an address, with the opt-out line and the unsubscribe header.
      const kumar = await ok(201, "POST", "/sales/leads", "member", { pipelineId: "pipeline-a", companyName: "Kumar Steel", ownerId: "user-member", country: "India", contactRoutes: [{ kind: "email", value: "orders@kumarsteel.example" }] });
      const kumarDraft = await readyDraft(kumar.id);
      await ok(201, "POST", `/sales/drafts/${kumarDraft.id}/send`, "member", { requestId: "req-reach-0011" });
      assert.equal(sends.length, 1);
      assert.equal(sends[0]!.footer, "Say no and I'll stop.");
      assert.equal(sends[0]!.unsubscribe, "member@acme.example");

      // With an address: it goes, with the footer and the unsubscribe address of the mailbox it went from.
      await ok(200, "PUT", "/sales/settings?ventureId=venture-a", "lead", { followUpAfterWorkingDays: 5, postalAddress: "Acme Studio\n12 Test Lane\nRaipur 492001, India", optOutLine: "Say no and I'll stop." });
      await ok(201, "POST", `/sales/drafts/${first.id}/send`, "member", { requestId: "req-reach-0002" });
      assert.equal(sends.length, 2);
      assert.equal(sends[1]!.footer, "Say no and I'll stop.\nAcme Studio, 12 Test Lane, Raipur 492001, India");
      assert.equal(sends[1]!.unsubscribe, "member@acme.example");
      const second = await readyDraft(verma.id);
      await ok(201, "POST", `/sales/drafts/${second.id}/send`, "member", { requestId: "req-reach-0003" });
      assert.equal(sends.length, 3);

      // Replies: Sharma says only "No" (with the phone's line under it); Verma's mail app sends an unsubscribe email marked automatic.
      const boxes = new Map<string, Box>([[box.id, { uidValidity: "9", uidNext: 1, messages: new Map() }]]);
      const sync = createMailSync({ database, env: config, connect: standInImap(boxes).connect, workerId: "test-worker", log: () => undefined });
      await sync.syncOnce(); // the first round starts at UIDNEXT
      const ourId = (draftId: string) => `<draft-${draftId}-1@acme.example>`;
      deliver(boxes.get(box.id)!, mail({ From: "Asha <asha@sharmapumps.example>", To: "member@acme.example", Subject: "Re: Orders on the phone", "Message-ID": "<no-1@sharmapumps.example>", "In-Reply-To": ourId(first.id), References: ourId(first.id) }, "No\n\nSent from my iPhone\n\nOn Mon, Mem Ber <member@acme.example> wrote:\n> Hello, a short note about dealer orders."));
      deliver(boxes.get(box.id)!, mail({ From: "sales@vermatiles.example", To: "member@acme.example", Subject: "unsubscribe", "Message-ID": "<unsub-1@vermatiles.example>", "Auto-Submitted": "auto-generated" }, "This message was automatically generated by Gmail."));
      const round = await sync.syncOnce();
      assert.equal(round[0]!.filed, 2);
      for (const [lead, email] of [[sharma, "asha@sharmapumps.example"], [verma, "sales@vermatiles.example"]] as const) {
        const stored = (await db.collection("opportunities").findOne({ _id: lead.id }))!;
        assert.equal(stored.doNotContact, true, `${String(stored.companyName)} is on the do-not-contact list`);
        assert.equal(stored.stage, "disqualified");
        const reply = (await db.collection("sales_activities").findOne({ leadId: lead.id, direction: "in" }))!;
        assert.equal(reply.replyType, "opt_out");
        assert.ok(await db.collection("sales_suppression").findOne({ workspaceId: "workspace-a", kind: "email", value: email }), `${email} is suppressed`);
      }
    }, "reach_footer");
  } finally {
    restore();
  }
});

// ---- The address check ------------------------------------------------------------------------------------------------------------

test("the address search finds an address however the page writes it, and never a longer one around it", () => {
  const has = (html: string, email = "vince@owlmortgage.ca") => pageHasAddress(pageText(html), email);
  assert.equal(has(`<p>Email: <a href="mailto:Vince@OwlMortgage.ca">Vince@OwlMortgage.ca</a></p>`), true);
  assert.equal(has(`{"description":"Call me or write vince\\u0040owlmortgage.ca anytime"}`), true, "YouTube's JSON escapes the @");
  assert.equal(has(`vince&#64;owlmortgage&#46;ca`), true);
  assert.equal(has(`vince [at] owlmortgage [dot] ca`), true);
  assert.equal(has(`vince(at)owlmortgage.ca`), true);
  // Cloudflare's hidden address: key 0x42, then each byte XORed with it.
  const hidden = "42" + [..."vince@owlmortgage.ca"].map((char) => (char.charCodeAt(0) ^ 0x42).toString(16).padStart(2, "0")).join("");
  assert.equal(has(`<a href="/cdn-cgi/l/email-protection" class="__cf_email__" data-cfemail="${hidden}">[email&#160;protected]</a>`), true);
  assert.equal(has(`<p>vince.g@owlmortgage.ca</p>`), false);
  assert.equal(has(`<p>xvince@owlmortgage.ca</p>`), false);
  assert.equal(has(`<p>vince@owlmortgage.ca.example</p>`), false);
  assert.equal(has(`<p>vince@owlmortgage.ca.</p>`), true, "a full stop after it ends the address");
  assert.equal(has(" ".repeat(200_000) + "(" + " ".repeat(200_000)), false, "long runs of spaces don't slow it down");
  assert.equal(has(`{"shortDescription":"Mortgage tips.\\nvince@owlmortgage.ca\\n\\u0026 more"}`), true, "an escaped line break in a page's JSON ends the line before it");
});

test("each email address says who vouches for it: a person, the page the finder copied it from, or nobody yet (Claude); a re-save keeps it", () => {
  const now = new Date("2026-12-01T10:00:00Z");
  const app = { via: "app", channel: "api" } as const;
  const claude = { via: "claude", channel: "mcp" } as const;
  const engine = { via: "app", channel: "engine" } as const;
  const typed = stampRoutes([{ kind: "email", value: "a@x.example" }, { kind: "phone", value: "98765 43210" }], null, app, now);
  assert.deepEqual(typed, [{ kind: "email", value: "a@x.example", check: { state: "person", at: now } }, { kind: "phone", value: "98765 43210" }]);
  const byClaude = stampRoutes([{ kind: "email", value: "b@x.example", sourceUrl: "https://x.example/contact", check: { state: "person", at: now } }], null, claude, now);
  assert.deepEqual(byClaude, [{ kind: "email", value: "b@x.example", sourceUrl: "https://x.example/contact" }], "a check sent in is dropped; Claude's address waits for the checker");
  assert.deepEqual(stampRoutes([{ kind: "email", value: "c@x.example", sourceUrl: "https://x.example/" }], null, engine, now), [{ kind: "email", value: "c@x.example", sourceUrl: "https://x.example/", check: { state: "seen", at: now, url: "https://x.example/" } }]);
  // Saved again by a person (the lead form sends its routes back): an unchecked address stays unchecked, a checked one keeps its check.
  const before = { contactRoutes: [{ kind: "email", value: "B@X.example" }, { kind: "email", value: "c@x.example", check: { state: "seen", at: now, url: "https://x.example/" } }] };
  assert.deepEqual(stampRoutes([{ kind: "email", value: "b@x.example" }, { kind: "email", value: "c@x.example" }], before, app, now), [{ kind: "email", value: "b@x.example" }, { kind: "email", value: "c@x.example", check: { state: "seen", at: now, url: "https://x.example/" } }]);
  // What the queue says.
  assert.equal(unprovenReason({ contactRoutes: [{ kind: "email", value: "a@x.example", check: { state: "seen", at: now } }] }), undefined);
  assert.equal(unprovenReason({ contactRoutes: [{ kind: "email", value: "a@x.example", check: { state: "person", at: now } }] }), undefined);
  assert.match(unprovenReason({ contactRoutes: [{ kind: "email", value: "a@x.example", check: { state: "not_found", at: now, url: "https://www.x.example/contact" } }] })!, /couldn't find a@x\.example on x\.example/);
  assert.match(unprovenReason({ contactRoutes: [{ kind: "email", value: "a@x.example" }] })!, /hasn't checked a@x\.example/);
  assert.equal(unprovenReason({ contactRoutes: [{ kind: "phone", value: "98765 43210" }] }), undefined, "no address: the queue says that itself");
});

/** A stand-in for the finder's reader: pages by URL, a redirect where asked, a failure for anything else. */
function standInReader(pages: Record<string, string | { redirect: string; html: string }>) {
  const asked: string[] = [];
  const reader: Reader = {
    read: async (url) => {
      asked.push(url);
      const page = pages[url];
      if (page === undefined) return { failed: "http", detail: "404", status: 404 };
      if (typeof page === "string") return { page: { url, finalUrl: url, status: 200, html: page, truncated: false } };
      return { page: { url, finalUrl: page.redirect, status: 200, html: page.html, truncated: false } };
    },
    newRun: () => undefined,
    requests: () => asked.length,
  };
  return { reader, asked };
}

test("the checker reads each new address's page (then the lead's website), records what it found, and the queue mails only proven addresses", { skip }, async () => {
  const sends: SendRequest[] = [];
  const restore = useProviderForTests({ kind: "email", test: async () => ({ ok: true, message: "Connected", checks: [] }), send: async (request) => { sends.push(request); return { state: "sent", externalId: `<${request.idempotencyKey}@acme.example>`, to: request.to }; } });
  try {
    await withSalesApp(async ({ api, db, database, config }) => {
      const call = async (method: string, path: string, handle: string, body?: unknown) => { const response = await api(method, path, handle, body); const text = await response.text(); return { status: response.status, body: JSON.parse(text || "null"), text }; };
      const ok = async (status: number, method: string, path: string, handle: string, body?: unknown) => { const reply = await call(method, path, handle, body); assert.equal(reply.status, status, `${method} ${path}: ${reply.text}`); return reply.body.data; };
      await ok(201, "POST", "/sales/channels", "member", { kind: "email", label: "Outreach", ventureIds: ["venture-a"], defaultFor: ["venture-a"], settings: { address: "member@acme.example", senderName: "Mem Ber", username: "member@acme.example", smtp: { host: "smtp.gmail.com", port: 465, security: "ssl" }, imap: { host: "imap.gmail.com", port: 993, security: "ssl" } }, secrets: { password: PASSWORD } });
      // Leads the way Claude adds them (no check yet), straight in the database like the API stores them.
      const now = new Date();
      const claudeLead = async (id: string, routes: Record<string, unknown>[], website?: string) => {
        await db.collection("opportunities").insertOne({ _id: id, workspaceId: "workspace-a", ventureId: "venture-a", pipelineId: "pipeline-a", companyName: `Lead ${id}`, contactName: "", ownerId: "user-member", stage: "approved_for_contact", contactRoutes: routes, ...(website ? { website } : {}), tags: [], deletedAt: null, createdAt: now, updatedAt: new Date(now.getTime() - 60_000) });
      };
      await claudeLead("lead-owl", [{ kind: "email", value: "vince@owlmortgage.ca", sourceUrl: "https://www.youtube.com/watch?v=KeMDtbxmq9E" }]);
      await claudeLead("lead-guess", [{ kind: "email", value: "ceo@guessco.example", sourceUrl: "https://guessco.example/" }], "https://guessco.example");
      await claudeLead("lead-site", [{ kind: "email", value: "hello@siteco.example" }], "siteco.example");
      await claudeLead("lead-wall", [{ kind: "email", value: "team@walled.example", sourceUrl: "https://walled.example/about" }]);
      const { reader, asked } = standInReader({
        "https://www.youtube.com/watch?v=KeMDtbxmq9E": `<script>var ytInitialData = {"description":"Call 416 or email vince\\u0040owlmortgage.ca"};</script>`,
        "https://guessco.example/": `<p>Write to <a href="mailto:info@guessco.example">info@guessco.example</a></p>`,
        "https://siteco.example/": `<a href="/contact-us">Contact</a>`,
        "https://siteco.example/contact-us": `<p>hello [at] siteco [dot] example</p>`,
        "https://walled.example/about": { redirect: "https://consent.walled-gate.example/", html: "<p>Accept cookies</p>" },
      });
      for (const id of ["lead-owl", "lead-guess", "lead-site", "lead-wall"]) await checkLead(db, reader, (await db.collection("opportunities").findOne({ _id: id }))!, now, new AbortController().signal);
      const checkOf = async (id: string) => ((await db.collection("opportunities").findOne({ _id: id }))!.contactRoutes as { check?: { state: string; url?: string } }[])[0]!.check;
      assert.deepEqual(await checkOf("lead-owl"), { state: "seen", at: now, url: "https://www.youtube.com/watch?v=KeMDtbxmq9E" });
      assert.deepEqual(await checkOf("lead-guess"), { state: "not_found", at: now, tries: 1, url: "https://guessco.example/" }, "the page names another address: a guess");
      assert.deepEqual(await checkOf("lead-site"), { state: "seen", at: now, url: "https://siteco.example/contact-us" }, "no source: the lead's own site, its contact page");
      assert.deepEqual(await checkOf("lead-wall"), { state: "unreadable", at: now, tries: 1, url: "https://walled.example/about" }, "a consent wall elsewhere is not the page");
      assert.ok(asked.includes("https://siteco.example/contact-us"));
      // Checked leads aren't due again; an unreadable one is, three days later.
      const due = async (at: Date) => (await db.collection("opportunities").find(dueFilter(at), { projection: { _id: 1 } }).toArray()).map((row) => String(row._id)).filter((id) => id.startsWith("lead-")).sort();
      assert.deepEqual(await due(now), []);
      assert.deepEqual(await due(new Date(now.getTime() + 3 * 24 * 3_600_000 + 1_000)), ["lead-wall"]);
      assert.deepEqual(await due(new Date(now.getTime() + 14 * 24 * 3_600_000 + 1_000)), ["lead-guess", "lead-wall"], "a not-found address is looked at once more two weeks later");
      // An address we already emailed days ago without a bounce, or that wrote to us, needs no page: it worked. A closed lead is never checked.
      await claudeLead("lead-used", [{ kind: "email", value: "Buyer@UsedCo.example", sourceUrl: "https://usedco.example/" }]);
      await db.collection("sales_activities").insertOne({ _id: "act-used", workspaceId: "workspace-a", ventureId: "venture-a", leadId: "lead-used", kind: "email", direction: "out", body: "Hello", at: new Date(now.getTime() - 3 * 24 * 3_600_000), message: { to: "buyer@usedco.example", delivery: { state: "sent", at: new Date(now.getTime() - 3 * 24 * 3_600_000) } }, createdAt: now });
      await claudeLead("lead-lost", [{ kind: "email", value: "x@lostco.example" }]);
      await db.collection("opportunities").updateOne({ _id: "lead-lost" }, { $set: { stage: "lost" } });
      assert.ok(!(await due(now)).includes("lead-lost"));
      const before = asked.length;
      await checkLead(db, reader, (await db.collection("opportunities").findOne({ _id: "lead-used" }))!, now, new AbortController().signal);
      assert.deepEqual(await checkOf("lead-used"), { state: "worked", at: now });
      assert.equal(asked.length, before, "no page read for it");
      // Its own page can't be read but the website can: "not found" there proves nothing, so it is unreadable.
      await claudeLead("lead-dir", [{ kind: "email", value: "sales@dirco.example", sourceUrl: "https://directory.example/dirco" }], "https://dirco.example");
      const site = standInReader({ "https://dirco.example/": "<p>Call us.</p>" });
      await checkLead(db, site.reader, (await db.collection("opportunities").findOne({ _id: "lead-dir" }))!, now, new AbortController().signal);
      assert.deepEqual(await checkOf("lead-dir"), { state: "unreadable", at: now, tries: 1, url: "https://directory.example/dirco" });

      // The queue: the proven address goes in, the guess is refused with the reason, until a person says it's theirs.
      const ctx: SalesCtx = { database, db, actor: (await actorFor(db, { id: "user-member", email: "member@example.invalid", name: "Person member" }))!, via: "app", channel: "api", workspaceId: "workspace-a", settings: new Map() };
      const readyDraft = async (leadId: string) => {
        const draft = await ok(201, "POST", `/sales/leads/${leadId}/drafts`, "member", { channel: "email", subject: "Orders", body: "Hello, a short note.\n\nMem", submit: true });
        await ok(200, "POST", `/sales/drafts/${draft.id}/review`, "member2", { result: "pass" });
        return (await db.collection("sales_drafts").findOne({ _id: draft.id }))!;
      };
      const lead = async (id: string) => (await db.collection("opportunities").findOne({ _id: id }))!;
      const owlDraft = await readyDraft("lead-owl");
      assert.equal((await enqueueDraft(ctx, config, owlDraft, await lead("lead-owl"), {})).queued, true);
      const guessDraft = await readyDraft("lead-guess");
      const refused = await enqueueDraft(ctx, config, guessDraft, await lead("lead-guess"), {});
      assert.equal(refused.queued, false);
      assert.match((refused as { reason: string }).reason, /couldn't find ceo@guessco\.example on guessco\.example/);
      // Claude can't vouch; a learner can't; the lead's owner can.
      assert.equal((await call("POST", "/sales/leads/lead-guess/routes/confirm", "learner", { value: "ceo@guessco.example" })).status, 403);
      assert.equal((await call("POST", "/sales/leads/lead-guess/routes/confirm", "member", { value: "nobody@guessco.example" })).status, 404);
      const confirmed = await ok(200, "POST", "/sales/leads/lead-guess/routes/confirm", "member", { value: "CEO@guessco.example" });
      assert.equal(confirmed.contactRoutes[0].check.state, "person");
      assert.ok(await db.collection("audit_events").findOne({ action: "sales.lead.address_confirmed", objectId: "lead-guess" }));
      assert.equal((await enqueueDraft(ctx, config, guessDraft, await lead("lead-guess"), {})).queued, true);
      // A later check never overwrites a person's word.
      await saveCheck(db, "lead-guess", "ceo@guessco.example", { state: "not_found", at: new Date() });
      assert.equal((await checkOf("lead-guess"))!.state, "person");
      // A person sending from Review decides for themselves: an unchecked address still goes when they press Send.
      const wallDraft = await readyDraft("lead-wall");
      await ok(201, "POST", `/sales/drafts/${wallDraft._id}/send`, "member", { requestId: "req-reach-0101" });
      assert.equal(sends.at(-1)!.to, "team@walled.example");
      // The lead's view carries the check; a person who adds an address in the app vouches for it.
      const view = await ok(200, "GET", "/sales/leads/lead-owl", "member");
      assert.equal(view.lead.contactRoutes[0].check.state, "seen");
      const edited = await ok(200, "PATCH", "/sales/leads/lead-owl", "member", { contactRoutes: [...view.lead.contactRoutes, { kind: "email", value: "office@owlmortgage.ca" }] });
      assert.deepEqual(edited.contactRoutes.map((route: { check?: { state: string } }) => route.check?.state), ["seen", "person"]);
    }, "reach_check");
  } finally {
    restore();
  }
});

// ---- The ways-to-reach scan ---------------------------------------------------------------------------------------------------------

test("the reader takes a page whose headers are larger than node's 16 KB default (YouTube sends about 18 KB)", async () => {
  const server = createServer((_req, res) => { res.setHeader("x-padding", "p".repeat(20_000)); res.setHeader("content-type", "text/html"); res.end("<p>hello</p>"); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const response = await nodeFetch(`http://127.0.0.1:${port}/`, { headers: {}, signal: AbortSignal.timeout(5_000), address: { address: "127.0.0.1", family: 4 } });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "<p>hello</p>");
  } finally { server.close(); }
});

test("a read can keep more than the usual 1.5 MB of a page (a YouTube page's data sits past it); every other read is still cut there", async () => {
  const big = `<html>${"x".repeat(2_400_000)}"aboutChannelViewModel"</html>`;
  const reader = createReader({
    origin: "https://os.example", hostGapMs: 0,
    lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
    fetchImpl: async (url) => url.endsWith("/robots.txt") ? new Response("", { status: 404 }) : new Response(big, { headers: { "content-type": "text/html" } }),
  });
  const usual = await reader.read("https://www.youtube.com/@someone/about", AbortSignal.timeout(5_000));
  const more = await reader.read("https://www.youtube.com/@someone/about", AbortSignal.timeout(5_000), { maxBytes: YOUTUBE_PAGE_BYTES });
  assert.ok("page" in usual && "page" in more);
  assert.deepEqual([usual.page.truncated, usual.page.html.length, usual.page.html.includes("aboutChannelViewModel")], [true, 1_500_000, false]);
  assert.deepEqual([more.page.truncated, more.page.html.length, more.page.html.includes("aboutChannelViewModel")], [false, big.length, true]);
});

test("profile links: an Instagram or LinkedIn account a page links to, never a post, a share button or a search", () => {
  assert.deepEqual(socialProfile("https://instagram.com/jimmyburgess_"), { kind: "instagram", value: "https://www.instagram.com/jimmyburgess_/" });
  assert.deepEqual(socialProfile("https://www.instagram.com/acme.tiles/?hl=en"), { kind: "instagram", value: "https://www.instagram.com/acme.tiles/" });
  assert.deepEqual(socialProfile("https://www.linkedin.com/company/acme-pumps/about/"), { kind: "linkedin", value: "https://www.linkedin.com/company/acme-pumps/" });
  assert.deepEqual(socialProfile("https://in.linkedin.com/in/jimmy-burgess-6a930312b"), { kind: "linkedin", value: "https://www.linkedin.com/in/jimmy-burgess-6a930312b/" });
  for (const href of ["https://www.instagram.com/p/C1abc/", "https://www.instagram.com/reel/C1abc/", "https://www.instagram.com/explore/tags/tiles/", "https://www.linkedin.com/shareArticle?url=x", "https://www.linkedin.com/feed/", "mailto:a@b.example", "https://instagram.com/"]) {
    assert.equal(socialProfile(href), undefined, href);
  }
  const page = parseHtml(`<footer><a href="https://www.instagram.com/acmetiles/">Instagram</a><a href="https://www.instagram.com/p/xyz/">A post</a><a href="https://www.linkedin.com/company/acme-tiles">LinkedIn</a><a href="mailto:sales@acmetiles.example">Mail us</a></footer>`, "https://acmetiles.example/");
  assert.deepEqual(contactRoutes([page]).map((route) => [route.kind, route.value]), [["instagram", "https://www.instagram.com/acmetiles/"], ["linkedin", "https://www.linkedin.com/company/acme-tiles/"], ["email", "sales@acmetiles.example"]]);
});

const aboutPage = (description: string, links: [string, string][]) => `<html><script>var ytInitialData = {"metadata":{"aboutChannelViewModel":{"description":${JSON.stringify(description)},"links":[${links.map(([title, link]) => `{"channelExternalLinkViewModel":{"title":{"content":${JSON.stringify(title)}},"link":{"content":${JSON.stringify(link)},"commandRuns":[]}}}`).join(",")}]}}};</script></html>`;

test("the YouTube reader: a channel's description and links, a video's description, the channel and video a lead names", () => {
  const about = youtubeAbout(aboutPage("Coach for agents.\nBusiness: hello@coachco.example", [["Instagram", "instagram.com/coach_jo"], ["Site", "coachco.example/start"], ["LinkedIn", "linkedin.com/in/jo-coach"]]));
  assert.equal(about.description, "Coach for agents.\nBusiness: hello@coachco.example");
  assert.deepEqual(about.links, ["https://instagram.com/coach_jo", "https://coachco.example/start", "https://linkedin.com/in/jo-coach"]);
  assert.equal(youtubeVideoDescription(`{"videoDetails":{"shortDescription":"Mortgage tips. Email vince\\u0040owlmortgage.ca or call."}}`), "Mortgage tips. Email vince@owlmortgage.ca or call.");
  assert.equal(youtubeChannelOf({ observedSignal: "Channel: https://www.youtube.com/@wiseoldowlshow. Canada's stress test" }), "https://www.youtube.com/@wiseoldowlshow");
  assert.equal(youtubeChannelOf({ website: "https://www.youtube.com/@JimmyBurgess" }), "https://www.youtube.com/@JimmyBurgess");
  assert.equal(youtubeChannelOf({ website: "acme.example", source: "a list" }), undefined);
  assert.equal(youtubeVideoOf({ source: "https://www.youtube.com/watch?v=KeMDtbxmq9E" }), "https://www.youtube.com/watch?v=KeMDtbxmq9E");
  assert.equal(youtubeVideoOf({ source: "https://youtu.be/KeMDtbxmq9E?t=5" }), "https://www.youtube.com/watch?v=KeMDtbxmq9E");
});

test("the scan reads a creator's About page, video and own site, keeps every way to reach them with its page, and lists YouTube leads still waiting for an email", { skip }, async () => {
  await withSalesApp(async ({ api, db, database }) => {
    const call = async (method: string, path: string, handle: string, body?: unknown) => { const response = await api(method, path, handle, body); const text = await response.text(); return { status: response.status, body: JSON.parse(text || "null"), text }; };
    const ok = async (status: number, method: string, path: string, handle: string, body?: unknown) => { const reply = await call(method, path, handle, body); assert.equal(reply.status, status, `${method} ${path}: ${reply.text}`); return reply.body.data; };
    const now = new Date();
    const lead = async (id: string, fields: Record<string, unknown>) => {
      await db.collection("opportunities").insertOne({ _id: id, workspaceId: "workspace-a", ventureId: "venture-a", pipelineId: "pipeline-a", companyName: `Lead ${id}`, contactName: "", ownerId: "user-member", stage: "approved_for_contact", contactRoutes: [], tags: [], deletedAt: null, createdAt: now, updatedAt: now, ...fields });
    };
    await lead("lead-jo", { website: "https://www.youtube.com/@coach_jo", source: "https://www.youtube.com/watch?v=AAAAAAAAAAA", contactRoutes: [{ kind: "other", value: "Business email on YouTube About (a person opens it)", sourceUrl: "https://www.youtube.com/@coach_jo/about" }] });
    await lead("lead-quiet", { website: "https://www.youtube.com/@quietchannel", source: "https://www.youtube.com/watch?v=BBBBBBBBBBB" });
    await lead("lead-closed", { website: "https://www.youtube.com/@gone", stage: "lost" });
    // The waiting list: open leads with a channel and no email (the closed one isn't there).
    const waiting = async () => (await ok(200, "GET", "/sales/reach/youtube?ventureId=venture-a", "member")).map((row: { leadId: string }) => row.leadId).sort();
    assert.deepEqual(await waiting(), ["lead-jo", "lead-quiet"]);
    assert.equal((await ok(200, "GET", "/sales/reach/youtube", "outsider")).length, 0, "another venture's leads are never listed");

    const { reader, asked } = standInReader({
      "https://www.youtube.com/@coach_jo/about": aboutPage("Coaching agents since 2015.", [["Instagram", "instagram.com/coach_jo"], ["Book a call", "calendly.com/coach_jo"], ["Site", "coachco.example/start"], ["LinkedIn", "linkedin.com/in/jo-coach"]]),
      "https://www.youtube.com/watch?v=AAAAAAAAAAA": `{"shortDescription":"New video every week."}`,
      "https://coachco.example/": `<p>Write to <a href="mailto:hello@coachco.example">hello@coachco.example</a></p><a href="https://www.instagram.com/coach_jo/">IG</a>`,
      "https://www.youtube.com/@quietchannel/about": aboutPage("Just videos.", []),
      "https://www.youtube.com/@quietchannel/videos": `<html><script>var ytInitialData = {"contents":[]};</script></html>`,
      "https://www.youtube.com/@coach_jo/videos": videosPage([["NEWNEWNEW01", "How I price a listing", "3 days ago", "14:05"], ["OLDEROLDER2", "Q&A", "2 weeks ago", "41:10"], ["OLDESTOLDE3", "Market recap", "2 months ago", "9:59"]]),
    });
    for (const id of ["lead-jo", "lead-quiet"]) await scanAndSave(database, reader, (await db.collection("opportunities").findOne({ _id: id }))!, now, new AbortController().signal);
    assert.ok(!asked.some((url) => url.includes("calendly")), "a booking page is a platform, not their site");
    const jo = (await db.collection("opportunities").findOne({ _id: "lead-jo" }))!;
    const routes = (jo.contactRoutes as { kind: string; value: string; sourceUrl?: string; check?: { state: string } }[]).map((route) => [route.kind, route.value, route.sourceUrl, route.check?.state]);
    assert.deepEqual(routes, [
      ["other", "Business email on YouTube About (a person opens it)", "https://www.youtube.com/@coach_jo/about", undefined],
      ["instagram", "https://www.instagram.com/coach_jo/", "https://www.youtube.com/@coach_jo/about", undefined],
      ["linkedin", "https://www.linkedin.com/in/jo-coach/", "https://www.youtube.com/@coach_jo/about", undefined],
      ["email", "hello@coachco.example", "https://coachco.example/", "seen"],
    ]);
    assert.equal(jo.website, "https://www.youtube.com/@coach_jo", "a website already there is never overwritten");
    assert.deepEqual(jo.reachScan, { at: now, read: 4, wanted: 4, added: 3, tries: 1, v: 3, videos: "read" });
    // The Videos tab: 2 of the 3 videos it lists went up in the last 30 days; the newest is kept for the sample.
    assert.deepEqual(jo.uploads, { last30Days: 2, seen: 3, channel: "https://www.youtube.com/@coach_jo", latest: { url: "https://www.youtube.com/watch?v=NEWNEWNEW01", title: "How I price a listing", ago: "3 days ago", length: "14:05" }, at: now });
    const note = (await db.collection("sales_activities").findOne({ leadId: "lead-jo", kind: "note" }))!;
    assert.match(String(note.body), /^Found by the ways-to-reach scan on the lead's own pages\.\nAdded 3 contact routes: instagram https:\/\/www\.instagram\.com\/coach_jo\/, linkedin https:\/\/www\.linkedin\.com\/in\/jo-coach\/, email hello@coachco\.example/);
    const quiet = (await db.collection("opportunities").findOne({ _id: "lead-quiet" }))!;
    assert.deepEqual([quiet.contactRoutes, quiet.reachScan.added, quiet.reachScan.read], [[], 0, 2], "nothing found (its video couldn't be read): still marked scanned");
    assert.deepEqual([quiet.uploads.last30Days, quiet.uploads.seen, quiet.reachScan.videos], [0, 0, "empty"], "a Videos tab that lists no video is zero uploads");
    // Only the lead's own channel is read. A guest on someone else's show: the video belongs to another channel, so neither its description
    // (the host's email) nor any About page is read. A creator named by their signal: their video's owner matches, so both are.
    await lead("lead-guest", { source: "https://www.youtube.com/watch?v=CCCCCCCCCCC", observedSignal: "Channel: https://www.youtube.com/@guest_amy. Talks money." });
    await lead("lead-owl", { source: "https://www.youtube.com/watch?v=DDDDDDDDDDD", observedSignal: "Channel: https://www.youtube.com/@owlshow. Stress test video." });
    await lead("lead-walled", { website: "https://www.youtube.com/@walledchannel" });
    const second = standInReader({
      "https://www.youtube.com/watch?v=CCCCCCCCCCC": `{"ownerProfileUrl":"http://www.youtube.com/@bigpodcast","shortDescription":"Booking: host@bigpodcast.example"}`,
      "https://www.youtube.com/watch?v=DDDDDDDDDDD": `{"ownerProfileUrl":"http://www.youtube.com/@owlshow","shortDescription":"Email vince\\u0040owlshow.example for help."}`,
      "https://www.youtube.com/@owlshow/about": aboutPage("Mortgages, plainly.", [["Instagram", "instagram.com/owlshow"]]),
      "https://www.youtube.com/@owlshow/videos": videosPage([["OWLOWLOWL01", "Rates this week", "1 day ago", "12:00"]]),
    });
    for (const id of ["lead-guest", "lead-owl", "lead-walled"]) await scanAndSave(database, second.reader, (await db.collection("opportunities").findOne({ _id: id }))!, now, new AbortController().signal);
    const routesOf = async (id: string) => ((await db.collection("opportunities").findOne({ _id: id }))!.contactRoutes as { kind: string; value: string }[]).map((route) => `${route.kind} ${route.value}`);
    assert.deepEqual(await routesOf("lead-guest"), [], "the host's email is never taken");
    assert.ok(!second.asked.some((url) => url.includes("guest_amy") || url.includes("bigpodcast/about")));
    assert.deepEqual(await routesOf("lead-owl"), ["email vince@owlshow.example", "instagram https://www.instagram.com/owlshow/"]);
    // Nothing could be read (its About page refused): tried again a day later, three times at most.
    const walled = (await db.collection("opportunities").findOne({ _id: "lead-walled" }))!;
    // Its Videos tab couldn't be read either: tried again a day later too (three times at most).
    assert.deepEqual(walled.reachScan, { at: now, read: 0, wanted: 2, added: 0, tries: 1, v: 3, videos: "failed", videoTries: 1 });
    const scanDue = async (at: Date) => (await db.collection("opportunities").find(scanDueFilter(at), { projection: { _id: 1 } }).toArray()).map((row) => String(row._id)).filter((id) => id.startsWith("lead-"));
    assert.deepEqual(await scanDue(new Date(now.getTime() + 25 * 3_600_000)), ["lead-walled"]);
    // Scanned leads aren't due again; the closed one never was.
    assert.deepEqual((await db.collection("opportunities").find(scanDueFilter(), { projection: { _id: 1 } }).toArray()).map((row) => String(row._id)).filter((id) => id.startsWith("lead-")), []);
    // Jo and the owl show have an email now: off the waiting list (the guest and the walled channel are still on it).
    assert.deepEqual(await waiting(), ["lead-guest", "lead-quiet", "lead-walled"]);
    // Scans from before version 2 never read YouTube: a lead with a YouTube link is scanned once more, from its first try (its old three
    // tries spent); one without a YouTube link isn't, unless its own retry is due.
    const before = new Date(now.getTime() - 3_600_000);
    await lead("lead-old-yt", { source: "https://www.youtube.com/watch?v=EEEEEEEEEEE", observedSignal: "Channel: https://www.youtube.com/@oldchannel.", reachScan: { at: before, read: 0, wanted: 1, added: 0, tries: 3 } });
    await lead("lead-old-site", { website: "https://oldsite.example", reachScan: { at: before, read: 2, wanted: 1, added: 0, tries: 1 } });
    assert.deepEqual(await scanDue(now), ["lead-old-yt"]);
    const third = standInReader({ "https://www.youtube.com/watch?v=EEEEEEEEEEE": `{"ownerProfileUrl":"http://www.youtube.com/@oldchannel","shortDescription":"Follow https://www.instagram.com/oldchannel_ig/ for clips."}`, "https://www.youtube.com/@oldchannel/videos": videosPage([["OLDCHANNEL1", "Clips", "3 weeks ago", "20:00"]]) });
    await scanAndSave(database, third.reader, (await db.collection("opportunities").findOne({ _id: "lead-old-yt" }))!, now, new AbortController().signal);
    const oldYt = (await db.collection("opportunities").findOne({ _id: "lead-old-yt" }))!;
    assert.deepEqual(await routesOf("lead-old-yt"), ["instagram https://www.instagram.com/oldchannel_ig/"]);
    assert.deepEqual([oldYt.reachScan.tries, oldYt.reachScan.v], [1, 3]);
    assert.deepEqual(await scanDue(now), [], "scanned by this version: not due again");
    // A creator's uploads are read again after 14 days while it has no sample (not within a day of its last scan).
    const later = new Date(now.getTime() + 15 * 24 * 3_600_000);
    assert.deepEqual((await scanDue(later)).sort(), ["lead-jo", "lead-old-yt", "lead-owl", "lead-quiet", "lead-walled"], "the creators' uploads are old; the walled channel's retry is due");
    await db.collection("opportunities").updateOne({ _id: "lead-jo" }, { $set: { sample: { link: "https://drive.google.com/file/d/1QVTHBZ_ZiFXv2cW97oFlxDXmkgveruTw/view" } } });
    await db.collection("opportunities").updateOne({ _id: "lead-owl" }, { $set: { "reachScan.videos": "failed", "reachScan.videoTries": 3 } });
    assert.deepEqual((await scanDue(later)).sort(), ["lead-old-yt", "lead-quiet", "lead-walled"], "a lead with a sample needs no fresh look; nor one whose Videos tab failed three times");
  }, "reach_scan");
});

test("a lead outside India keeps no phone read from page text (it would be taken as Indian), only the WhatsApp link that names its country", { skip }, async () => {
  await withSalesApp(async ({ db, database }) => {
    const now = new Date();
    const page = `<p>Call us: 98765 43210</p><a href="https://wa.me/61438247898">WhatsApp</a><a href="https://www.instagram.com/podium.pm/">IG</a>`;
    for (const [id, country] of [["lead-au", "Australia"], ["lead-in", "India"]] as const) {
      await db.collection("opportunities").insertOne({ _id: id, workspaceId: "workspace-a", ventureId: "venture-a", pipelineId: "pipeline-a", companyName: `Lead ${id}`, contactName: "", ownerId: "user-member", stage: "identified", country, website: `https://${id}.example`, contactRoutes: [], tags: [], deletedAt: null, createdAt: now, updatedAt: now });
      const { reader } = standInReader({ [`https://${id}.example/`]: page });
      await scanAndSave(database, reader, (await db.collection("opportunities").findOne({ _id: id }))!, now, new AbortController().signal);
    }
    const kinds = async (id: string) => ((await db.collection("opportunities").findOne({ _id: id }))!.contactRoutes as { kind: string }[]).map((route) => route.kind).sort();
    assert.deepEqual(await kinds("lead-au"), ["instagram", "whatsapp"]);
    assert.deepEqual(await kinds("lead-in"), ["instagram", "phone", "whatsapp"]);
  }, "reach_phone");
});

// A store's home page as Selfany's looks to the reader: the platform's own Instagram, LinkedIn, WhatsApp, support address and contact form.
const storeHome = (brand: string, phone: string) => `<html><head><title>${brand}: sell your courses and digital products</title></head><body><h1>Start selling today</h1><a href="/contact">Contact us</a><footer><a href="https://www.instagram.com/${brand}hq/">Instagram</a><a href="https://www.linkedin.com/company/${brand}/">LinkedIn</a><a href="https://wa.me/${phone}">WhatsApp</a><a href="mailto:support@${brand}.com">support@${brand}.com</a></footer></body></html>`;
const storeContact = (brand: string) => `<html><body><h1>Contact ${brand}</h1><p>Email support@${brand}.com</p><form><input name="name"><input name="email"><textarea name="message"></textarea><button>Send enquiry</button></form></body></html>`;
const hostOf = (url: string) => { try { return new URL(url).hostname.toLowerCase(); } catch { return ""; } };

test("a site counts as a lead's own only when it is: stores, checkout and link pages never are; a site the channel links to must link back or carry its name", () => {
  for (const host of ["selfany.com", "academy.selfany.com", "gumroad.com", "jo.gumroad.com", "stan.store", "jo.mykajabi.com", "jo.teachable.com", "podia.com", "linktr.ee", "beacons.ai", "selar.co", "buy.stripe.com", "instagram.com", "youtube.com", "indiamart.com", ""]) assert.equal(notTheirSite(host), true, host);
  for (const host of ["coachco.example", "personalfinancecircle.com", "acmepumps.in", "acme.myshopify.com", "jo.carrd.co", "stripe.com"]) assert.equal(notTheirSite(host), false, host);
  // The finder's enrich runs, its search and the autopilot skip the same stores: none is a company's own site.
  for (const host of ["selfany.com", "stan.store", "jo.teachable.com", "linktr.ee"]) assert.equal(isNotCompanyHost(host), true, host);
  const owner = { channels: ["https://www.youtube.com/@Ada_Invests"], channelId: "UCadaInvests000000000aa", profiles: new Set(["https://www.instagram.com/ada.invests/"]), names: ["Ada Invests Ltd"] };
  const pageOf = (url: string, body: string) => parseHtml(`<html><body>${body}</body></html>`, url);
  const linking = (body: string) => ownedSite([pageOf("https://plans.example/", body)], "plans.example", owner);
  assert.equal(linking(`<a href="https://youtube.com/@ada_invests/videos">My videos</a>`), true, "links back to the channel (any case, any of its pages)");
  assert.equal(linking(`<a href="https://www.youtube.com/channel/UCadaInvests000000000aa">YouTube</a>`), true, "links back by channel id");
  assert.equal(linking(`<a href="https://www.youtube.com/c/AdaInvests">YouTube</a>`), true, "links back in YouTube's older /c/ form");
  assert.equal(linking(`<a href="https://www.youtube.com/user/adainvests">YouTube</a>`), true, "and its /user/ form");
  assert.equal(linking(`<a href="https://instagram.com/ada.invests">IG</a>`), true, "links to the Instagram the channel lists");
  assert.equal(linking(`<a href="https://www.youtube.com/@ada_invests_fan">A fan</a><a href="https://www.instagram.com/plans_hq/">IG</a>`), false, "another channel and another account prove nothing");
  assert.equal(ownedSite([pageOf("https://plans.example/", `<a href="https://www.youtube.com/@ada_invests">YouTube</a>`)], "plans.example", { ...owner, channels: ["https://www.youtube.com/channel/UCadaInvests000000000aa", "https://www.youtube.com/@ada_invests"] }), true, "a channel known by its id links back by the @handle its About page names");
  assert.equal(ownedSite([parseHtml(storeHome("shopfront", "447700900123"), "https://shopfront.example/")], "shopfront.example", owner), false, "a store's own home page");
  // The site's name: the label before its ending, the handle or the lead's name; a long name may start a longer one.
  for (const host of ["adainvests.com", "academy.adainvests.co.uk", "adainvestsltd.ng", "adainvestsacademy.com"]) assert.equal(ownedSite([], host, owner), true, host);
  for (const host of ["adainvests.learnyst.example", "plans.example", "ada.example"]) assert.equal(ownedSite([], host, owner), false, `${host}: an account on someone else's platform, or another name`);
  assert.equal(ownedSite([], "investopedia.com", { channels: ["https://www.youtube.com/@invest"], profiles: new Set<string>(), names: ["Invest"] }), false, "a short name inside a sponsor's name is no proof");
  assert.equal(ownedSite([], "ada.example", { channels: [], profiles: new Set<string>(), names: ["Ada"] }), false, "a short name is no proof");
});

test("the scan never takes a store's, checkout's or link page's routes as the creator's: Selfany is never read, an unknown store that doesn't link back gives nothing, a website that moved to a link page gives nothing (one that moved to its own new domain still counts)", { skip }, async () => {
  await withSalesApp(async ({ db, database }) => {
    const now = new Date();
    const lead = async (id: string, fields: Record<string, unknown>) => {
      await db.collection("opportunities").insertOne({ _id: id, workspaceId: "workspace-a", ventureId: "venture-a", pipelineId: "pipeline-a", companyName: `Lead ${id}`, contactName: "", ownerId: "user-member", stage: "identified", country: "United Kingdom", contactRoutes: [], tags: [], deletedAt: null, createdAt: now, updatedAt: now, ...fields });
    };
    // The 2026-12-03 case: the channel's About page links the creator's academy and course on Selfany, and his own Instagram.
    await lead("lead-pfc", { companyName: "Personal Finance Circle", contactName: "Femi Olaniyan", website: "https://www.youtube.com/@personalfinancecircle" });
    // A creator found from their own video (no website yet) whose About page links a store on a platform the list doesn't name.
    // It still holds the store's Instagram an older scan saved: that is no proof the store is the creator's.
    await lead("lead-tola", { companyName: "Money With Tola", source: "https://www.youtube.com/watch?v=TOLATOLA001", observedSignal: "Channel: https://www.youtube.com/@moneywithtola. Budgeting.", contactRoutes: [{ kind: "instagram", value: "https://www.instagram.com/shopfronthq/", sourceUrl: "https://shopfront.example/" }] });
    // A creator found the same way whose About page links their own site, which links back to the channel by its id.
    await lead("lead-ada", { companyName: "Ada Invests", source: "https://www.youtube.com/watch?v=ADAADAADA01", observedSignal: "Channel: https://www.youtube.com/@ada_invests. Index funds." });
    // A company whose website now sends visitors to its Linktree, and one whose website is a store page.
    await lead("lead-moved", { companyName: "Moved Co", website: "https://movedco.example" });
    await lead("lead-stan", { companyName: "Stan Creator", website: "https://stan.store/creator" });
    // A company whose old domain now sends visitors to its new one: still its own site.
    await lead("lead-rebrand", { companyName: "Rebrand Co", website: "https://oldname.example" });

    const { reader, asked } = standInReader({
      "https://www.youtube.com/@personalfinancecircle/about": aboutPage("Money lessons every week.", [["PFC Academy", "selfany.com/s/PFCAcademy"], ["Stock market course", "selfany.com/stockmarket"], ["Instagram", "instagram.com/personalfinancecircle"]]),
      "https://www.youtube.com/@personalfinancecircle/videos": videosPage([["PFCPFCPFC01", "Pay yourself first", "2 days ago", "11:20"]]),
      "https://selfany.com/": storeHome("selfany", "447590537567"),
      "https://selfany.com/contact": storeContact("selfany"),
      "https://www.youtube.com/watch?v=TOLATOLA001": `{"ownerProfileUrl":"http://www.youtube.com/@moneywithtola","shortDescription":"My budgeting course is in the description."}`,
      "https://www.youtube.com/@moneywithtola/about": aboutPage("Budgeting, plainly.", [["My course", "shopfront.example/s/tola-budget"], ["Instagram", "instagram.com/moneywithtola"]]),
      "https://www.youtube.com/@moneywithtola/videos": videosPage([["TOLATOLA001", "Budget in 10 minutes", "5 days ago", "10:00"]]),
      "https://shopfront.example/": storeHome("shopfront", "447700900123"),
      "https://shopfront.example/contact": storeContact("shopfront"),
      "https://www.youtube.com/watch?v=ADAADAADA01": `{"ownerProfileUrl":"http://www.youtube.com/@ada_invests","shortDescription":"Index funds explained."}`,
      "https://www.youtube.com/@ada_invests/about": `${aboutPage("Investing for beginners.", [["Website", "adaplans.example/start"]])}<script>{"metadata":{"channelMetadataRenderer":{"title":"Ada Invests","externalId":"UCadaInvests000000000aa"}}}</script>`,
      "https://www.youtube.com/@ada_invests/videos": videosPage([["ADAADAADA01", "Index funds explained", "1 week ago", "15:00"]]),
      "https://adaplans.example/": `<html><body><h1>Ada's plans</h1><p>Write to <a href="mailto:hello@adaplans.example">hello@adaplans.example</a></p><a href="https://www.youtube.com/channel/UCadaInvests000000000aa">YouTube</a></body></html>`,
      "https://movedco.example/": { redirect: "https://linktr.ee/movedco", html: `<html><body><a href="https://www.instagram.com/linktree/">Instagram</a><a href="mailto:support@linktr.ee">Help</a><a href="https://www.linkedin.com/company/linktree/">LinkedIn</a></body></html>` },
      "https://stan.store/": storeHome("stan", "447700900456"),
      "https://oldname.example/": { redirect: "https://newname.example/", html: `<html><body><p>Orders: <a href="mailto:sales@newname.example">sales@newname.example</a></p></body></html>` },
    });
    for (const id of ["lead-pfc", "lead-tola", "lead-ada", "lead-moved", "lead-stan", "lead-rebrand"]) await scanAndSave(database, reader, (await db.collection("opportunities").findOne({ _id: id }))!, now, new AbortController().signal);
    const saved = async (id: string) => (await db.collection("opportunities").findOne({ _id: id }))!;
    const routesOf = async (id: string) => ((await saved(id)).contactRoutes as { kind: string; value: string; sourceUrl?: string }[]).map((route) => `${route.kind} ${route.value} (${route.sourceUrl})`);

    assert.ok(!asked.some((url) => hostOf(url).endsWith("selfany.com") || hostOf(url).endsWith("stan.store")), `a store platform is never read: ${asked.join(", ")}`);
    assert.deepEqual(await routesOf("lead-pfc"), ["instagram https://www.instagram.com/personalfinancecircle/ (https://www.youtube.com/@personalfinancecircle/about)"], "only his own Instagram, from his own About page");
    assert.equal((await saved("lead-pfc")).website, "https://www.youtube.com/@personalfinancecircle");

    assert.ok(asked.includes("https://shopfront.example/"), "an unknown store is read, to see whose it is");
    assert.deepEqual(await routesOf("lead-tola"), ["instagram https://www.instagram.com/shopfronthq/ (https://shopfront.example/)", "instagram https://www.instagram.com/moneywithtola/ (https://www.youtube.com/@moneywithtola/about)"], "the store's footer routes are not the creator's (the old one stays for a person to remove)");
    assert.equal((await saved("lead-tola")).website, undefined, "a store is never filled in as the creator's website");

    assert.deepEqual(await routesOf("lead-ada"), ["email hello@adaplans.example (https://adaplans.example/)"], "her own site links back to her channel: its email is hers");
    assert.equal((await saved("lead-ada")).website, "https://adaplans.example/", "and it becomes her website");

    assert.deepEqual(await routesOf("lead-moved"), [], "a home page that moved to Linktree gives nothing");
    assert.deepEqual([(await saved("lead-moved")).reachScan.read, (await saved("lead-moved")).reachScan.added], [1, 0], "it was read (not tried again), and nothing was added");
    assert.deepEqual(await routesOf("lead-stan"), [], "a website on a store platform is never read");
    assert.deepEqual(await routesOf("lead-rebrand"), ["email sales@newname.example (https://newname.example/)"], "a move to the company's own new domain keeps its routes");
  }, "reach_stores");
});

test("review fixes: a later \"no\" is a person's to read, an unsubscribe from a shared address is still honoured, and a queued email waits (not dropped) while the address is missing", { skip }, async () => {
  const sends: SendRequest[] = [];
  const restore = useProviderForTests({ kind: "email", test: async () => ({ ok: true, message: "Connected", checks: [] }), send: async (request) => { sends.push(request); return { state: "sent", externalId: `<${request.idempotencyKey}@acme.example>`, to: request.to }; } });
  try {
    await withSalesApp(async ({ api, db, database, config }) => {
      const call = async (method: string, path: string, handle: string, body?: unknown) => { const response = await api(method, path, handle, body); const text = await response.text(); return { status: response.status, body: JSON.parse(text || "null"), text }; };
      const ok = async (status: number, method: string, path: string, handle: string, body?: unknown) => { const reply = await call(method, path, handle, body); assert.equal(reply.status, status, `${method} ${path}: ${reply.text}`); return reply.body.data; };
      const box = await ok(201, "POST", "/sales/channels", "member", { kind: "email", label: "Outreach", ventureIds: ["venture-a"], defaultFor: ["venture-a"], settings: { address: "member@acme.example", senderName: "Mem Ber", username: "member@acme.example", smtp: { host: "smtp.gmail.com", port: 465, security: "ssl" }, imap: { host: "imap.gmail.com", port: 993, security: "ssl" } }, secrets: { password: PASSWORD } });
      const newLead = async (name: string, email: string) => ok(201, "POST", "/sales/leads", "member", { pipelineId: "pipeline-a", companyName: name, ownerId: "user-member", contactRoutes: [{ kind: "email", value: email }] });
      const readyDraft = async (leadId: string) => {
        const draft = await ok(201, "POST", `/sales/leads/${leadId}/drafts`, "member", { channel: "email", subject: "Orders on the phone", body: "Hello, a short note.\n\nMem", submit: true });
        return ok(200, "POST", `/sales/drafts/${draft.id}/review`, "member2", { result: "pass" });
      };
      const gupta = await newLead("Gupta Steel", "ravi@guptasteel.example");
      const first = await readyDraft(gupta.id);
      await ok(201, "POST", `/sales/drafts/${first.id}/send`, "member", { requestId: "req-reach-0201" });
      // Two leads share an address (a duplicate import): an unsubscribe from it matches neither alone.
      await newLead("Shared One", "info@sharedco.example");
      await newLead("Shared Two", "info@sharedco.example");

      const boxes = new Map<string, Box>([[box.id, { uidValidity: "5", uidNext: 1, messages: new Map() }]]);
      const sync = createMailSync({ database, env: config, connect: standInImap(boxes).connect, workerId: "test-worker", log: () => undefined });
      await sync.syncOnce();
      const ourId = `<draft-${first.id}-1@acme.example>`;
      deliver(boxes.get(box.id)!, mail({ From: "ravi@guptasteel.example", To: "member@acme.example", Subject: "Re: Orders on the phone", "Message-ID": "<g1@guptasteel.example>", "In-Reply-To": ourId, References: ourId }, "Yes, tell me more. What does it cost?"));
      await sync.syncOnce();
      assert.equal((await db.collection("opportunities").findOne({ _id: gupta.id }))!.stage, "replied");
      // Later in the conversation a bare "No" (to "shall I send the price list?") is a reply a person reads: no opt-out.
      deliver(boxes.get(box.id)!, mail({ From: "ravi@guptasteel.example", To: "member@acme.example", Subject: "Re: Orders on the phone", "Message-ID": "<g2@guptasteel.example>", "In-Reply-To": ourId, References: ourId }, "No"));
      deliver(boxes.get(box.id)!, mail({ From: "info@sharedco.example", To: "member@acme.example", Subject: "unsubscribe", "Message-ID": "<u1@sharedco.example>" }, ""));
      await sync.syncOnce();
      const stored = (await db.collection("opportunities").findOne({ _id: gupta.id }))!;
      assert.equal(stored.doNotContact ?? false, false);
      assert.equal((await db.collection("sales_activities").findOne({ leadId: gupta.id, "message.externalId": "<g2@guptasteel.example>" }))!.replyType, undefined);
      assert.ok(await db.collection("sales_suppression").findOne({ workspaceId: "workspace-a", kind: "email", value: "info@sharedco.example" }), "the shared address is on the do-not-contact list");
      assert.equal(await db.collection("opportunities").countDocuments({ companyName: { $in: ["Shared One", "Shared Two"] }, doNotContact: true }), 2);

      // Queued with the address set; the address is then cleared: the worker keeps it queued, waiting an hour with the reason, no hold.
      const clock = new Date("2026-11-23T05:30:00Z"); // a Monday, 11:00 in India
      const ctx: SalesCtx = { database, db, actor: (await actorFor(db, { id: "user-member", email: "member@example.invalid", name: "Person member" }))!, via: "app", channel: "api", workspaceId: "workspace-a", settings: new Map() };
      const shah = await newLead("Shah Fabrics", "orders@shahfabrics.example");
      const queuedDraft = await readyDraft(shah.id);
      const queued = await enqueueDraft(ctx, config, (await db.collection("sales_drafts").findOne({ _id: queuedDraft.id }))!, (await db.collection("opportunities").findOne({ _id: shah.id }))!, { now: clock, gapMs: () => 0 });
      assert.equal(queued.queued, true);
      await ok(200, "PUT", "/sales/settings?ventureId=venture-a", "lead", { postalAddress: "" });
      const before = sends.length;
      const q = createSendQueue({ database, env: config, now: () => new Date(clock.getTime() + 5 * 60_000), gapMs: () => 0, log: () => undefined });
      await q.runOnce();
      assert.equal(sends.length, before, "nothing sent");
      const waiting = (await db.collection("sales_drafts").findOne({ _id: queuedDraft.id }))!;
      assert.ok(waiting.sendQueue, "still queued");
      assert.equal(waiting.queueHold, undefined);
      assert.equal(waiting.sendQueue.lastError, NO_POSTAL_ADDRESS);
      assert.ok(new Date(waiting.sendQueue.notBefore).getTime() >= clock.getTime() + 60 * 60_000);
    }, "reach_review");
  } finally {
    restore();
  }
});
