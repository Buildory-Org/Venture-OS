"use client";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ArrowUpRight, Bookmark, CircleCheck, Copy, Mail } from "@/components/ui/icons";
import { EmptyState } from "@/components/ui/empty-state";
import { toast } from "@/components/ui/toast";
import { ActionLabel, Field, inputClass, Notice, Panel, PanelHead, primaryClass, secondaryClass } from "@/components/studio/primitives";
import { Select } from "@/components/ui/select";
import { describeError } from "@/lib/errors";
import { getLead, listYoutubeWaiting, updateLead, type YoutubeWaiting } from "@/lib/sales-api";
import { copyText, useSalesLoad } from "@/components/sales/draft-shared";
import { useSalesShell } from "@/components/sales/sales-context";

/** The page a channel URL names, as the lead list writes it ("https://www.youtube.com/@handle"), or "" when it isn't a channel page. */
function channelOf(url: string): string {
  let text = url;
  try { text = decodeURIComponent(url); } catch { /* as written */ }
  const match = /youtube\.com\/(@[^/?#\s]+|channel\/[^/?#\s]+|c\/[^/?#\s]+|user\/[^/?#\s]+)/i.exec(text);
  return match ? `https://www.youtube.com/${match[1]}`.toLowerCase() : "";
}
const PLAIN_EMAIL = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
/** What the bookmark sent in the part after "#": the page's address, up to five email addresses on it, and this browser's key. */
function readHash(hash: string): { url: string; emails: string[]; key: string } {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  return { url: params.get("u") ?? "", emails: (params.get("e") ?? "").split(",").map((item) => item.trim().toLowerCase()).filter((item) => PLAIN_EMAIL.test(item)).slice(0, 5), key: params.get("k") ?? "" };
}
/**
 * A random key kept in this browser and written into the bookmark: a link that carries it came from the person's own button, so the lead
 * and email are filled in; any other link (one someone sent them) fills in nothing. Empty when the browser keeps no storage.
 */
const KEY_NAME = "vso-save-contact-key";
let browserKey: string | undefined;
function keyOfThisBrowser(): string {
  if (browserKey !== undefined) return browserKey;
  try {
    browserKey = window.localStorage.getItem(KEY_NAME) ?? "";
    if (!browserKey) { browserKey = Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) => byte.toString(16).padStart(2, "0")).join(""); window.localStorage.setItem(KEY_NAME, browserKey); }
  } catch { browserKey = ""; }
  return browserKey;
}
const subscribeHash = (change: () => void) => { window.addEventListener("hashchange", change); return () => window.removeEventListener("hashchange", change); };
const noSubscription = () => () => undefined;

/**
 * The button people drag to their bookmarks bar: on a YouTube About page, after "View email address", it opens this page with the page's
 * address and the email addresses it shows in the part after "#", which never reaches a server log. The person picks and saves.
 */
function bookmarkCode(origin: string, key: string): string {
  return `javascript:(()=>{var t=document.body?document.body.innerText:'';var m=t.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}/g)||[];var s=[];m.forEach(function(x){x=x.toLowerCase();if(s.indexOf(x)<0&&s.length<5)s.push(x)});window.open(${JSON.stringify(origin)}+'/sales/live/save-contact#u='+encodeURIComponent(location.href)+'&e='+encodeURIComponent(s.join(','))+'&k='+${JSON.stringify(key)},'_blank')})()`;
}

