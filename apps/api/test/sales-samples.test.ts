import assert from "node:assert/strict";
import test from "node:test";
import { driveFileId, sampleLinkIn, salesSettingsSchema } from "@venture-studio/contracts";
import { MESSAGE_WAITS_FOR_SAMPLE, sendBlocker } from "../src/sales/drafts.js";
import { carriesSampleLink, linkProblem, strictLinkProblem } from "../src/sales/message-rules.js";
import { draftProblems } from "../src/sales/autopilot/review.js";
import { YOUTUBE_SITE, channelVideos, channelWebsitePattern, daysAgo, uploadsFrom, youtubeChannelOf } from "../src/sales/reach/youtube-links.js";
import { videosPage } from "./youtube-fixtures.js";
import { useSampleCheckForTests } from "../src/sales/samples.js";
import { withSalesApp } from "./mcp-sales-harness.js";

const skip = !process.env.TEST_MONGODB_URI;
const FILE = "1QVTHBZ_ZiFXv2cW97oFlxDXmkgveruTw";
const VIEW = `https://drive.google.com/file/d/${FILE}/view`;
const SHARE = `https://drive.google.com/open?id=${FILE}`;
const PRIVATE = "https://drive.google.com/file/d/1PRIVATEFILExxxxxxxxxxxxxxxxx/view";
const SECOND = "https://drive.google.com/file/d/1SECONDCUTxxxxxxxxxxxxxxxxxxx/view";

test("sample links: a Drive file link in either share form, never a look-alike; the link rule lets a reply carry only that file", () => {
  assert.equal(driveFileId(SHARE), FILE);
  assert.equal(driveFileId(`${VIEW}?usp=sharing`), FILE);
  for (const bad of ["https://evil.example/?u=https://drive.google.com/file/d/1QVTHBZ_ZiFXv2cW97oFlxDXmkgveruTw/view", "https://drive.google.com.evil.example/file/d/1QVTHBZ_ZiFXv2cW97oFlxDXmkgveruTw/view", "https://drive.google.com/drive/folders/1abcdefghijk"]) assert.equal(driveFileId(bad), undefined, bad);
  assert.ok(sampleLinkIn(`Here it is: ${SHARE}`, VIEW), "any share form of the same file counts");
  assert.ok(!sampleLinkIn("Here it is: https://drive.google.com/file/d/1OTHERxxxxxxxxxx/view", VIEW));
  const reply = `Here it is:\n${VIEW}\n\nDivyansh`;
  assert.equal(linkProblem(reply, "email", [VIEW]), undefined);
  assert.equal(strictLinkProblem(reply, true, [VIEW]), undefined);
  assert.match(String(linkProblem(reply, "email")), /contains a link/, "without the allowance it is a link like any other");
  assert.match(String(linkProblem(`${reply} https://evil.example/${FILE}`, "email", [VIEW])), /evil\.example/, "the file id on another host is not the sample");
  assert.match(String(linkProblem(`Here: ${SECOND}`, "email", [VIEW])), /contains a link/, "another Drive file is not the sample");
  // Google addresses that carry the file id but aren't the file's own share link: a redirect, a form, a folder, a longer id, extra parameters.
  for (const sneaky of [`https://docs.google.com/url?q=https://evil.example/&x=${FILE}`, `docs.google.com/forms/d/e/ATTACKER/viewform?x=${FILE}`, `drive.google.com/drive/folders/OTHER${FILE}`, `https://drive.google.com/file/d/${FILE}XYZ/view`, `${VIEW}?export=download&id=other`, `${SHARE}&q=https://evil.example`]) {
    assert.ok(linkProblem(`Here: ${sneaky}`, "email", [VIEW]) ?? strictLinkProblem(`Here: ${sneaky}`, true, [VIEW]), sneaky);
    assert.ok(!sampleLinkIn(`Here: ${sneaky}`, VIEW), `not shared by ${sneaky}`);
  }
  assert.equal(linkProblem(`Here: drive.google.com/file/d/${FILE}/view.`, "email", [VIEW]) ?? strictLinkProblem(`Here: drive.google.com/file/d/${FILE}/view.`, true, [VIEW]), undefined, "a full stop after it ends the sentence");
});

