// The address check (docs/sales-channels.md section 3e): every email address on a lead says who vouches for it. "seen": the app found it,
// word for word, on the page it came from (or on the lead's own website); "person": a person typed it or confirmed it; "not_found": the app
// read the page and it isn't there (a guess, or an address the page no longer shows); "unreadable": the page couldn't be read (tried again
// later, at most three times). No check yet: Claude or a tool added it and the checker hasn't read the page. The send queue (and so the
// autopilot) only mails a proven address ("seen" or "person"); a person sending from Review is told when it isn't.
//
// The checker runs in the API process next to the lead finder (SALES_FINDER=on, never under tests) and reads pages with the finder's reader:
// robots.txt respected, public addresses only, one page per host every few seconds, never signed in. It looks at a handful of leads a round.
import type { ClientSession } from "mongodb";
import type { AppDb, AppDocument } from "../../db.js";
import { pickPages } from "../finder/extract.js";
import type { Reader } from "../finder/fetch.js";
import { decodeEntities, parseHtml } from "../finder/html.js";

export type CheckState = "seen" | "person" | "worked" | "not_found" | "unreadable";
export type RouteCheck = { state: CheckState; at: Date; url?: string; tries?: number };
type Route = { kind: string; value: string; sourceUrl?: string; check?: RouteCheck } & Record<string, unknown>;

export const CHECK_POLL_MS = 2 * 60_000;
/** Leads looked at per round. */
export const CHECK_BATCH = 5;
/** An unreadable page is tried again after this long, at most UNREADABLE_TRIES times in all. */
export const UNREADABLE_RETRY_MS = 3 * 24 * 3_600_000;
export const UNREADABLE_TRIES = 3;
/** An address not found on its page is looked at once more after this long (the page may have been changed or misread). */
export const NOT_FOUND_RETRY_MS = 14 * 24 * 3_600_000;
/** An email we sent this long ago that never bounced proves the address takes mail. */
export const NO_BOUNCE_AFTER_MS = 2 * 24 * 3_600_000;
/** Stages whose leads are closed: their addresses are never checked. */
const CLOSED_STAGES = ["lost", "disqualified", "won", "cash_collected", "delivery", "retained_referred"];
/** Time for one lead's pages (its source pages and up to four pages of its website). */
export const LEAD_BUDGET_MS = 90_000;