/** Copy from YouTube (route /sales/live/save-contact): the creators waiting for their email, and the save step the bookmark opens. */
export function SaveContactScreen() {
  const { ventureId, openLead, refresh } = useSalesShell();
  const list = useSalesLoad(`youtube-waiting:${ventureId ?? "all"}`, () => listYoutubeWaiting(ventureId ?? undefined));
  // The part after "#" (what the bookmark sent) until it is saved or cancelled; then the address bar is cleaned so a reload doesn't offer it again.
  const hash = useSyncExternalStore(subscribeHash, () => window.location.hash, () => "");
  const [handled, setHandled] = useState("");
  const from = useMemo(() => (hash && hash !== handled ? readHash(hash) : null), [hash, handled]);
  const [choice, setChoice] = useState<{ leadId?: string; email?: string }>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState<string[]>([]);
  const button = useRef<HTMLAnchorElement>(null);
  const code = useSyncExternalStore(noSubscription, () => bookmarkCode(window.location.origin, keyOfThisBrowser()), () => "");
  // Filled in only for a link from this browser's own button; a link someone sent is checked by the person, field by field.
  const trusted = useSyncExternalStore(noSubscription, () => Boolean(from?.key) && from?.key === keyOfThisBrowser(), () => false);
  const done = () => { setHandled(hash); setChoice({}); window.history.replaceState(null, "", window.location.pathname + window.location.search); };
  // React refuses javascript: links in JSX, so the bookmark's code is set on the element itself.
  useEffect(() => { if (button.current && code) button.current.setAttribute("href", code); }, [code]);

  const waiting = useMemo(() => (list.data ?? []).filter((item) => !saved.includes(item.leadId)), [list.data, saved]);
  const matches = useMemo(() => { const channel = from ? channelOf(from.url) : ""; return channel ? waiting.filter((item) => item.channelUrl.toLowerCase() === channel) : []; }, [from, waiting]);
  const picked = { leadId: choice.leadId ?? (trusted ? matches[0]?.leadId ?? "" : ""), email: choice.email ?? (trusted ? from?.emails[0] ?? "" : "") };

  async function save() {
    const lead = waiting.find((item) => item.leadId === picked.leadId);
    if (!lead) { setError("Pick the lead this email belongs to."); return; }
    if (!PLAIN_EMAIL.test(picked.email)) { setError("Pick the email address to save."); return; }
    setBusy(true); setError("");
    try {
      const current = await getLead(lead.leadId);
      const routes = current.lead.contactRoutes.filter((route) => !(route.kind === "other" && /youtube/i.test(route.value)));
      // A person saves it: the address check counts it as theirs, with YouTube's About page as where it came from.
      await updateLead(lead.leadId, { contactRoutes: [...routes, { kind: "email", value: picked.email, label: "YouTube business email", sourceUrl: lead.aboutUrl, publishedByCompany: true }] });
      toast({ title: "Email saved", body: `${picked.email} on ${lead.companyName}` });
      setSaved([...saved, lead.leadId]); done(); refresh();
    } catch (cause) { setError(describeError(cause, "Couldn't save it. Try again.")); }
    finally { setBusy(false); }
  }

  return <div className="space-y-4">
    {from && <Panel className="space-y-3 p-4 sm:p-5">
      <h2 className="text-sm font-bold text-neutral-900">Save the email from YouTube</h2>
      {!from.emails.length
        ? <p className="text-sm leading-6 text-neutral-600">No email address was showing on that page. On the channel&apos;s About page, click <b>View email address</b> first, then the <b>Save to Venture OS</b> button again. <button type="button" onClick={done} className="font-semibold text-primary-700 underline-offset-2 hover:underline">Close</button></p>
        : <>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Email"><Select className={inputClass} value={picked.email} onChange={(event) => setChoice({ ...choice, email: event.target.value })}>{!trusted && <option value="">Pick the address you saw</option>}{from.emails.map((email) => <option key={email} value={email}>{email}</option>)}</Select></Field>
            <Field label="Lead"><Select className={inputClass} value={picked.leadId} onChange={(event) => setChoice({ ...choice, leadId: event.target.value })}><option value="">{matches.length ? "Pick a lead" : "This channel isn't on the list: pick a lead"}</option>{(matches.length ? matches : waiting).map((item) => <option key={item.leadId} value={item.leadId}>{item.companyName}</option>)}</Select></Field>
          </div>
          {!trusted && <p className="text-xs font-semibold leading-5 text-amber-800">This link didn&apos;t come from your own Save to Venture OS button. Only save an address you saw yourself on their YouTube page.</p>}
          <p className="text-xs leading-5 text-neutral-500">From {from.url ? <span className="[overflow-wrap:anywhere]">{from.url}</span> : "the page you were on"}. It&apos;s saved as checked by you, so the send queue can use it.</p>
          <Notice tone="error" message={error} onDismiss={() => setError("")} />
          <div className="flex flex-wrap gap-2"><button type="button" disabled={busy} onClick={() => void save()} className={primaryClass}><ActionLabel busy={busy} idle="Save to the lead" /></button><button type="button" onClick={done} className={secondaryClass}>Cancel</button></div>
        </>}
    </Panel>}

    <Panel className="space-y-3 p-4 sm:p-5">
      <h2 className="text-sm font-bold text-neutral-900">Add the button once</h2>
      <p className="text-sm leading-6 text-neutral-600">Drag this button to your browser&apos;s bookmarks bar. On a creator&apos;s About page, click <b>View email address</b>, then click the button: this page opens with the email ready to save.</p>
      <div className="flex flex-wrap items-center gap-2">
        <a ref={button} href="#" onClick={(event) => { event.preventDefault(); toast({ title: "Drag it to your bookmarks bar", body: "It works from there, on a YouTube page." }); }} className={primaryClass} draggable><Bookmark size={15} aria-hidden="true" />Save to Venture OS</a>
        <button type="button" onClick={() => void copyText(code, "Copied: make a new bookmark and paste it as its address")} className={secondaryClass}><Copy size={14} aria-hidden="true" />Copy its code</button>
      </div>
      <p className="text-xs leading-5 text-neutral-500">The app never opens the hidden email itself: YouTube only shows it to a signed-in person, and each account can open a few a day.</p>
    </Panel>

    <Panel>
      <PanelHead title={list.data ? `Waiting for an email (${waiting.length})` : "Waiting for an email"} />
      {list.error && !list.data ? <EmptyState variant="error" title="Could not load the list" body={list.error} action={{ label: "Try again", onClick: list.reload }} />
        : !list.data ? <p className="px-5 py-4 text-sm text-neutral-500">Loading…</p>
        : !waiting.length ? <EmptyState variant="card" tone="green" icon={CircleCheck} title="No creator is waiting" body="Every open lead with a YouTube channel has an email, or a way to reach them." />
        : <ul className="divide-y divide-neutral-100">{waiting.map((item: YoutubeWaiting) => <li key={item.leadId} className="flex flex-wrap items-center gap-3 px-4 py-3 sm:px-5">
            <span aria-hidden="true" className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-neutral-100 text-neutral-500"><Mail size={16} /></span>
            <button type="button" onClick={() => openLead(item.leadId)} className="min-w-0 flex-1 basis-48 text-left"><span className="block truncate text-sm font-semibold text-neutral-800 hover:underline">{item.companyName}</span><span className="block truncate text-xs text-neutral-500">{item.contactName || item.channelUrl.replace("https://www.youtube.com/", "")}</span></button>
            <a href={item.aboutUrl} target="_blank" rel="noopener noreferrer" className={secondaryClass}>Open About page<ArrowUpRight size={13} aria-hidden="true" /></a>
          </li>)}</ul>}
    </Panel>
  </div>;
}