test("an Instagram first message may carry the approved sample's link (owner, 5 Dec 2026); an email first message, a follow-up or an unapproved sample never", () => {
  assert.deepEqual([carriesSampleLink("reply", "email"), carriesSampleLink("first_touch", "instagram"), carriesSampleLink("first_touch", "email"), carriesSampleLink("follow_up", "instagram"), carriesSampleLink("first_touch", "linkedin")], [true, true, false, false, false]);
  const lead = { _id: "l", stage: "approved_for_contact", sample: { link: VIEW, state: "approved" } };
  const dm = { _id: "d", status: "in_review", channel: "instagram", purpose: "first_touch", body: `Hi Jo, I cut a short from your terms video. Practice only, not posted.\n${VIEW}\nWant one from your next video?` };
  assert.deepEqual(draftProblems(dm, lead), []);
  assert.deepEqual(draftProblems(dm, { ...lead, sample: { link: VIEW, state: "shared" } }), [], "shared already: still its own link");
  assert.match(draftProblems({ ...dm, body: dm.body.replace(VIEW, SECOND) }, lead).join(" "), /link/, "another Drive file");
  assert.match(draftProblems({ ...dm, body: `${dm.body}\nhttps://example.com/more` }, lead).join(" "), /link/, "any other link besides it");
  assert.match(draftProblems(dm, { ...lead, sample: { link: VIEW, state: "to_approve" } }).join(" "), /link/, "not approved yet");
  assert.match(draftProblems({ ...dm, channel: "email", subject: "Your reel" }, lead).join(" "), /link/, "an email first message");
  assert.match(draftProblems({ ...dm, purpose: "follow_up" }, lead).join(" "), /link/, "a follow-up");
});

test("the send block: with the venture's setting on, a first message waits for an approved sample; follow-ups and replies don't", () => {
  const settings = { ...salesSettingsSchema.parse({}), samplesRequired: true };
  const draft = { _id: "d", status: "ready", channel: "email", purpose: "first_touch", subject: "Your reel", body: "Hi" };
  const lead = { _id: "l", stage: "approved_for_contact" };
  assert.equal(sendBlocker(draft, lead, null, settings), MESSAGE_WAITS_FOR_SAMPLE);
  assert.equal(sendBlocker(draft, { ...lead, sample: { state: "to_approve" } }, null, settings), MESSAGE_WAITS_FOR_SAMPLE);
  assert.equal(sendBlocker(draft, { ...lead, sample: { state: "approved" } }, null, settings), undefined);
  assert.equal(sendBlocker(draft, { ...lead, sample: { state: "shared" } }, null, settings), undefined);
  assert.equal(sendBlocker({ ...draft, purpose: "follow_up" }, lead, null, settings), undefined);
  assert.equal(sendBlocker(draft, lead, null, { ...settings, samplesRequired: false }), undefined, "the setting is off by default");
});

test("creators are told apart by channel: a website that is the same channel matches; a longer handle, a mention in other text or a shorter handle doesn't", () => {
  const channel = youtubeChannelOf({ website: "https://www.youtube.com/@JimmyBurgess" })!;
  const pattern = channelWebsitePattern(channel);
  for (const same of ["https://www.youtube.com/@jimmyburgess", "https://m.youtube.com/@JimmyBurgess/videos", "youtube.com/@JimmyBurgess/", "https://www.youtube.com/@jimmyburgess?si=x"]) assert.ok(pattern.test(same), same);
  for (const other of ["https://www.youtube.com/@JimmyBurgessTeam", "https://www.youtube.com/@Jimmy", "Collab with youtube.com/@jimmyburgess this week"]) assert.ok(!pattern.test(other), other);
  // A handle in another script is kept whole, typed or %-encoded.
  const cafe = youtubeChannelOf({ website: "https://www.youtube.com/@caf%C3%A9channel" })!;
  assert.ok(channelWebsitePattern(cafe).test("https://www.youtube.com/@caféchannel"));
  assert.ok(!channelWebsitePattern(cafe).test("https://www.youtube.com/@caf"));
});

