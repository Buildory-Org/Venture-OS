"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { addressMissing, directMessageFooter, leadMarket } from "@venture-studio/contracts";
import { ArrowUpRight, Check, CircleAlert, CircleCheck, Copy } from "@/components/ui/icons";
import { EmptyState } from "@/components/ui/empty-state";
import { toast } from "@/components/ui/toast";
import { ActionLabel, Badge, Notice, Panel, PanelHead, primaryClass, secondaryClass } from "@/components/studio/primitives";
import { describeError } from "@/lib/errors";
import { listHandSends, markDraftSent, type DraftWithLead, type HandSends } from "@/lib/sales-api";
import { copyText, PURPOSE_LABEL, useQueryParam, useSalesLoad } from "@/components/sales/draft-shared";
import { Instagram, Linkedin } from "@/components/sales/draft-icons";
import { useSalesShell } from "@/components/sales/sales-context";
import { when } from "@/components/sales/sales-ui";

type HandChannel = "instagram" | "linkedin";
type Venture = HandSends["ventures"][number];
const NAME: Record<HandChannel, string> = { instagram: "Instagram", linkedin: "LinkedIn" };
const ICON = { instagram: Instagram, linkedin: Linkedin } as const;

/** The lead's profile on the draft's channel as a link that opens the app on a phone: an Instagram @handle or link, a person's LinkedIn profile. */
function profileOf(draft: DraftWithLead): string {
  for (const route of draft.lead.contactRoutes) {
    if (route.kind !== draft.channel) continue;
    const text = route.value.trim();
    if (draft.channel === "instagram") {
      const handle = /^@?([A-Za-z0-9._]{1,30})$/.exec(text)?.[1] ?? /^https?:\/\/(?:www\.)?instagram\.com\/([A-Za-z0-9._]{1,30})\/?$/i.exec(text)?.[1];
      if (handle) return `https://www.instagram.com/${handle}/`;
    } else {
      // A person's profile only (linkedin.com/in/…): a company page can't be messaged or connected with.
      try {
        const url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
        const host = url.hostname.toLowerCase();
        if ((host === "linkedin.com" || host.endsWith(".linkedin.com")) && /^\/in\/[^/]+\/?$/i.test(url.pathname)) return `https://www.linkedin.com${url.pathname}`;
      } catch { /* not a link */ }
    }
  }
  return "";
}

/** A first message for a venture whose first messages wait for an approved sample, to a lead without one (docs/sales-samples.md). */
function waitsForSample(draft: DraftWithLead, venture: Venture | undefined): boolean {
  return Boolean(venture?.samplesRequired) && draft.purpose === "first_touch" && !(draft.lead.sample && (draft.lead.sample.state === "approved" || draft.lead.sample.state === "shared"));
}

/** Where to paste it, in the words of the app it goes into. */
const HOW: Record<HandChannel, Record<"first_touch" | "follow_up", string>> = {
  instagram: { first_touch: "On their profile tap Message, paste it and send.", follow_up: "On their profile tap Message (or open your chat with them), paste it and send." },
  linkedin: { first_touch: "On their profile tap Connect, then Add a note, paste it and send. A free account allows 200 characters in a note.", follow_up: "If they accepted, tap Message, paste it and send. If not, wait: LinkedIn only lets you message connections." },
};

/**
 * Send by hand (route /sales/live/messages, docs/sales-channels.md section 3f): the Instagram and LinkedIn messages that passed review, one
 * card each. Copy opens their profile with the text on the clipboard; after sending it from the phone, the person marks it sent, which moves
 * the lead to Contacted and starts the follow-up clock. A message to a lead in Canada carries the opt-out line and postal address, and waits
 * while the venture has none.
 */
