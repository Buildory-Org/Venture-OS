# Practice samples on leads

Some ventures open with a sample of the work, not a pitch. Edithood cuts a short practice reel from a creator's own public video and
offers to edit a real one. This page is how a sample lives on a lead in Venture OS: who attaches it, who approves it, when a message may
mention it or carry its link.

Code: `apps/api/src/sales/samples.ts` (attach, approve, remove, the link check, the Samples list, the Samples board and making a sample),
`sales/reach/youtube-links.ts` and `reach/scan.ts` (a creator's uploads), `sales/drafts.ts` (`sendBlocker`),
`sales/message-rules.ts` (the one link a reply or an Instagram first message may carry), `sales/leads.ts` (`applyActivity` marks a sample shared),
`sales/autopilot/runner.ts`, `replies.ts` and `sample-yes.ts` (the answer to a yes that goes by itself). Tests:
`apps/api/test/sales-samples.test.ts`, the sample cases in `sales-autopilot.test.ts` and `sales-send-queue.test.ts`.

## 1. The sample on a lead

One sample per lead, kept on the lead as `sample`:

| Field | What it is |
|---|---|
| `link` | The reel as a Google Drive file link, always kept as `https://drive.google.com/file/d/<id>/view` |
| `video` | The creator's video it was cut from |
| `version` | 1, then 2 if it was remade (the offer allows two versions at most) |
| `note` | One line for the person approving it: the moment it was cut from, the style |
| `state` | `to_approve`, `approved` or `shared` |
| `check` | What the link check saw, and when: `opens`, `sign_in`, `missing` or `unreadable` |
| `attachedAt/By/Via`, `approvedAt/By`, `sharedAt` | Who did what, when |

## 2. Who does what

1. **Attach (Claude or a person).** The connector tool `attach_sample` (or `POST /v1/sales/leads/:id/sample`) takes the Drive link
   (either share form), the video and a note. Anything that isn't a Drive file link is refused. Attaching the same link again keeps its
   approval while it still opens; a different link (or one that no longer opens) goes back to `to_approve`, and a new link's version goes
   up. The write only lands over the sample that was there before the check: if a person approved or removed it meanwhile, it is 409.
2. **The link check.** The app opens the link the way the creator will: signed out, no cookies, redirects followed by hand, Google's hosts
   only, 10 seconds. A 200 is `opens`. A hop to Google's sign-in page is `sign_in`: the file is shared with named people only, and it
   must be shared as "Anyone with the link". A 404 is `missing`: Google says "not found" to a signed-out visitor both for a deleted file
   and for one that exists but isn't shared as "Anyone with the link" (that's the usual cause). Anything else is `unreadable`.
3. **Approve (a person only).** `POST /v1/sales/leads/:id/sample/approve`, from the lead's tile or the Samples page. Claude is refused,
   and the connector can't even reach the route. The link is checked once more first: a link that asks for a sign-in or isn't found is
   refused; one Google gave no clear answer for (`unreadable`) is the person's call, since they watched it.
4. **Shared.** When a sent message carries the approved link (any share form of the same file), the sample becomes `shared`. A person
   sending a reply by hand counts the same as a send from a connected mailbox.
5. **Remove.** `DELETE /v1/sales/leads/:id/sample`. A sample a person approved (or that was shared) is a person's to remove.

## 3. What waits for it

- **The venture setting "First messages wait for an approved sample"** (`samplesRequired`, off by default). When it's on, no first
  message goes out for a lead whose sample isn't approved (or shared): `sendBlocker` refuses the draft on every path (the send queue, a
  send from a connected account, marking it sent by hand). The autopilot doesn't write one either. Follow-ups and replies don't wait.
  Send by hand lists such drafts as "Waits for an approved sample". A message a person writes themselves on the Mail page is theirs and
  isn't held.
- **The autopilot's writer** is told about the sample ("finished and approved by a person for sending; cut from …; note: …") so the first
  message can name the moment the reel was cut from. It is never handed the link for a first message.
- **The judge** sees the same line, so a gate like Edithood's G6 ("a practice reel … is finished, with a view link") can pass.

## 4. The one link a message may carry

Claude's messages carry no links, except one wa.me line at the end of an email (`message-rules.ts`). Two messages may carry the
lead's approved sample link (`carriesSampleLink`): a reply, so "yes, send it" gets the reel, and an Instagram first message (the owner,
5 Dec 2026: Instagram has no link restriction, so the DM carries the reel; offer version 7 of "Free first edit for creators"). The
allowance is passed only for those (the connector's `save_draft` and `revise_draft`, the autopilot's reply drafts and its review), only
when the sample is approved or shared, and only as that file's own share link (`isSampleLink`: drive.google.com/file/d/<id>[/view] or
drive.google.com/open?id=<id>, the same id, at most a `usp` parameter). A Google redirect, a form, a folder, a longer id, another file,
or any other link is still refused. An email first message or any follow-up never carries it. Reply drafts are sent by a person, with one exception: with the venture's "Send the sample
link by itself" switch on, a creator's clear yes to the sample gets the answer that carries its link a few minutes later, by email or on
Instagram, after the server's own checks (`sales/autopilot/sample-yes.ts`, docs/sales-autopilot.md rule 10). That answer carries the link
exactly once and no other link, not even a wa.me line. The app never queues or sends any other reply by itself.

## 5. Screens

- **The lead:** a full-width "Practice sample" tile at the top, with Watch the reel, their video, the link check, who attached and
  approved it, Approve for sending and Remove.
