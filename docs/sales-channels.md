# Sales channels: email, WhatsApp, Instagram and LinkedIn

How Dealflow Sales sends and receives through real accounts. Every connection is an **account** linked to one or more ventures, so several
ventures and several accounts work at the same time: Buildory's sellers each send from their own mailbox, EditHood has its own WhatsApp number,
one person can have a mailbox per venture, and a venture can have two WhatsApp numbers.

Claude never connects an account, never changes one and never sends: a person clicks **Send** in the app. Claude's drafts still pass the
separate review (and a person's approval where the venture asks for it) before they can be sent. A reply a person writes in the app is
ready at once, approved by them (`docs/sales-dealflow.md` §5, "A person's own reply"), and sends from the Inbox.

| Channel | What the app does | Account belongs to |
|---|---|---|
| Email | Sends from the person's own mailbox (SMTP), reads the inbox (IMAP) and files replies, bounces and opt-outs on the lead; **Mail** opens the whole mailbox for its owner (section 3a) | the person (personal) |
| WhatsApp | Sends from the venture's WhatsApp Business number (Meta Cloud API) to leads who opted in; replies, delivery ticks and STOP arrive by webhook | the venture(s) |
| Instagram | Receives DMs to the venture's professional account by webhook and answers within 24 hours of the person's last message | the venture(s) |
| LinkedIn | No sending API exists for this use: the app opens the profile and copies the message, the person sends it, marks it sent, and the daily cap counts it | the person (personal) |

## 1. Accounts

Collection `sales_channel_accounts` (contracts: `packages/contracts/src/sales-channels.ts`, server core: `apps/api/src/sales/channels/accounts.ts`).

```
{ _id, workspaceId, kind: email|whatsapp|instagram|linkedin, label, ownerUserId? (personal kinds), ventureIds[], defaultFor[], enabled,
  status: not_tested|connected|needs_attention, statusNote?, settings{…per kind}, secrets{ name: SealedSecret }, verifyToken? (whatsapp/instagram),
  mailSync? (email: { uidValidity, lastUid, startedAt, leaseUntil, leaseBy }), lastCheckedAt?, lastSyncAt?, lastError?,
  createdBy, createdAt, updatedAt }
```

- **Personal kinds** (email, linkedin): `ownerUserId` = the person who connected it. Only they send through it and change it; an admin may switch
  it off or remove it. Heads of its ventures see it (label, address, status), never a secret.
- **Venture kinds** (whatsapp, instagram): managed by an admin or by a head of **every** venture it serves. Every writer in one of those ventures
  sends through it (the activity records who sent).
- `ventureIds`: at least one; the person creating it must be a writer (personal) or head (venture) in each. `defaultFor` is a subset of
  `ventureIds`. Saving `defaultFor: [X]` removes X from the `defaultFor` of the other accounts in the same scope (the same owner and kind for
  personal accounts; the same kind for venture accounts), so there is at most one default per venture, kind (and person).
- **Secrets** (email `password`; whatsapp and instagram `accessToken` and `appSecret`) are sealed with `sealSecret` (AES-256-GCM, key from
  BETTER_AUTH_SECRET via HKDF, bound to `workspace:account:name`), opened only with `openSecrets` for one provider call, never returned, logged
  or audited. People see `{ set, last4 }`. A secret that no longer opens reads as not set, and the account as needing attention.
- `verifyToken`: made with `newVerifyToken()` when a WhatsApp or Instagram account is created; shown to its managers with the webhook URL
  (`<APP_ORIGIN>/v1/webhooks/meta`) to paste into the Meta app. It never changes unless the account is removed.
- Duplicate guard: one email account per owner and address; one WhatsApp account per `phoneNumberId` and one Instagram account per
  `instagramAccountId` in the workspace (409 otherwise).
- What people see of a secret: whether it is set and when. A mail password keeps nothing in clear; a Meta token or app secret (16+
  characters) keeps its last four characters, shown only to the people who manage the account.
- Mail servers: SSL/TLS or STARTTLS only (never unencrypted), the standard ports only (SMTP 25/465/587/2525, IMAP 143/993), a public host
  name (no IP addresses or local names), and the API refuses a name that resolves to a private or reserved address before connecting (it
  connects to the address it checked, with the name kept for the certificate check). Server banners are never shown back.
- **One Meta app per trust boundary**: Meta signs every webhook delivery with the app's secret, so whoever holds an app secret shared by
  several accounts could forge deliveries for all of them. Ventures that don't trust each other's heads use separate Meta apps.
- A switched-off WhatsApp or Instagram account still files incoming messages (a STOP is never lost); it just can't be sent through.

### Account API (all under `/v1/sales`, session only: Claude is refused with `forbidClaude`; MCP never reaches them)

| Method and path | Who | Body / query | Answer |
|---|---|---|---|
| `GET /channels` | anyone | `?ventureId=&kind=` | `ChannelAccount[]` the person can see (`canManage` says whether they may change it) |
| `POST /channels` | writer (personal) / head of every venture (venture kinds) | `channelAccountInputSchema` | 201 `ChannelAccount` (status `not_tested`) |
| `PATCH /channels/:id` | manager | `channelAccountUpdateSchema` | `ChannelAccount`; changing a secret or the server settings resets status to `not_tested`; `settings` must match the kind |
| `DELETE /channels/:id` | manager | | 200 `{ deleted: true }`; past activities keep their `message.accountId` |
| `POST /channels/:id/test` | manager | | `ChannelAccountTest`; stores status `connected` or `needs_attention` (+ `statusNote`, `lastCheckedAt`); 5 tests a minute per person |
| `GET /channels/presets` | anyone | | `EMAIL_PROVIDER_PRESETS` |
| `GET /channels/:id/templates` | anyone who can use it (WhatsApp) | | `WhatsappTemplate[]` with status APPROVED, cached 10 minutes |

Every change is audited (`sales.channel.create|update|delete|test`) with only the kind and which fields changed.

## 2. Sending a draft through an account

`POST /v1/sales/drafts/:id/send` with `draftSendThroughInputSchema` `{ accountId?, template?, requestId, expectedUpdatedAt? }` (session only,
Claude refused). `expectedUpdatedAt` is the draft's `updatedAt` the person saw: a draft edited, reviewed or approved since then is refused
with `409 DRAFT_CHANGED` ("This draft changed since you opened it: read it again before sending"), checked before anything else and again
in the claim's filter (step 5), so it can't slip in between.

1. The draft passes everything `sendBlocker` checks today (ready, approved where needed, not do-not-contact, the venture allows the channel,
   WhatsApp opt-in), and no other version of the same message is being sent or went out since it was written (`versionBlocker`: a lead's
   first message and its follow-up go out on one channel only, and one reply per message of the lead's; a version that bounced doesn't
   count; `docs/sales-dealflow.md` §5, "Versions"). The channel is email, whatsapp or instagram (linkedin and call openers: 409, "send it yourself and mark it sent").
2. The account: `pickSendAccount(ctx, lead.ventureId, channel, accountId)`; its secrets must open (409 "reconnect" otherwise).
3. The recipient: email, the lead's first email route (the draft reader shows it); WhatsApp, the lead's WhatsApp route, else its phone route,
   normalised with `normalizePhone` (India +91 by default); Instagram, the person's Instagram-scoped id from a conversation linked to this lead
   on this account (`sales_channel_contacts`). None: 409 saying what is missing.
4. Windows: WhatsApp free text only within 24 hours of the lead's last inbound WhatsApp on this account; outside it a `template` is required
   (409 `TEMPLATE_REQUIRED`). Instagram only within 24 hours of their last message (409 otherwise: "send it from the Instagram app and mark it
   sent").
5. Claim, in this order: the draft (`sendLock: { requestId, by, at }` set only where `status: "ready"`, no `sendLock` and, when given,
   `updatedAt` equal to `expectedUpdatedAt`), then the day's send
   (`claimSendSlot`, the venture's cap per person and channel). Then the lead, play and settings are read again and `sendBlocker` runs once
   more on the claimed draft (a refusal gives both claims back), and the message is built from the claimed draft. Then the provider call,
   **outside** any transaction, with a 23-second timeout (25 s at most, under the web proxy's 60 s). A reply arriving meanwhile never
   discards a draft that is being sent. WhatsApp: a number stored without a country code is refused when the lead's country isn't India
   ("write it with its country code"); the number actually used is returned as `delivery.to`.
6. Outcome (`SendOutcome` from the provider):
   - `sent`: one transaction marks the draft sent (`sentVia` `smtp` / `whatsapp_api` / `instagram_api`, `sentAccountId`, `delivery: {state:
     "sent"}`), logs the outbound activity through `applyActivity` with `message: { accountId, externalId, threadKey, subject, from, to,
     delivery }` (stage, follow-up date and the rest of the rules run as for a manual send), clears the Inbox item it answers, closes the
     lead's other open versions of the message (its email or WhatsApp twin, or its other replies to the same message: discarded with
     `closedReason` and `sentVersion`), removes
     `sendLock`, audits `sales.draft.sent` (with `closedVersions` when it closed any). 201 `{ draft, activity, lead }`.
   - A refusal after the claim (the cap used up, a last-moment check) gives both claims back and restores the draft as it was (its
     `sendAttempts` count stays raised).
   - `failed`: the day's send is given back, `sendLock` removed, `delivery: { state: "failed", error }` kept on the draft (it stays ready).
     502 `SEND_FAILED` with the provider's reason in plain words.
   - None of the send's own bookkeeping (the claim, "sending", failed, uncertain, "It didn't go", a claim given back) moves the draft's
     `updatedAt`: a retry, or marking it sent by hand, with the `expectedUpdatedAt` the person read goes through.
   - `uncertain`: the send stays counted, `sendLock` stays, `delivery: { state: "uncertain", error }`. 202 with the draft. A person checks
     their Sent folder or WhatsApp and answers `POST /v1/sales/drafts/:id/delivery` `{ outcome: "sent" | "not_sent" }`: sent records it as sent
     (no provider id) and closes the other versions; not_sent removes the lock and gives the send back if it was today's. Until then the
     message's other versions can't be sent (by hand or through an account). A bounce that arrives for an unsettled send
     settles it as sent, then bounced.
   - A send interrupted by a restart (a `sendLock` still "sending" after 2 minutes) reads as `uncertain`: every action on the draft answers
     "We couldn't confirm the last send: say whether it went out" and `/delivery` settles it either way.
7. Idempotency: the same `requestId` returns the first answer; a second request for a draft that has a `sendLock` with another requestId gets
   409 "already being sent". The email Message-ID is derived from the draft id and attempt, so a retried SMTP call is recognisable. A late
   "it went out" after "it didn't go" changes nothing (409).

`POST /drafts/:id/sent` (marking a hand-sent message) stays as it is, accepts `sentVia: "manual"` only (others: 400 pointing at `/send`) and
also takes an optional `accountId` naming the mailbox or LinkedIn profile it went from (recorded in `message.accountId`) and the same optional
`expectedUpdatedAt` (in its claim's filter too). It follows the same version rule: refused while another version is being sent, and it closes
the other open versions (or other replies to the same message) in the same transaction.

**Where a send would go** (`sendTarget`): every open email, WhatsApp and Instagram draft the API returns carries `sendTarget: { channel, to }`,
worked out by the same code as step 3 (`targetFrom`, and `linkedContactsFor` for the conversation linked on the account: every link of the
listed leads is read, with no cap, so the list and the send always agree) with the account a send would pick by itself (the person's default for the venture, or
their only one): the email address; for WhatsApp the number the lead wrote from on that account, else its WhatsApp or phone route,
normalised; for Instagram the linked conversation, shown as its @handle when known. Absent when there is none. It is shown even when the
person has no account to send through; with several accounts and no default the lead's routes decide (the send's `to` says where it
went). For a list it costs two queries at most (the venture accounts and the linked conversations); email needs none.

**Versions in the Review screen**: a lead's first message may wait as an email and a WhatsApp version (Claude writes the WhatsApp one once
the lead opted in). Every open first message and follow-up carries `otherVersions` (`[{ id, channel, status }]`), and the draft lists carry
the lead's `whatsappOptIn` and `contactRoutes`, so the screen groups a lead's versions by `leadId` + `purpose` and lets the person pick one
to send; whether they can send it from the app comes from their usable accounts (`GET /channels`: `kind`, `enabled`, `ventureIds`, and the
owner for a mailbox). A version closed because another went out reads `status: discarded` with `closedReason` and `sentVersion`.

**Daily caps**: `CAPPED_CHANNELS` = email, whatsapp, linkedin, instagram; `dailyCaps` has all four (LinkedIn 15, the rest 20 by default).
Hand-marked and app-sent messages count the same.

## 3. Email (SMTP and IMAP)

Files: `apps/api/src/sales/channels/email/*`.

- **Send** (nodemailer): from `"<senderName>" <address>`, to the lead's address; subject = the draft's subject; plain text body (the draft),
  no tracking pixels or links rewritten. A reply sets `In-Reply-To` and `References` from the inbound message it answers. `Message-ID` is
  `<draft-<id>-<attempt>@<domain of the address>>`. `saveToSent`: append the sent message to the Sent folder over IMAP (`\Seen`). Timeouts:
  connect 15 s, greeting 15 s, socket 30 s. SMTP 5xx on RCPT/DATA → `failed`; auth errors → `failed` ("the mailbox refused the password: for
  Gmail use an app password"); a timeout or reset after DATA started → `uncertain`.
- **Test**: SMTP `verify()` and an IMAP login + `INBOX` status, in parallel, 35 s (40 s at most). Nothing is sent.
- **Server addresses**: the host name is resolved first and refused when it points at a private or reserved address; the connection goes to
  the checked address with the name kept for TLS. Server text is shown only for 4xx/5xx answers to MAIL FROM, RCPT TO or DATA; every
  connection problem reads "Couldn't reach <host> on port <port>". At most 10 mailboxes per person (section 3b).
- **Inbox sync** (imapflow, `createMailSync` started from `server.ts` like the finder; `SALES_MAIL_SYNC=on`, never under tests): every 3
  minutes, for each enabled email account with `syncInbox`, take a lease on the account (`mailSync.leaseUntil`), open `INBOX` read-only (never
  set flags, never delete, never move), fetch messages with UID > `lastUid` (on first sync: only mail from the connection time onwards; when
  UIDVALIDITY changes, restart from the current UIDNEXT), at most 200 per round, newest last, and advance the cursor after each message.
  Three mailboxes are read at once, each within 150 s (the connection is closed then), with a 5-minute lease renewed every minute.
  For each message (mailparser without its HTML conversion, the source cut at 512 KB, HTML-only mail turned into text by a one-pass strip of
  at most 100 KB, attachments ignored):
  1. A failed delivery report (`Action: failed` or `Status: 5.x.x`, or a mailer-daemon bounce with permanent/5xx wording) naming one of our
     Message-IDs → `delivery: { state: "bounced", error }` on that activity and draft. The message never reached the lead, so the drafts its
     sending closed (its email or WhatsApp twin, or the other replies to the same message) open again in the status they had, with
     `reopenedAt` and `reopenedBecause: "bounced"` (`docs/sales-dealflow.md` §5). The sender protection then remembers the address (no first
     message or follow-up goes to it again), tells the sender and counts the mailbox's bounces (`docs/sales-autopilot.md` §5a). Delay and
     success notices are skipped.
  2. `Auto-Submitted` other than `no`, `X-Autoreply`, `Precedence: bulk|auto_reply|list` → skipped.
  3. Matched to a lead in one of the account's ventures by `In-Reply-To`/`References` against our sent Message-IDs, but only when the sender
     is one of the lead's addresses or on the lead's own (not shared) domain, and never a teammate, a connected mailbox or the mailbox's own
     domain (a colleague's forward stays out); else by the sender's exact address (the lead's indexed `suppressKeys`). A sender matching
     several leads, or none, is not stored (mail that isn't from a lead stays private).
  4. Stored as an inbound activity (`kind: "email", direction: "in"`, via `system`, actor = the mailbox owner, `body` = the new text without
     the quoted thread, max 10,000 characters, `message` with the Message-ID, thread, subject, from, to). `applyActivity` then applies the reply
     rules (stop follow-ups, Inbox item, notify the owner). The reply type is left for a person (the Inbox asks), so nothing is auto-classified.
  5. Duplicate guard: unique `(workspaceId, message.accountId, message.externalId)` for inbound activities.
  Errors set `lastError` and status `needs_attention` (auth) without stopping the other accounts.

## 3a. Mail: the person's own mailbox as a webmail

Files: `apps/api/src/routes/sales-mail.ts`, `apps/api/src/sales/channels/email/mailbox.ts`, `packages/contracts/src/sales-mail.ts`,
`apps/web/src/screens/sales/mail.tsx`, `apps/web/src/components/sales/mail-parts.tsx`. Page: **Sales > Mail** (`/sales/live/mail`).

The connected mailbox read live over IMAP the way a webmail reads it: every folder (Inbox, Sent, Drafts, Archive, Spam, Trash first, then the
person's own), every message, not only mail from leads. **Only the mailbox's owner** opens it: an admin, a head or a teammate gets "not found",
and Claude is refused (`forbidClaude`; MCP never reaches `/v1/sales/mail`). **Nothing read here is stored.** The inbox sync (section 3) still
files only replies from leads.

Routes (`/v1/sales/mail`, session only): `GET accounts` (the person's own mailboxes), `GET :accountId/folders` (with total and unread),
`GET :accountId/messages?folder&before&q&limit` (newest first, 50 a page; `before` is a UID; `q` searches sender, recipients, subject and
text), `GET :accountId/messages/:uid?folder` (one message; opening it sets `\Seen`), `PATCH :accountId/messages/:uid?folder`
(`seen`, `flagged`), `POST :accountId/messages/:uid/move?folder` (`inbox`, `trash`, `junk`, `archive`: the folder with that role),
`GET :accountId/messages/:uid/parts/:part?folder` (an attachment by its MIME part number, always `application/octet-stream` as a download,
25 MB at most) and `POST :accountId/send`.

- **Connections.** One IMAP connection per mailbox is kept for 90 seconds unused and the mailbox's requests take turns on it (a changed
  password or server opens a new one). A connection the server dropped while unused is replaced once. Each request has 45 seconds (a
  download 120); past it the connection is closed and the person reads "Your mail server took too long". Errors are the provider's plain
  words (`imapFailure`), never what the server said.
- **Showing a message.** Its first 8 MB is read and parsed (pictures inside the HTML become data: links). `cleanHtml` makes one pass over
  the HTML (no parser, linear on any input): comments, scripts, frames, objects, embedded SVG and MathML, forms and their fields, meta, base
  and link tags go; event attributes, `target`, `srcdoc` and `srcset` go; script, data and file links go (a data: picture stays); CSS
  expressions go; links get `rel="noopener noreferrer"`. The web app shows it in a frame with `sandbox="allow-popups
  allow-popups-to-escape-sandbox"` (no script, no same-origin, no forms) and a CSP of `default-src 'none'` with inline styles and data:
  pictures only. **Pictures from the internet stay blocked** until the reader presses "Show pictures" (a picture can tell the sender the
  message was opened). "Show as plain text" shows the text part.
- **Writing.** New, Reply, Reply to all, Forward: plain text from the person's name and address (no tracking), threaded with In-Reply-To and
  References, the message answered quoted under the text ("On …, … wrote:" in the writer's time zone), a forward carrying the message and its
  attachments (left out, with a note, when they are too big). Attachments added in the browser: 10 files, 10 MB in all (the send route alone
  takes a 15 MB body). Recipients: 30 at most. 20 sends a minute per person. A copy goes to Sent as for Sales sends (`saveToSent`), and a
  reply sets `\Answered` on the message it answers.
- **The same request twice sends once.** `requestId` is kept a week in `sales_mail_sends` (key: a hash of the mailbox and the request id). A
  send that failed before the mail server accepted it can be tried again with the same id; an answer that came back unclear says so and is
  not retried.
- **Do not contact.** A new message or a forward to an address or domain on the do-not-contact list is refused. The person who wrote can
  always be answered.
- **Noted on leads.** After it went out, the message is noted on each lead it went to (one lead per address, in the mailbox's ventures, a
  lead the sender may edit) as an outbound email (`applyActivity`, via app, `sendClaimed`: a person's own message is never held by a cap),
  so the lead's history, stage and follow-up date are right. A reply to a message the sync filed marks that Inbox item handled. What can't be
  noted comes back as a sentence; the message was still sent.
- **What Sales sent.** Rows whose Message-ID is one the app sent (the activity's `message.externalId`) carry `track`: no reply yet,
  replied (an inbound activity on the lead after it), bounced or unclear. Rows from or to one lead's address carry `lead`.

## 3b. The outreach pool: several mailboxes, rotated

Files: `apps/api/src/sales/channels/pool.ts` (the pick), `send-queue.ts` and `dispatch.ts` (where it is used), `mailbox-guard.ts`.

Cold email (first messages and the follow-up) goes from separate outreach domains so the main domain's mailbox never carries it. A person
connects several mailboxes for a venture (10 at most per person) and the sends rotate across them.

- **Settings per mailbox** (`emailAccountSettingsSchema`): `outreach` (default on: "Cold email from this mailbox"; off for the main
  domain's mailbox, which then only answers people who wrote), `dailyLimit` (default 25: the most cold emails a day once warmed up; the
  warm-up climbs to it, 5 a day at first and 5 more every 5 sending days), `signature` (plain text, added under every email sent from it,
  the Mail page's too: providers add their webmail signature only in their webmail), `dkimSelector` (optional, see the domain check).
- **Which mailbox** (`pickMailbox`), when nobody names one:
  1. An answer to someone who wrote goes from the mailbox they wrote to (any mailbox, replies-only included).
  2. A lead's follow-up and any later cold email go from the mailbox its first email went from, while that mailbox is still in the pool. The
     queue waits for it (only that email waits: the sender's others go on from the other mailboxes).
  3. Otherwise the pool's mailbox with the most room left today goes (then the one whose turn came first, then by name). The queue skips a
     paused mailbox (bounces, the mail server's push-back, a refused password), a full one, one whose saved password can't be read, and,
     for an automatic send, one whose domain lacks SPF or DMARC; it waits for a mailbox's turn (4 to 10 minutes after its last email). A
     person's own "Send now" goes at once from the best open mailbox.
- **Named mailbox:** a person may still choose one ("Send from"). A replies-only mailbox is refused for a first message or follow-up, in
  words, and the Mail page refuses a new message, a forward, or a reply that adds a lead who wasn't in the conversation, from it. A queued
  email that names its mailbox waits for that mailbox (paused, full, its turn, its records) like a lead's own mailbox does.
- **Spacing:** each mailbox keeps the whole gap between its emails; the sender's emails are queued, and go, the gap divided by the number
  of mailboxes in the pool apart (at least a minute), so three mailboxes send about three times as much with the same spacing per mailbox.
- **When a mailbox fails:** a pause on one mailbox (a refused password, "slow down", a block) never holds the sender's queue while the pool
  has others: a rotated email goes from another one a minute later, and an email that keeps that mailbox (the lead's own, or one a person
  named) waits for the pause alone. A rotated email that fails for another reason (the server unreachable, the sender refused) rests its
  mailbox for 30 minutes (`FAILED_MAILBOX_REST_MS`) and tries again a minute later from another; it still has three tries in all.
- **Limits:** each mailbox's day (warm-up up to its ceiling) is counted in `sales_mailbox_days`; the venture's daily limit per person
  (`dailyCaps.email`) still caps the total, so a venture with a large pool raises it in Sales settings (the Channels page says when the pool
  could send more than it).
- **Channels** shows each mailbox's part (`pool`: cold or replies only, sent today, today's limit, its ceiling) and, with two or more cold
  mailboxes, the pool's line ("Outreach pool: 3 mailboxes · up to 15 cold emails today, rotating"). The autopilot's card stops automatic
  sending only when no mailbox of the pool can send; one paused mailbox is a note.
- **Domain check:** SPF and DMARC as before (automatic sends wait without them), and DKIM: the mailbox's own selector, then the common ones
  (Hostinger's `hostingermail-a`/`-b`, Google, Microsoft, Titan, Zoho, …). DKIM missing is a note on the mailbox and in its Test, never a
  hold (the provider may use a name the check doesn't know).
- **Placeholders:** a message that still has a placeholder for a person to fill (`[REEL LINK]`, `[Your Name]`, `[Company]`, `{{company}}`:
  `placeholderIn` in the contracts) is never sent: `sendBlocker` refuses it for the send, the queue and the autopilot, Mail refuses it, and
  Review says so above the send buttons. A bracket counts when it names something to fill in (a name, a link, a company, "insert",
  "your" …) or is all capital words; a mail system's tag ("Re: [EXTERNAL] …", "[ACME-42]"), a reference ("[PO 4567]") and a Markdown
  link's text don't, and a subject's leading "Re:", "Fwd:" and tags aren't looked at.

## 3c. Open tracking (off by default)

Files: `apps/api/src/sales/channels/opens.ts`, `email/provider.ts` (`buildMessage`), the route `GET /v1/o/:token` in `app.ts`.

A venture head may switch on `trackOpens` in Sales settings. Then a first message or follow-up by email goes with an HTML part (the same
text, its line breaks as `<br>` and its web addresses as links, since desktop Outlook ignores CSS white-space) and a 1-pixel picture at `<APP_ORIGIN>/v1/o/<draft>.<attempt>.<signature>.gif`; the signature is an HMAC under the server secret, so
nobody can count opens for another draft. The route needs no session, answers every request with the picture (no-store), is rate-limited
per address, and records `opens {first, last, count}` on the sent draft, except in its first 20 seconds (a filter's fetch, not a person's)
and within a minute of the last counted one (a reload). Its address is hidden in the request log.
Replies and the Mail page never carry it. The draft reader shows "Opened N× · last …" and Mail's Sent shows "Opened".

It is off by default for good reasons, said where it is switched on: the HTML part and the picture count against a new domain, and some
mail apps load every picture by themselves (Apple Mail's privacy protection, company filters), so an open is a rough sign, never proof.

## 4. WhatsApp (Meta WhatsApp Business Cloud API)

Files: `apps/api/src/sales/channels/meta/*`. Graph base `https://graph.facebook.com/<META_GRAPH_VERSION>`; every call sends the access token
in the `Authorization` header and `appsecret_proof` (HMAC-SHA256 of the token with the app secret). Timeouts 20 s.

- **Settings**: `phoneNumberId`, `businessAccountId` (WABA id), `displayNumber`. Secrets: a system-user `accessToken`, the app's `appSecret`.
- **Test**: `GET /<phoneNumberId>?fields=display_phone_number,verified_name,quality_rating` (stores `displayNumber`), and
  `GET /<businessAccountId>/message_templates?limit=1`. Nothing is sent.
- **Send**: `POST /<phoneNumberId>/messages` `{ messaging_product: "whatsapp", to, type: "text", text: { body, preview_url: false } }`, or
  `type: "template"` with the template's name, language and body parameters. A reply passes `context: { message_id }`. HTTP 4xx with a Meta
  error → `failed` (with Meta's message, e.g. 131047 "more than 24 hours since the customer last replied"); network error or 5xx → `uncertain`.
- **Templates**: `GET /<businessAccountId>/message_templates?status=APPROVED&fields=name,language,status,category,components` → body text and
  the number of variables (`{{1}}` or named `{{first_name}}`; named ones are sent with their `parameter_name`). Left out of the list because
  body values alone can't fill them: templates with an image/video/document header, a value in the header or a button link, code buttons, and
  the authentication (login code) category.

## 5. Instagram (Instagram API with Instagram Login)

Graph base `https://graph.instagram.com/<META_GRAPH_VERSION>`. Settings: `instagramAccountId`, `username`. Secrets: the Instagram user
`accessToken` (long-lived) and the Instagram app's `appSecret` (it signs the webhooks).

- **Test**: `GET /me?fields=user_id,username` (the id must equal `instagramAccountId`; stores `username`).
- **Send** (replies only, within 24 hours of the person's last message): `POST /<instagramAccountId>/messages`
  `{ recipient: { id: <IGSID> }, message: { text } }`.
- First messages to someone who hasn't written are not sent by the app (Meta's rules): the draft reader offers "Open Instagram, copy the
  message" and Mark sent, like LinkedIn.

## 6. Meta webhook (WhatsApp and Instagram)

`GET|POST /v1/webhooks/meta`, mounted before the session gate, rate limited per IP, with the raw body (app.ts skips JSON parsing for
`/v1/webhooks/`).

- **GET** (Meta's handshake): `hub.mode=subscribe`, `hub.verify_token` equal to the `verifyToken` of any WhatsApp or Instagram account →
  answer `hub.challenge` as plain text; otherwise 403.
- **POST**: read the raw body (max 1 MB), parse it, collect the account ids it names (WhatsApp: `entry[].changes[].value.metadata.
  phone_number_id`; Instagram: `entry[].id`), load those accounts, and accept the delivery only if `X-Hub-Signature-256` equals
  `sha256=HMAC_SHA256(appSecret, rawBody)` (constant-time compare) for one of them; process only the entries of accounts whose app secret
  matched. Unsigned or wrongly signed: 401 and nothing stored. Once verified, answer 200 — unless a message couldn't be stored (a database
  hiccup): then 500, so Meta sends the delivery again (stored messages are skipped on the retry). Processing errors are logged and audited
  without bodies, numbers or secrets, never returned.
- Duplicate guard: each Meta message id (`wamid…`, Instagram `mid`) is processed once (unique index on inbound `message.externalId` per
  account; statuses update in place).
- **WhatsApp messages**: the sender's `wa_id` → `+<digits>`; matched to a lead in the account's ventures through `sales_channel_contacts`
  (`{ workspaceId, accountId, externalUserId, leadId }`, made when a person links a conversation) or the lead's WhatsApp/phone routes
  (normalised, exactly one lead). Matched: an inbound `whatsapp` activity (text, or "[image]", "[voice note]"… for media, never downloaded) via
  `applyActivity`, which records the WhatsApp opt-in "they_messaged" exactly as a person logging an inbound WhatsApp does. The words STOP,
  UNSUBSCRIBE or "stop messages" alone → the activity gets `replyType: "opt_out"` (the opt-out rules run: do not contact, follow-ups stop).
  Not matched (or several leads match): a **new conversation** in `sales_inbound` (one open conversation per account and sender, marked
  `open: true` until a person handles it, the unique index relies on that; up to 50 messages kept) for a person to link to a lead.
- **Hidden numbers** (WhatsApp, since April 2026): a sender may come with a per-business user id (`from_user_id`, `contacts[].user_id`)
  and no phone number. The phone is used when present, else that id; the id is saved on the contact link so later messages without a number
  still reach the lead. Sending to such an id alone is not built yet (sends use the phone).
- **Account updates** naming only the WhatsApp Business account (template status and the like) are matched by `businessAccountId`, verified
  and answered 200, so Meta never switches the webhook off for failures.
- **WhatsApp statuses** (`sent`, `delivered`, `read`, `failed` with errors): update `message.delivery` on the outbound activity with that
  `externalId`, and `delivery` on its draft. Never moves a stage.
- **Instagram messages** (`messaging[]` with `message`, skipping `is_echo` and our own sends): the sender's IGSID → matched through
  `sales_channel_contacts`, else by the username (looked up once with `GET /<IGSID>?fields=username,name`) against the lead's Instagram routes;
  otherwise a new conversation.

### Conversations API (`/v1/sales`, session only)

| Method and path | Who | Body | Answer |
|---|---|---|---|
| `GET /inbound` | writers | `?ventureId=` | open `InboundConversation[]` of accounts serving the person's ventures, newest first |
| `POST /inbound/:id/attach` | a writer who can edit the lead | `{ leadId }` (a lead in one of the account's ventures) | links the sender to the lead (`sales_channel_contacts`), files the kept messages as inbound activities, marks it handled → `{ conversation, lead }` |
| `POST /inbound/:id/dismiss` | writers | | marks it handled without a lead |

To answer someone who isn't a lead yet, a person creates the lead (the existing New lead form, prefilled with the number or handle) and then
links the conversation.

## 7. LinkedIn

A personal account holds the person's profile URL. LinkedIn drafts (connection notes up to 300 characters, messages) are sent by hand: the draft
reader opens the lead's LinkedIn route, copies the message, and the person marks it sent (choosing which profile, if they have several). The
daily cap (15 by default) counts these. No automation, no logged-in scraping.

## 8. Screens

- **Sales > Channels** (`/sales/live/channels`): "My connections" (mailboxes with provider presets: Gmail, Outlook, Zoho, Hostinger, Titan,
  or custom; LinkedIn profiles), "Venture numbers and accounts" (WhatsApp, Instagram; heads only can add), each with status, Test, default per
  venture, switch off, remove; WhatsApp/Instagram show the webhook URL and verify token with copy buttons and the setup steps.
- **Draft reader**: Send (choose the account when there are several; WhatsApp outside 24 hours: pick a template and fill its values), the
  uncertain state with "It went out / It didn't go", the delivery state (sent, delivered, read, failed, bounced). LinkedIn and first Instagram
  messages: Open profile + Copy + Mark sent.
- **Inbox**: channel icons (email, WhatsApp, Instagram, LinkedIn), "New conversations" (link to a lead, create a lead, dismiss), delivery ticks
  on our messages in the lead timeline. Answering happens in the Inbox: the reply box offers only the channels the lead can take (email
  with an address; WhatsApp once they opted in, and when the venture's number is connected only within 24 hours of their last WhatsApp,
  since outside it the number sends approved templates only; the others named with the reason) and says which account it goes out from
  (the person's mailbox, the venture's number, or their own app); a ready reply sends inline with the same send box, "Did you send it?"
  and how-it's-recorded line as the draft reader. Sending it, either way, marks the message it answers handled.
- **Mail** (section 3a): folders, the message list with the lead and what became of each sales email, the open message, Write, Reply,
  Reply to all, Forward, Star, Unread, Archive, Spam, Delete, attachments. On a phone the list and the message take turns.
- **Setup checklist**: "Connect your mailbox" and, for heads, "Connect the venture's WhatsApp number".
- **Sales settings**: daily caps for LinkedIn and Instagram; Instagram in the channels a venture uses (off by default).

## 9. Setting up the Meta side (for the person connecting WhatsApp or Instagram)

1. In Meta Business Manager, create (or open) the app, add the WhatsApp product (and/or Instagram), and add the business phone number.
2. Create a system user with access to the WhatsApp Business account; generate a permanent token with `whatsapp_business_messaging` and
   `whatsapp_business_management` (Instagram: `instagram_business_basic`, `instagram_business_manage_messages`).
3. In Venture OS, Sales > Channels > Add WhatsApp number: paste the phone number id, the WhatsApp Business account id, the token and the app
   secret (App settings > Basic). Test.
4. In the Meta app's Webhooks settings: callback URL and verify token from the account card; subscribe to `messages` (WhatsApp) or `messages`
   (Instagram).
5. Message templates for first messages and follow-ups after 24 hours are created and approved in WhatsApp Manager.