/** A website's home page to read ("acme.in" over https, then http), as the lead finder reads it (runner.ts homesOf; not imported: no cycle). */
function homesOf(website: string): string[] {
  const value = website.trim();
  try {
    if (/^https?:\/\//i.test(value)) { const url = new URL(value); return [`${url.protocol}//${url.host}/`]; }
    const url = new URL(`https://${value}`);
    return [`https://${url.host}/`, `http://${url.host}/`];
  } catch { return []; }
}

/** An address as written, any case: "john+x@acme.com" is not "john@acme.com" (a check never carries over to another address). */
const emailKey = (value: string) => value.trim().toLowerCase();
const routesOf = (lead: unknown): Route[] => { const routes = (lead as { contactRoutes?: unknown } | null | undefined)?.contactRoutes; return Array.isArray(routes) ? (routes as Route[]).filter((route) => route && typeof route.kind === "string" && typeof route.value === "string") : []; };
export const isProven = (check: RouteCheck | undefined) => check?.state === "seen" || check?.state === "person" || check?.state === "worked";

/**
 * The contact routes as they are stored after a write: nobody sets a check by sending one (it is dropped), an email that was already on the
 * lead keeps the check it had (or stays unchecked: saving a lead again is not checking it), and a new email is vouched for by who added
 * it: a person in the app ("person"), the lead finder or the office engine that copied it from the page it names ("seen"); Claude, an
 * import or anything else leaves it unchecked for the checker.
 */
export function stampRoutes<T extends { kind: string; value: string }>(next: readonly T[], before: unknown, who: { via: string; channel: string }, now: Date): T[] {
  const prior = new Map(routesOf(before).filter((route) => route.kind === "email").map((route) => [emailKey(route.value), route.check]));
  return next.map((route) => {
    const { check: _dropped, ...rest } = route as T & { check?: unknown };
    if (rest.kind !== "email") return rest as T;
    const key = emailKey(rest.value);
    if (prior.has(key)) { const kept = prior.get(key); return (kept ? { ...rest, check: kept } : rest) as unknown as T; }
    if (who.via === "app" && (who.channel === "api" || who.channel === "web")) return { ...rest, check: { state: "person", at: now } } as unknown as T;
    const source = (rest as { sourceUrl?: unknown }).sourceUrl;
    if (who.channel === "engine" && who.via !== "claude" && typeof source === "string" && source) return { ...rest, check: { state: "seen", at: now, url: source } } as unknown as T;
    return rest as T;
  });
}

/** The address an email to this lead goes to (its first email route, as the send picks it) and what vouches for it. */
export function emailProof(lead: unknown): { email: string; check?: RouteCheck } | undefined {
  const route = routesOf(lead).find((item) => item.kind === "email" && item.value.trim());
  return route ? { email: route.value.trim(), ...(route.check ? { check: route.check } : {}) } : undefined;
}

const hostLabel = (url: string | undefined) => { try { return url ? new URL(url).hostname.replace(/^www\./, "") : undefined; } catch { return undefined; } };

/** Why the send queue won't mail this lead's address yet, in plain words; undefined when it is proven (or there is none: that's said elsewhere). */
export function unprovenReason(lead: unknown): string | undefined {
  const proof = emailProof(lead);
  if (!proof || isProven(proof.check)) return undefined;
  const where = hostLabel(proof.check?.url);
  if (proof.check?.state === "not_found") return `The app couldn't find ${proof.email} on ${where ?? "the page it came from"}, so it isn't sent automatically: check the address, then press "It's theirs" on the lead or send it yourself`;
  if (proof.check?.state === "unreadable") return `The app couldn't read ${where ?? "the page"} ${proof.email} came from, so it isn't sent automatically yet: press "It's theirs" on the lead if you know it's right`;
  return `The app hasn't checked ${proof.email} against the page it came from yet (it checks a few addresses every couple of minutes, newest leads first): it goes once it's found, or press "It's theirs" on the lead`;
}

/** The address as it appears in a page's HTML: entities, %40, @, "[at]"/"(dot)" spellings and Cloudflare's hidden addresses undone. */
export function pageText(html: string): string {
  const hidden: string[] = [];
  // Cloudflare's email protection: a hex string whose first byte is the key every other byte is XORed with.
  for (const match of html.matchAll(/(?:data-cfemail="|email-protection#)([0-9a-f]{6,400})/gi)) {
    const hex = match[1]!;
    const key = Number.parseInt(hex.slice(0, 2), 16);
    let out = "";
    for (let index = 2; index + 1 < hex.length; index += 2) out += String.fromCharCode(Number.parseInt(hex.slice(index, index + 2), 16) ^ key);
    hidden.push(out);
  }
  const text = decodeEntities(html.slice(0, 3_000_000))
    // Text inside a page's JSON (YouTube's descriptions): "\n", "\u0040" and the like undone, so the address is plain text.
    .replace(/\\u([0-9a-f]{4})/gi, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))).replace(/\\[nrt]/g, " ").replace(/\\\//g, "/")
    .replace(/%40/g, "@")
    // Bounded spaces only: page text comes from anywhere, and an unbounded \s* before a bracket rescans long runs of spaces.
    .replace(/[ \t]{0,3}[[({][ \t]{0,3}at[ \t]{0,3}[\])}][ \t]{0,3}/gi, "@").replace(/[ \t]{0,3}[[({][ \t]{0,3}dot[ \t]{0,3}[\])}][ \t]{0,3}/gi, ".");
  return `${text}\n${hidden.join("\n")}`.toLowerCase();
}

/** Whether the page shows exactly this address (not a longer one that ends with it, like "xvince@…" or "…@owlmortgage.ca.example"). */
export function pageHasAddress(text: string, email: string): boolean {
  const wanted = email.trim().toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![a-z0-9._%+-])${wanted}(?![a-z0-9-]|\\.[a-z0-9])`).test(text);
}

/** Whether a read ended on the host it asked for ("www." and http/https aside): a consent or sign-in wall elsewhere is not the page. */
const sameSite = (a: string, b: string) => { const host = hostLabel(a); return host !== undefined && host === hostLabel(b); };

/**
 * Checks one lead's unchecked (or long-unreadable) email routes: reads each one's source page, then the lead's website (home and up to four
 * of its pages), and records for each address where it was seen, that it wasn't, or that nothing could be read. A redirect to another site
 * (a consent wall) counts as unreadable, never as "not found".
 */
export async function checkLead(db: AppDb, reader: Reader, lead: AppDocument, now: Date, signal: AbortSignal): Promise<{ checked: number; seen: number }> {
  let due = routesOf(lead).filter((route) => route.kind === "email" && needsCheck(route.check, now));
  if (!due.length) return { checked: 0, seen: 0 };
  // An address that already worked needs no page: they wrote to us from it, or an email we sent it days ago never bounced.
  let checked = 0;
  const worked = new Set<string>();
  for (const route of due) {
    if (!(await workedBefore(db, lead, route.value, now))) continue;
    worked.add(route.value);
    if (await saveCheck(db, String(lead._id), route.value, { state: "worked", at: now })) checked++;
  }
  due = due.filter((route) => !worked.has(route.value));
  if (!due.length) return { checked, seen: 0 };
  const texts: { url: string; text: string }[] = [];
  const failedUrls = new Set<string>();
  let readAny = false;
  const read = async (url: string, home = false) => {
    if (signal.aborted || texts.some((item) => item.url === url)) return undefined;
    const result = await reader.read(url, signal, { home });
    if ("failed" in result) { failedUrls.add(url); return undefined; }
    if (!sameSite(result.page.finalUrl, url)) { failedUrls.add(url); return undefined; } // sent to another site (a consent or login wall): nothing read
    readAny = true;
    texts.push({ url: result.page.finalUrl, text: pageText(result.page.html) });
    return result.page;
  };
  try {
    for (const source of [...new Set(due.map((route) => route.sourceUrl).filter((url): url is string => typeof url === "string" && /^https?:\/\//i.test(url)))]) await read(source);
    const missing = () => due.some((route) => !texts.some((item) => pageHasAddress(item.text, route.value)));
    const website = typeof lead.website === "string" ? lead.website : "";
    if (missing() && website) {
      for (const home of homesOf(website)) {
        const page = await read(home, true);
        if (!page) continue;
        for (const url of pickPages(parseHtml(page.html, page.finalUrl), 4)) { if (!missing()) break; await read(url); }
        break;
      }
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  }
  let seen = 0;
  for (const route of due) {
    const found = texts.find((item) => pageHasAddress(item.text, route.value));
    // Out of time before every page was read: nothing but a find is recorded (it is looked at again next round).
    if (!found && signal.aborted) continue;
    const source = typeof route.sourceUrl === "string" && /^https?:\/\//i.test(route.sourceUrl) ? route.sourceUrl : undefined;
    // Its own page couldn't be read (robots.txt, a wall, an error): "not found" elsewhere proves nothing, so it is unreadable.
    const sourceUnread = source !== undefined && failedUrls.has(source);
    const tries = (route.check?.state === "unreadable" || route.check?.state === "not_found" ? route.check.tries ?? 1 : 0) + 1;
    const check: RouteCheck = found ? { state: "seen", at: now, url: found.url }
      : readAny && !sourceUnread ? { state: "not_found", at: now, tries, ...(source ? { url: source } : texts[0] ? { url: texts[0].url } : {}) }
      : { state: "unreadable", at: now, tries, ...(source ? { url: source } : {}) };
    if (await saveCheck(db, String(lead._id), route.value, check)) { checked++; if (found) seen++; }
  }
  return { checked, seen };
}

function needsCheck(check: RouteCheck | undefined, now: Date): boolean {
  if (!check) return true;
  if (check.state === "unreadable") return (check.tries ?? 1) < UNREADABLE_TRIES && new Date(check.at).getTime() <= now.getTime() - UNREADABLE_RETRY_MS;
  if (check.state === "not_found") return (check.tries ?? 1) < 2 && new Date(check.at).getTime() <= now.getTime() - NOT_FOUND_RETRY_MS;
  return false;
}

/** Whether this address already worked for this lead: they wrote to us from it, or an email we sent it two days ago or more never bounced. */
async function workedBefore(db: AppDb, lead: AppDocument, email: string, now: Date): Promise<boolean> {
  const exact = email.trim().toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return Boolean(await db.collection("sales_activities").findOne({
    workspaceId: lead.workspaceId, leadId: String(lead._id), kind: "email",
    $or: [
      { direction: "in", "message.from": { $regex: `(?:^|<)\\s*${exact}\\s*(?:>|$)`, $options: "i" } },
      { direction: "out", "message.to": { $regex: `^\\s*${exact}\\s*$`, $options: "i" }, "message.delivery.state": "sent", "message.delivery.at": { $lte: new Date(now.getTime() - NO_BOUNCE_AFTER_MS) } },
    ],
  }, { projection: { _id: 1 } }));
}

/** Records a check on the route with this exact address, unless a person confirmed it meanwhile. */
export async function saveCheck(db: AppDb, leadId: string, value: string, check: RouteCheck, session?: ClientSession): Promise<boolean> {
  const result = await db.collection("opportunities").updateOne(
    { _id: leadId, deletedAt: null },
    { $set: { "contactRoutes.$[route].check": check } },
    { arrayFilters: [{ "route.kind": "email", "route.value": value, ...(check.state === "person" ? {} : { "route.check.state": { $ne: "person" } }) }], ...(session ? { session } : {}) },
  );
  return result.modifiedCount > 0;
}

/** The leads whose email routes the checker has to look at, oldest change first. */
export function dueFilter(now: Date): Record<string, unknown> {
  return {
    deletedAt: null, doNotContact: { $ne: true }, stage: { $nin: CLOSED_STAGES },
    contactRoutes: { $elemMatch: { kind: "email", $or: [
      { check: { $exists: false } },
      { "check.state": "unreadable", "check.at": { $lte: new Date(now.getTime() - UNREADABLE_RETRY_MS) }, $or: [{ "check.tries": { $exists: false } }, { "check.tries": { $lt: UNREADABLE_TRIES } }] },
      { "check.state": "not_found", "check.at": { $lte: new Date(now.getTime() - NOT_FOUND_RETRY_MS) }, $or: [{ "check.tries": { $exists: false } }, { "check.tries": { $lt: 2 } }] },
    ] } },
  };
}