export function HandSendScreen() {
  const { ventureId, openLead, refresh } = useSalesShell();
  const [focus] = useQueryParam("draft");
  const list = useSalesLoad(`hand-sends:${ventureId ?? "all"}`, () => listHandSends(ventureId ?? undefined));
  const [done, setDone] = useState<Record<string, true>>({});
  // Sends marked here since the list last loaded, per venture and channel: counted at once, and dropped when the reload brings the server's count.
  const [bump, setBump] = useState<{ data: HandSends | null; counts: Record<string, number> }>({ data: null, counts: {} });
  const extra = bump.data === list.data ? bump.counts : {};

  const ventures = useMemo(() => new Map((list.data?.ventures ?? []).map((venture) => [venture.ventureId, venture])), [list.data]);
  const items = useMemo(() => {
    const open = (list.data?.items ?? []).filter((draft) => !done[draft.id]);
    // The one Today linked to comes first, and the ones waiting for the postal address or an approved sample (nothing to do yet) last.
    const waits = (draft: DraftWithLead) => addressMissing(ventures.get(draft.ventureId) ?? {}, draft.lead, "message") || waitsForSample(draft, ventures.get(draft.ventureId));
    const rank = (draft: DraftWithLead) => (draft.id === focus ? 0 : waits(draft) ? 2 : 1);
    return open.map((draft, index) => ({ draft, index })).sort((a, b) => rank(a.draft) - rank(b.draft) || a.index - b.index).map(({ draft }) => draft);
  }, [list.data, done, focus, ventures]);
  const counts = (list.data?.ventures ?? []).flatMap((venture) => venture.channels.filter((item) => item.allowed || item.used > 0).map((item) => ({ ...item, ventureId: venture.ventureId, used: item.used + (extra[`${venture.ventureId}:${item.channel}`] ?? 0) })));
  const instagramOff = ventureId ? ventures.get(ventureId)?.channels.find((item) => item.channel === "instagram")?.allowed === false : false;
  // Today can link to a message on a teammate's lead: only its owner or a venture head sends it, so it isn't on this list.
  const notHere = Boolean(focus && list.data && !done[focus] && !list.data.items.some((draft) => draft.id === focus));

  const sent = (draft: DraftWithLead) => {
    setDone((value) => ({ ...value, [draft.id]: true }));
    const key = `${draft.ventureId}:${draft.channel}`;
    setBump((value) => { const counts = value.data === list.data ? value.counts : {}; return { data: list.data, counts: { ...counts, [key]: (counts[key] ?? 0) + 1 } }; });
    refresh();
  };

  return <div className="space-y-4">
    <Panel className="space-y-3 p-4 sm:p-5">
      <div>
        <h2 className="text-sm font-bold text-neutral-900">Send these from your phone</h2>
        <p className="mt-1 text-sm leading-6 text-neutral-600">Instagram and LinkedIn don&apos;t let apps start conversations, so these go out by hand. Tap <b>Copy and open</b>: their profile opens with the message copied. Send it there, then come back and tap <b>Sent</b>.</p>
      </div>
      {counts.length > 0 && <ul className="flex flex-wrap gap-1.5">{counts.map((item) => <li key={`${item.ventureId}:${item.channel}`}><Badge tone={item.used >= item.cap ? "amber" : "neutral"}>{NAME[item.channel]} today: {item.used} of {item.cap}</Badge></li>)}</ul>}
      {notHere && <p className="text-xs leading-5 text-neutral-500">The message you opened isn&apos;t on your list: only the lead&apos;s owner or a venture head sends it, or it has already gone. <Link href={`/sales/live/review?draft=${encodeURIComponent(focus)}`} className="font-semibold text-primary-700 underline-offset-2 hover:underline">Open it in Review</Link>.</p>}
      {instagramOff && <p className="text-xs leading-5 text-neutral-500">Instagram is off for this venture, so nothing is written for it. A venture head can switch it on in <Link href="/sales/live/setup" className="font-semibold text-primary-700 underline-offset-2 hover:underline">Sales settings</Link>.</p>}
    </Panel>

    <Panel>
      <PanelHead title={list.data ? `Ready to send (${items.length})` : "Ready to send"} />
      {list.error && !list.data ? <EmptyState variant="error" title="Could not load the messages" body={list.error} action={{ label: "Try again", onClick: list.reload }} />
        : !list.data ? <p className="px-5 py-4 text-sm text-neutral-500">Loading…</p>
        : !items.length ? <EmptyState variant="card" tone="green" icon={CircleCheck} title="Nothing to send by hand right now" body="An Instagram or LinkedIn message shows up here once it passes review. The autopilot writes one when email can't reach a lead: no email address, or a lead in the US or Canada while Sales settings has no postal address." secondary={{ label: "Open Review", href: "/sales/live/review" }} />
        : <ul className="divide-y divide-neutral-100">{items.map((draft) => <HandCard key={draft.id} draft={draft} venture={ventures.get(draft.ventureId)} highlight={draft.id === focus} onSent={() => sent(draft)} onOpenLead={() => openLead(draft.lead.id)} />)}</ul>}
    </Panel>
  </div>;
}