test("samples on leads: Claude attaches, the app checks the link signed out, only a person approves; a sent message with the link shares it; creators on YouTube are not duplicates of each other", { skip }, async () => {
  useSampleCheckForTests(async (link) => (link.includes("1PRIVATEFILE") ? "sign_in" : "opens"));
  try {
    await withSalesApp(async ({ api, db, tokenFor, ok, refused }) => {
      const call = async (method: string, path: string, handle: string, body?: unknown) => { const response = await api(method, path, handle, body); const text = await response.text(); return { status: response.status, body: JSON.parse(text || "null"), text }; };
      const now = new Date();
      const lead = async (id: string, fields: Record<string, unknown> = {}) => {
        await db.collection("opportunities").insertOne({ _id: id, workspaceId: "workspace-a", ventureId: "venture-a", pipelineId: "pipeline-a", companyName: `Creator ${id}`, contactName: "", ownerId: "user-member", stage: "approved_for_contact", contactRoutes: [{ kind: "email", value: `hello@${id}.example`, sourceUrl: `https://${id}.example/` }], tags: [], deletedAt: null, createdAt: now, updatedAt: now, ...fields });
      };
      await lead("lead-jo");
      const token = await tokenFor("member");
      const sessionId = String((await ok(token, "start_sales", {})).sessionId);

      // Claude attaches the reel: kept in one form, checked signed out, waiting for a person.
      await refused(token, "attach_sample", { leadId: "lead-jo", sessionId, link: "https://www.dropbox.com/s/abc/reel.mp4" }, /Google Drive file link/);
      const attached = await ok(token, "attach_sample", { leadId: "lead-jo", sessionId, link: SHARE, video: "https://www.youtube.com/watch?v=AAAAAAAAAAA", note: "cut from the terms moment" });
      assert.match(attached.say, /opens for anyone/);
      let jo = (await db.collection("opportunities").findOne({ _id: "lead-jo" }))!;
      assert.deepEqual([jo.sample.link, jo.sample.state, jo.sample.check.state, jo.sample.version, jo.sample.attachedVia], [VIEW, "to_approve", "opens", 1, "claude"]);
      const shown = await ok(token, "get_lead", { leadId: "lead-jo" });
      assert.match(shown.sample.state, /waiting for a person/);

      // Approving is a person's: refused through the connector's key, accepted in the app.
      const viaKey = await fetch(`${(await api("GET", "/sales/samples", "member")).url.replace(/\/v1\/sales\/samples$/, "")}/v1/sales/leads/lead-jo/sample/approve`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } });
      assert.ok([401, 403].includes(viaKey.status), `a key can't approve (${viaKey.status})`);
      assert.equal((await call("POST", "/sales/leads/lead-jo/sample/approve", "outsider")).status, 404, "another venture's person can't see it");
      const approved = await call("POST", "/sales/leads/lead-jo/sample/approve", "member");
      assert.equal(approved.status, 200, approved.text);
      jo = (await db.collection("opportunities").findOne({ _id: "lead-jo" }))!;
      assert.deepEqual([jo.sample.state, jo.sample.approvedBy], ["approved", "user-member"]);

      // The same link again keeps the approval; a new cut needs a new one, and its version goes up.
      await ok(token, "attach_sample", { leadId: "lead-jo", sessionId, link: VIEW });
      assert.equal((await db.collection("opportunities").findOne({ _id: "lead-jo" }))!.sample.state, "approved");
      await ok(token, "attach_sample", { leadId: "lead-jo", sessionId, link: SECOND });
      jo = (await db.collection("opportunities").findOne({ _id: "lead-jo" }))!;
      assert.deepEqual([jo.sample.state, jo.sample.version], ["to_approve", 2]);
      // A link shared with named people only: kept, but it can't be approved until it opens for anyone.
      await lead("lead-private");
      const privateOne = await ok(token, "attach_sample", { leadId: "lead-private", sessionId, link: PRIVATE });
      assert.match(privateOne.say, /sign-in/);
      const blocked = await call("POST", "/sales/leads/lead-private/sample/approve", "member");
      assert.equal(blocked.status, 409);
      assert.match(blocked.text, /Anyone with the link/);

      // The Samples list: waiting for approval first; another venture's person sees nothing of venture A.
      const rows = (await call("GET", "/sales/samples?ventureId=venture-a", "member")).body.data as { leadId: string; sample: { state: string } }[];
      assert.deepEqual(rows.map((row) => row.sample.state), ["to_approve", "to_approve"]);
      assert.equal((await call("GET", "/sales/samples?ventureId=venture-a", "outsider")).status, 404);
      assert.equal((await ok(token, "list_samples", { ventureId: "venture-a" })).samples.length, 2);
      // A person removes one; Claude can't remove one a person approved.
      assert.equal((await call("POST", "/sales/leads/lead-jo/sample/approve", "member")).status, 200);
      assert.equal((await call("DELETE", "/sales/leads/lead-private/sample", "member")).status, 200);
      assert.equal((await db.collection("opportunities").findOne({ _id: "lead-private" }))!.sample, undefined);

      // A reply that carries the approved link: Claude may write it; sent, it marks the sample shared.
      const theirs = await call("POST", "/sales/leads/lead-jo/activities", "member", { kind: "email", direction: "in", body: "Yes, send it over." });
      assert.equal(theirs.status, 201, theirs.text);
      const inReplyTo = String(theirs.body.data.activity.id);
      await refused(token, "save_draft", { leadId: "lead-jo", sessionId, channel: "email", purpose: "reply", inReplyTo, subject: "Re: your reel", body: `Here it is:\n${VIEW}\n\nDivyansh` }, /contains a link/);
      await ok(token, "save_draft", { leadId: "lead-jo", sessionId, channel: "email", purpose: "reply", inReplyTo, subject: "Re: your reel", body: `Here it is:\n${SECOND}\n\nDivyansh` });
      const reply = (await db.collection("sales_drafts").findOne({ leadId: "lead-jo", purpose: "reply" }))!;
      await db.collection("sales_drafts").updateOne({ _id: reply._id }, { $set: { status: "ready", review: { result: "pass", via: "claude", sessionId: "other", by: "user-member", at: now, issues: [], notes: "" } } });
      const marked = await call("POST", `/sales/drafts/${String(reply._id)}/sent`, "member", {});
      assert.equal(marked.status, 201, marked.text);
      jo = (await db.collection("opportunities").findOne({ _id: "lead-jo" }))!;
      assert.equal(jo.sample.state, "shared");
      assert.ok(jo.sample.sharedAt instanceof Date);

      // Creators whose website is their YouTube channel are separate leads; the same channel again is the same creator.
      const added = await ok(token, "add_leads", { ventureId: "venture-a", sessionId, leads: [
        { companyName: "Maya Teaches Mortgages", website: "https://www.youtube.com/@mayamortgages", source: "https://www.youtube.com/watch?v=BBBBBBBBBBB" },
        { companyName: "Leo Real Estate", website: "https://www.youtube.com/@leorealestate", source: "https://www.youtube.com/watch?v=CCCCCCCCCCC" },
      ] });
      assert.match(String(added.say), /Added 2 leads/);
      assert.equal(await db.collection("opportunities").countDocuments({ companyName: { $in: ["Maya Teaches Mortgages", "Leo Real Estate"] } }), 2, "two creators on youtube.com are two leads");
      await ok(token, "add_leads", { ventureId: "venture-a", sessionId, leads: [{ companyName: "Maya Mortgage Channel", website: "https://www.youtube.com/@MayaMortgages", source: "https://www.youtube.com/watch?v=DDDDDDDDDDD" }] });
      assert.equal(await db.collection("opportunities").countDocuments({ companyName: "Maya Mortgage Channel" }), 0, "the same channel under another name is not added again");
      // A creator added from a video link (no channel) is told apart by name: two such leads are two leads.
      const videos = await ok(token, "add_leads", { ventureId: "venture-a", sessionId, leads: [
        { companyName: "Ana Coaches", website: "https://www.youtube.com/watch?v=EEEEEEEEEEE", source: "https://www.youtube.com/watch?v=EEEEEEEEEEE" },
        { companyName: "Ben Coaches", website: "https://www.youtube.com/watch?v=FFFFFFFFFFF", source: "https://www.youtube.com/watch?v=FFFFFFFFFFF" },
      ] });
      assert.match(String(videos.say), /Added 2 leads/);

      // Google gave no clear answer: the person who watched it may still approve it. A link that stops opening loses its approval when
      // attached again. A sample changed while the link was being checked is not overwritten.
      await lead("lead-flaky");
      useSampleCheckForTests(async (link) => (link.includes("1FLAKY") ? "unreadable" : link.includes("1GONE") ? "missing" : "opens"));
      await ok(token, "attach_sample", { leadId: "lead-flaky", sessionId, link: "https://drive.google.com/file/d/1FLAKYxxxxxxxxxxxxxxxxxxxxx/view" });
      assert.equal((await call("POST", "/sales/leads/lead-flaky/sample/approve", "member")).status, 200);
      assert.equal((await db.collection("opportunities").findOne({ _id: "lead-flaky" }))!.sample.state, "approved");
      await lead("lead-gone");
      await ok(token, "attach_sample", { leadId: "lead-gone", sessionId, link: "https://drive.google.com/file/d/1GONExxxxxxxxxxxxxxxxxxxxxx/view" });
      await db.collection("opportunities").updateOne({ _id: "lead-gone" }, { $set: { "sample.state": "approved", "sample.approvedBy": "user-member", "sample.approvedAt": now } });
      await ok(token, "attach_sample", { leadId: "lead-gone", sessionId, link: "https://drive.google.com/file/d/1GONExxxxxxxxxxxxxxxxxxxxxx/view" });
      assert.equal((await db.collection("opportunities").findOne({ _id: "lead-gone" }))!.sample.state, "to_approve", "a link that no longer opens needs a new OK");
      await lead("lead-race");
      useSampleCheckForTests(async () => { await db.collection("opportunities").updateOne({ _id: "lead-race" }, { $set: { sample: { link: VIEW, state: "approved", version: 1, video: "", note: "", check: { state: "opens", at: now }, attachedAt: now, attachedBy: "user-member", attachedVia: "app", approvedBy: "user-member", approvedAt: now } } }); return "opens"; });
      await refused(token, "attach_sample", { leadId: "lead-race", sessionId, link: SECOND }, /changed while the link was being checked/);
      assert.equal((await db.collection("opportunities").findOne({ _id: "lead-race" }))!.sample.link, VIEW, "the person's sample stands");
      // A malformed stored sample is left out of the list instead of breaking it.
      await lead("lead-broken", { sample: { link: VIEW, state: "to_approve" } });
      const listed = (await call("GET", "/sales/samples?ventureId=venture-a", "member")).body.data as { leadId: string }[];
      assert.ok(!listed.some((row) => row.leadId === "lead-broken"));
      assert.ok(listed.some((row) => row.leadId === "lead-flaky"));
      // revise_draft keeps the rule: a reply may gain its lead's approved link, and nothing else.
      const flakyLink = "https://drive.google.com/file/d/1FLAKYxxxxxxxxxxxxxxxxxxxxx/view";
      const yes = await call("POST", "/sales/leads/lead-flaky/activities", "member", { kind: "email", direction: "in", body: "Sure, send it." });
      await ok(token, "save_draft", { leadId: "lead-flaky", sessionId, channel: "email", purpose: "reply", inReplyTo: String(yes.body.data.activity.id), subject: "Re: your reel", body: "Here it is. Would a short call help after?" });
      const draftId = String((await db.collection("sales_drafts").findOne({ leadId: "lead-flaky", purpose: "reply" }))!._id);
      await refused(token, "revise_draft", { draftId, sessionId, body: `Here it is:\n${SECOND}\n\nWould a short call help after?` }, /contains a link/);
      await ok(token, "revise_draft", { draftId, sessionId, body: `Here it is:\n${flakyLink}\n\nWould a short call help after?` });
      assert.ok(String((await db.collection("sales_drafts").findOne({ _id: draftId }))!.body).includes(flakyLink));
    }, "samples");
  } finally {
    useSampleCheckForTests();
  }
});