- **Samples** (`/sales/live/samples`, in the sidebar under Work): every open lead with a sample, waiting for your OK first.
- **Samples** also shows, per venture that waits for samples, the board (section 7): this week's number, the creators to make next, the
  ones being made with their step, why other approved leads don't qualify yet, and the dropped ones (with Put back).
- **Sales settings:** the "First messages wait for an approved sample" checkbox, and "Samples per week" under it.

## 6. Also in this release

- **Creators told apart by channel.** A creator's website is often their YouTube channel, and youtube.com is shared by everyone, so the
  connector's `add_leads` keys such a lead by its channel (`youtube.com/@handle`) or profile (`instagram.com/handle`,
  `linkedin.com/in/name`), not the domain; a video or post link is no one's identity, so the name and city key is used. The finder's
  duplicate check (`engine.ts findDuplicateLead`) matches a lead whose website is the same channel (`channelWebsitePattern`, the whole
  address): a channel named inside another lead's notes doesn't count. Handles in any script are kept whole.
- **No Indian phone numbers for leads abroad.** A number written without its country code is taken as Indian (+91). For a lead elsewhere
  (its own country, else its venture's "leads are in"), the ways-to-reach scan drops those; a number with its own code, or a WhatsApp
  link, stays.

## 7. Making samples: who gets one, and where each one is

Dealflow decides who gets a sample; the engine chat (Claude, with the owner) makes it. The steps the chat follows are in the
dealflow-sales skill, `steps/samples.md`.

### Who wants a sample

For each venture whose first messages wait for a sample, the **Samples board** (`GET /v1/sales/samples/board`, the connector's
`wanted_samples`) lists the leads that want one, best first (most uploads in 30 days):

- approved for contact (stage `approved_for_contact`), not on the do-not-contact list;
- reachable now: a channel the venture uses, the lead's route for it, and the address rule (the autopilot's own test, `write.ts`
  `reachChannels`/`reachableFilter`);
- uploading steadily: at least 2 videos in the last 30 days (`SAMPLE_MIN_UPLOADS`), read from the channel's Videos tab;
- no sample yet, none being made, not dropped.

It also counts the approved leads that don't qualify yet: uploads not read yet, fewer than 2 videos a month, or no way to reach them now.

### The week's number

"Samples per week" (`samplesPerWeek`, default 5) is how many may start in any 7 days. The board marks the leads past it ("after this
week's number"), and starting one more is refused until a week's ones are older than 7 days. A lead dropped at the footage check (before
the reel was built) doesn't count; once the build began (`builtAt`, set the first time the step reaches `building`) it counts whatever
happens next: dropped, put back, or its step moved back. The count is checked again after a start is written, so two chats starting at the
same moment can't both pass the number (the later one is taken back).

### The sample being made (`sampleJob` on the lead)

| Field | What it is |
|---|---|
| `state` | `making`, `done` (the sample is attached), `dropped`, or `restored` (a person put it back: it wants a sample again) |
| `step` | `footage_check`, `footage_ok_wait` (the owner OKs the footage), `building` (the engine builds; the owner's storyboard and 10-second gates), `sendable_wait` (the finished reel waits for his Sendable) |
| `note`, `video` | One line (the clip, the gate it waits at), and the creator's video it is cut from (their newest by default) |
| `startedAt/By/Via`, `updatedAt` | Who started it and when, and the last news |
| `builtAt` | When the reel's build began (from then on it counts for its week) |
| `droppedAt/By/Via`, `reason` | Why it was dropped |

- **Start** (`POST /leads/:id/sample/start`, `start_sample`; Claude or a person): refused for a lead with a sample, a dropped one (for
  Claude), one another chat is making (taken over only after 8 hours without news), and when the week's number is used up.
- **Progress** (`POST /leads/:id/sample/progress`, `sample_progress`): the step, a note, the video. Only what happened: the owner's OK and
  Sendable are recorded as he said them.
- **Drop** (`POST /leads/:id/sample/drop`, `drop_sample`; Claude or a person): with the reason. A lead with a sample is refused (a person
  removes the sample first).
- **Attach** (`attach_sample`) closes the job (`done`). If a person later removes the sample, the lead wants one again. Claude can't
  attach over a dropped lead (that would put it back): a person puts it back first.
- **Put back** (`POST /leads/:id/sample/restore`): a person only, from the Samples board or the lead; the connector can't reach it. The
  job stays, as `restored`, so a reel it already cost still counts.

Every write lands only over the job read before (another chat may have moved it): else 409. Each is audited
(`sales.lead.sample_started`, `_progress`, `_dropped`, `_restored`).

### A creator's uploads (`uploads` on the lead)

The ways-to-reach scan (version 3) also reads the creator's channel's **Videos tab**, signed out (YouTube's robots.txt allows it; its RSS
feed is closed to robots), and keeps: how many videos went up in the last 30 days among the ones it lists (about 30, newest first; Shorts
and live streams have their own tabs), the newest one that is out (an upcoming premiere has no age yet), its link, title, age and length,
and when it was read. The age is read from the item's metadata, never its title. A YouTube page that lists no video is zero uploads; a tab
that couldn't be read (`reachScan.videos: "failed"`) is tried again a day later, three times in all. Uploads are read again after 14 days
while the lead has no sample, and the board counts uploads read more than 30 days ago as not read yet. The lead's tile and the board
show it in one line (a lead outside the samples flow shows only an "Uploads" tile).

### Creators are judged by the engine

In a venture that waits for samples, a creator whose website is their YouTube channel has no company site for the autopilot's judge to
read, so the autopilot leaves it (it used to hold it as "a platform, not the company's own site"; other ventures still do, for a person
to see). Claude judges it through the connector, with the offer's gates, from
the channel and its videos (the Edithood engine's run).