function HandCard({ draft, venture, highlight, onSent, onOpenLead }: { draft: DraftWithLead; venture: Venture | undefined; highlight: boolean; onSent: () => void; onOpenLead: () => void }) {
  const channel = draft.channel as HandChannel;
  const ChannelIcon = ICON[channel] ?? Instagram;
  const purpose = draft.purpose === "follow_up" ? "follow_up" : "first_touch";
  const address = { postalAddress: venture?.postalAddress ?? "", leadsCountry: venture?.leadsCountry ?? "" };
  const waitsForAddress = addressMissing(address, draft.lead, "message");
  const waitsForReel = !waitsForAddress && waitsForSample(draft, venture);
  const waits = waitsForAddress || waitsForReel;
  const footer = directMessageFooter(address, draft.lead);
  const text = footer ? `${draft.body}\n\n${footer}` : draft.body;
  const profile = profileOf(draft);
  const count = venture?.channels.find((item) => item.channel === channel);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const requestId = useRef("");
  const market = leadMarket(draft.lead);
  const place = [draft.lead.city, market === "us" ? "US" : market === "ca" ? "Canada" : draft.lead.country].filter(Boolean).join(", ");
  const company = draft.lead.companyName;
  // After Copy or Sent, the buttons give way to "Did it go?": focus moves to its Yes, so a keyboard or screen reader isn't left on the page.
  const yes = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (confirming) yes.current?.focus(); }, [confirming]);

  // The profile opens from the link itself (a phone's browser blocks a window opened after waiting for the clipboard); the copy starts on
  // the same tap.
  function copyAndOpen() {
    void copyText(text, `Copied. Paste it into ${NAME[channel]}.`);
    setConfirming(true);
  }
  async function markSent() {
    setBusy(true); setError("");
    try {
      await markDraftSent(draft.id, { sentVia: "manual", requestId: requestId.current || (requestId.current = crypto.randomUUID()), expectedUpdatedAt: draft.updatedAt });
      toast({ title: "Marked sent", body: `${draft.lead.companyName} moved to Contacted. The follow-up clock started.` });
      onSent();
    } catch (cause) { setError(describeError(cause, "Couldn't mark it sent. Try again.")); }
    finally { setBusy(false); }
  }

  return <li className={clsx("space-y-3 px-4 py-4 sm:px-5", highlight && "bg-primary-50/40")}>
    <div className="flex items-start gap-3">
      <span aria-hidden="true" className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-neutral-100 text-neutral-600"><ChannelIcon size={17} /></span>
      <button type="button" onClick={onOpenLead} className="min-w-0 flex-1 rounded-lg text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-600">
        <span className="block truncate text-sm font-semibold text-neutral-900 hover:underline">{draft.lead.companyName}</span>
        <span className="block truncate text-xs text-neutral-500">{[draft.lead.contactName, place, `${NAME[channel]} · ${PURPOSE_LABEL[draft.purpose] ?? draft.purpose}`].filter(Boolean).join(" · ")}</span>
      </button>
      <span className="shrink-0 text-[11px] text-neutral-400">{when(draft.updatedAt)}</span>
    </div>

    <div className="rounded-xl bg-neutral-50 px-3.5 py-3 text-sm leading-6 text-neutral-800">
      <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{draft.body}</p>
      {footer && <p className="mt-2 whitespace-pre-line text-xs leading-5 text-neutral-500">{footer}</p>}
      {channel === "linkedin" && purpose === "first_touch" && text.length > 200 && <p className="mt-2 flex items-center gap-1.5 text-xs font-semibold text-warning-text"><CircleAlert size={13} aria-hidden="true" />{text.length} characters: a note holds 200 on a free LinkedIn account (300 on Premium). Shorten it, or send it as a message once they accept.</p>}
    </div>

    {waitsForReel
      ? <p className="flex items-start gap-2 rounded-xl bg-warning-surface px-3.5 py-3 text-xs leading-5 text-warning-text"><CircleAlert size={15} aria-hidden="true" className="mt-0.5 shrink-0" /><span><b>Waits for an approved sample.</b> This venture&apos;s first messages go out only once the lead&apos;s practice reel is attached and you approved it. <button type="button" onClick={onOpenLead} className="font-semibold underline underline-offset-2">Open the lead</button> or see <Link href="/sales/live/samples" className="font-semibold underline underline-offset-2">Samples</Link>.</span></p>
      : waitsForAddress
      ? <p className="flex items-start gap-2 rounded-xl bg-warning-surface px-3.5 py-3 text-xs leading-5 text-warning-text"><CircleAlert size={15} aria-hidden="true" className="mt-0.5 shrink-0" /><span><b>Waits for your postal address.</b> Canada&apos;s law asks every sales message, Instagram and LinkedIn too, for the sender&apos;s postal address and a way to opt out. Add it in <Link href="/sales/live/setup" className="font-semibold underline underline-offset-2">Sales settings</Link> and the line is added here when you copy.</span></p>
      : !profile
        ? <p className="flex items-start gap-2 rounded-xl bg-warning-surface px-3.5 py-3 text-xs leading-5 text-warning-text"><CircleAlert size={15} aria-hidden="true" className="mt-0.5 shrink-0" /><span>No {channel === "linkedin" ? "LinkedIn profile of a person (linkedin.com/in/…)" : "Instagram profile"} is saved on this lead. <button type="button" onClick={onOpenLead} className="font-semibold underline underline-offset-2">Add it on the lead</button>, or copy the text and find them yourself.</span></p>
        : <p className="text-xs leading-5 text-neutral-500">{HOW[channel][purpose]}</p>}

    {count && count.used >= count.cap && !waits && <p className="text-xs font-semibold leading-5 text-warning-text">Today&apos;s {NAME[channel]} limit of {count.cap} is reached: send it tomorrow. Too many messages a day gets accounts limited.</p>}
    <Notice tone="error" message={error} onDismiss={() => setError("")} />

    {!waits && (confirming
      ? <div className="rounded-xl border border-primary-100 bg-primary-50 p-3">
        <p className="text-sm font-semibold text-primary-900">Did it go?</p>
        <p className="mt-0.5 text-xs leading-5 text-primary-800">Mark it sent once it&apos;s out on {NAME[channel]}. Nothing is sent from here.</p>
        <div className="mt-2.5 flex flex-wrap gap-2"><button ref={yes} type="button" disabled={busy} onClick={() => void markSent()} aria-label={`Yes, the message to ${company} is sent`} className={clsx(primaryClass, "max-sm:flex-1")}><ActionLabel busy={busy} busyText="Saving…" idle={<><Check size={16} aria-hidden="true" />Yes, it&apos;s sent</>} /></button><button type="button" onClick={() => setConfirming(false)} className={clsx(secondaryClass, "max-sm:flex-1")}>Not yet</button></div>
      </div>
      : <div className="flex flex-wrap gap-2">
        {profile
          ? <a href={profile} target="_blank" rel="noopener noreferrer" onClick={copyAndOpen} aria-label={`Copy the message and open ${company} on ${NAME[channel]}`} className={clsx(primaryClass, "max-sm:w-full")}><Copy size={15} aria-hidden="true" />Copy and open {NAME[channel]}<ArrowUpRight size={13} aria-hidden="true" /></a>
          : <button type="button" onClick={copyAndOpen} aria-label={`Copy the message to ${company}`} className={clsx(primaryClass, "max-sm:w-full")}><Copy size={15} aria-hidden="true" />Copy the message</button>}
        <button type="button" onClick={() => setConfirming(true)} aria-label={`I sent the message to ${company}`} className={clsx(secondaryClass, "max-sm:w-full")}><Check size={15} aria-hidden="true" />Sent</button>
      </div>)}
  </li>;
}