test("a creator's uploads: the Videos tab's videos with their age and length, how many went up in the last 30 days, and the newest", () => {
  assert.deepEqual(["4 days ago", "Streamed 3 weeks ago", "4 weeks ago", "1 month ago", "2 years ago", "5 hours ago", "Premieres tomorrow", ""].map(daysAgo), [4, 21, 28, 30, 730, 0, undefined, undefined]);
  const html = videosPage([["NEWNEWNEW01", "Pricing \"right\" in 2026", "4 days ago", "1:02:03"], ["MIDMIDMID02", "Q&A", "Streamed 3 weeks ago", "41:10"], ["OLDOLDOLD03", "Recap", "1 month ago", "9:59"]])
    // Another kind of item (a playlist) on the page is not a video.
    .replace('"contents":[', '"contents":[{"lockupViewModel":{"contentId":"PLAYLISTxx1","contentType":"LOCKUP_CONTENT_TYPE_PLAYLIST"}},');
  const videos = channelVideos(html);
  assert.deepEqual(videos.map((video) => [video.id, video.title, video.ago, video.length, video.days]), [
    ["NEWNEWNEW01", "Pricing \"right\" in 2026", "4 days ago", "1:02:03", 4], ["MIDMIDMID02", "Q&A", "Streamed 3 weeks ago", "41:10", 21], ["OLDOLDOLD03", "Recap", "1 month ago", "9:59", 30],
  ]);
  const at = new Date();
  assert.deepEqual(uploadsFrom(videos, "https://www.youtube.com/@x", at), { last30Days: 2, seen: 3, channel: "https://www.youtube.com/@x", latest: { url: "https://www.youtube.com/watch?v=NEWNEWNEW01", title: "Pricing \"right\" in 2026", ago: "4 days ago", length: "1:02:03" }, at });
  assert.deepEqual(channelVideos("<html>no videos here</html>"), []);
  // An upcoming premiere has no age (it isn't the newest video out); a title that says "3 days ago" is not the age.
  const tricky = channelVideos(videosPage([["PREMIERE001", "Live soon", "Premieres 12/9/26", "0:00"], ["MOVEDHERE02", "I moved here 3 days ago", "2 months ago", "15:00"]]));
  assert.deepEqual(tricky.map((video) => [video.ago, video.days]), [["", undefined], ["2 months ago", 60]]);
  assert.equal(uploadsFrom(tricky, "https://www.youtube.com/@x", at).latest?.url, "https://www.youtube.com/watch?v=MOVEDHERE02");
  assert.equal(uploadsFrom(tricky, "https://www.youtube.com/@x", at).last30Days, 0);
  for (const site of ["https://www.youtube.com/@jo", "youtube.com/@jo", "https://m.youtube.com/channel/UCabc", "youtu.be/AAAAAAAAAAA"]) assert.ok(YOUTUBE_SITE.test(site), site);
  for (const site of ["https://jo.example", "https://notyoutube.com/@jo", "https://youtube.com.evil.example/"]) assert.ok(!YOUTUBE_SITE.test(site), site);
});

test("making samples: the board lists approved, reachable, steadily uploading creators within the week's number; the engine chat starts, reports, drops or attaches; only a person puts a dropped lead back", { skip }, async () => {
  useSampleCheckForTests(async () => "opens");
  try {
    await withSalesApp(async ({ api, db, tokenFor, ok, refused }) => {
      const call = async (method: string, path: string, handle: string, body?: unknown) => { const response = await api(method, path, handle, body); const text = await response.text(); return { status: response.status, body: JSON.parse(text || "null"), text }; };
      const now = new Date();
      const uploads = (count: number, id: string) => ({ last30Days: count, seen: 10, channel: `https://www.youtube.com/@${id}`, latest: { url: `https://www.youtube.com/watch?v=${id.padEnd(11, "x").slice(0, 11)}`, title: `Newest from ${id}`, ago: "2 days ago", length: "18:20" }, at: now });
      const email = (id: string) => [{ kind: "email", value: `hello@${id}.example`, sourceUrl: `https://${id}.example/` }];
      const lead = async (id: string, fields: Record<string, unknown> = {}) => {
        await db.collection("opportunities").insertOne({ _id: id, workspaceId: "workspace-a", ventureId: "venture-a", pipelineId: "pipeline-a", companyName: `Creator ${id}`, contactName: "", ownerId: "user-member", stage: "approved_for_contact", contactRoutes: email(id), tags: [], deletedAt: null, createdAt: now, updatedAt: now, verdict: { verdictId: `v-${id}`, decision: "recommend", confidence: "high", summary: `Fits: ${id}`, at: now }, ...fields });
      };
      await db.collection("sales_settings").updateOne({ _id: "venture-a" as never }, { $set: { samplesRequired: true, samplesPerWeek: 2, allowedChannels: ["email", "instagram"] } });
      await lead("w-four", { uploads: uploads(4, "four") });
      await lead("w-two", { contactRoutes: [{ kind: "instagram", value: "https://www.instagram.com/two/", sourceUrl: "https://www.youtube.com/@two/about" }], uploads: uploads(2, "two") });
      await lead("w-three", { uploads: uploads(3, "three") });
      await lead("n-unread");
      await lead("n-stale", { uploads: { ...uploads(5, "stale"), at: new Date(now.getTime() - 40 * 24 * 3_600_000) } });
      await lead("n-slow", { uploads: uploads(1, "slow") });
      await lead("n-noroute", { contactRoutes: [{ kind: "whatsapp", value: "+15550100", sourceUrl: "https://noroute.example/" }], uploads: uploads(5, "noroute") });
      await lead("x-dnc", { doNotContact: true, uploads: uploads(5, "dnc") });
      await lead("x-new", { stage: "identified", uploads: uploads(5, "new") });
      await lead("x-has", { uploads: uploads(5, "has"), sample: { link: VIEW, state: "to_approve", version: 1, video: "", note: "", check: { state: "opens", at: now }, attachedAt: now, attachedBy: "user-member", attachedVia: "app" } });

      // The board: best first (most uploads), the week's number (2) may start, then why the others don't qualify yet.
      const board = async () => (await call("GET", "/sales/samples/board?ventureId=venture-a", "member")).body.data[0];
      let shown = await board();
      assert.deepEqual([shown.ventureName, shown.required, shown.perWeek, shown.startedThisWeek, shown.room], ["Alpha", true, 2, 0, 2]);
      assert.deepEqual(shown.wanted.map((row: { leadId: string }) => row.leadId), ["w-four", "w-three", "w-two"]);
      assert.deepEqual(shown.wanted[2].reach, ["instagram"]);
      assert.deepEqual(shown.notYet, { notChecked: 2, notSteady: 1, noRoute: 1 }, "uploads read more than 30 days ago count as not read yet");
      const everyBoard = (await call("GET", "/sales/samples/board", "member")).body.data as { ventureId: string }[];
      assert.deepEqual(everyBoard.map((row) => row.ventureId), ["venture-a"], "only ventures that wait for samples, unless one is asked for");
      assert.equal((await call("GET", "/sales/samples/board?ventureId=venture-a", "outsider")).status, 404);

      const token = await tokenFor("member");
      const sessionId = String((await ok(token, "start_sales", {})).sessionId);
      const wanted = await ok(token, "wanted_samples", { ventureId: "venture-a" });
      assert.match(wanted.say, /Alpha: 0 of 2 samples started this week, 3 leads want one/);
      assert.equal(wanted.boards[0].wanted[2].thisWeek, "after this week's number");
      assert.match(wanted.boards[0].wanted[0].uploads, /^4 videos in the last 30 days/);

      // Start: the newest video by default, at the footage check; a second start while it's fresh is refused.
      const started = await ok(token, "start_sample", { leadId: "w-four", sessionId });
      assert.match(started.say, /Started the sample for Creator w-four/);
      let four = (await db.collection("opportunities").findOne({ _id: "w-four" }))!;
      assert.deepEqual([four.sampleJob.state, four.sampleJob.step, four.sampleJob.video, four.sampleJob.startedVia], ["making", "footage_check", "https://www.youtube.com/watch?v=fourxxxxxxx", "claude"]);
      await refused(token, "start_sample", { leadId: "w-four", sessionId }, /already being made/);
      await ok(token, "sample_progress", { leadId: "w-four", sessionId, step: "footage_ok_wait", note: "Clip 4:10-5:02, the pricing answer" });
      shown = await board();
      assert.deepEqual([shown.making.map((row: { leadId: string }) => row.leadId), shown.making[0].job.step, shown.startedThisWeek], [["w-four"], "footage_ok_wait", 1]);
      assert.ok(!shown.wanted.some((row: { leadId: string }) => row.leadId === "w-four"));

      // Dropped at the footage check: off the list, and it doesn't use up the week's number. Claude can't start it again.
      await ok(token, "drop_sample", { leadId: "w-four", sessionId, reason: "The footage is 720p" });
      shown = await board();
      assert.deepEqual([shown.dropped.map((row: { leadId: string }) => row.leadId), shown.dropped[0].job.reason, shown.startedThisWeek], [["w-four"], "The footage is 720p", 0]);
      await refused(token, "start_sample", { leadId: "w-four", sessionId }, /was dropped/);
      assert.equal((await call("POST", "/sales/leads/n-unread/sample/progress", "member", { note: "x" })).status, 409, "no sample is being made for it");

      // The week's number: two started (one building), a third is refused.
      await ok(token, "start_sample", { leadId: "w-three", sessionId });
      await ok(token, "sample_progress", { leadId: "w-three", sessionId, step: "building" });
      await ok(token, "start_sample", { leadId: "w-two", sessionId });
      await refused(token, "start_sample", { leadId: "n-slow", sessionId }, /This week's 2 samples are started/);
      // A building sample dropped later still counts: it cost a reel. Moving its step back first doesn't change that.
      await ok(token, "sample_progress", { leadId: "w-three", sessionId, step: "footage_check" });
      await ok(token, "drop_sample", { leadId: "w-three", sessionId, reason: "The owner said No at the storyboard" });
      assert.equal((await board()).startedThisWeek, 2);
      // Claude can't attach a reel over a dropped lead either (that would put it back): a person does that first.
      await refused(token, "attach_sample", { leadId: "w-three", sessionId, link: SHARE }, /dropped from the samples list/);
      await refused(token, "sample_progress", { leadId: "w-four", sessionId, note: "" }, /Say the step, a note or the video/);

      // A sample with no news for 8 hours may be taken over by another chat.
      await db.collection("opportunities").updateOne({ _id: "w-two" }, { $set: { "sampleJob.updatedAt": new Date(now.getTime() - 9 * 3_600_000) } });
      await ok(token, "start_sample", { leadId: "w-two", sessionId, video: "https://www.youtube.com/watch?v=TAKENOVER01" });
      assert.equal((await db.collection("opportunities").findOne({ _id: "w-two" }))!.sampleJob.video, "https://www.youtube.com/watch?v=TAKENOVER01");

      // Attaching the finished sample closes the job; a lead with a sample can't be dropped or started.
      await ok(token, "attach_sample", { leadId: "w-two", sessionId, link: SHARE, video: "https://www.youtube.com/watch?v=TAKENOVER01" });
      const two = (await db.collection("opportunities").findOne({ _id: "w-two" }))!;
      assert.deepEqual([two.sampleJob.state, two.sample.state], ["done", "to_approve"]);
      assert.ok(!(await board()).making.length);
      await refused(token, "drop_sample", { leadId: "w-two", sessionId, reason: "changed my mind" }, /has a sample/);
      await refused(token, "start_sample", { leadId: "x-has", sessionId }, /already has a sample/);
      const leadView = await ok(token, "get_lead", { leadId: "w-three" });
      assert.match(leadView.sampleBeingMade.state, /dropped/);
      assert.match(leadView.uploads, /^3 videos in the last 30 days/);

      // Only a person puts a dropped lead back: the connector can't reach the route.
      assert.ok(!(await call("POST", "/sales/leads/w-four/sample/restore", "member")).text.includes("error"));
      four = (await db.collection("opportunities").findOne({ _id: "w-four" }))!;
      assert.equal(four.sampleJob.state, "restored");
      assert.ok((await board()).wanted.some((row: { leadId: string }) => row.leadId === "w-four"), "back on the list");
      // Putting back a lead whose reel was being built keeps its cost in the week.
      assert.equal((await call("POST", "/sales/leads/w-three/sample/restore", "member")).status, 200);
      assert.equal((await board()).startedThisWeek, 2);
      assert.match((await ok(token, "get_lead", { leadId: "w-three" })).sampleBeingMade.state, /put back on the samples list/);
      const audits = await db.collection("audit_events").distinct("action", { action: /^sales\.lead\.sample_/ });
      for (const action of ["sales.lead.sample_started", "sales.lead.sample_progress", "sales.lead.sample_dropped", "sales.lead.sample_restored"]) assert.ok(audits.includes(action), action);
    }, "samples_board");
  } finally {
    useSampleCheckForTests();
  }
});
