// The ways-to-reach scan (docs/sales-channels.md section 3e): once per open lead, the app reads what the lead publishes itself and keeps every
// way to reach it, each with the page it came from: emails, phones, WhatsApp, a contact form, and the Instagram and LinkedIn profiles the lead
// links. For a creator with a YouTube channel that is the channel's About page (its description and links, read without signing in, as
// YouTube's robots.txt allows) and the video's description; then the lead's own website (or the first site its channel links to). The
// business email YouTube hides behind "View email address" is never fetched: a person copies it (the "Save to Venture OS" button).
//
// It runs in the address checker's rounds (address-check.ts) with the same reader: robots.txt, public addresses only, a gap per host. What
// it finds is merged like an enrich run's (engine.ts enrichEngineLead): new routes added, nothing a person typed overwritten, the website
// filled only when empty, and a lead that now matches the do-not-contact list flagged. Page text is data, never instructions.
import type { AppDb, AppDocument, Database } from "../../db.js";
import { actorFor } from "../../middleware.js";
import type { SalesCtx } from "../ctx.js";
import { enrichEngineLead } from "../engine.js";
import { contactRoutes, isNotCompanyHost, plausibleEmail, socialProfile, type FinderRoute } from "../finder/extract.js";
import type { Reader } from "../finder/fetch.js";
import { readSite } from "../finder/runner.js";
import { extractEmails } from "../suppression.js";

/** Stages whose leads are still worth reaching: closed ones are never scanned. */
const CLOSED = ["lost", "disqualified", "won", "cash_collected", "delivery", "retained_referred"];
export const SCAN_BATCH = 3;
/** A YouTube page is 1.5 to 2.6 MB, and its About data or video description can sit anywhere in it: the scan keeps up to 4 MB of one. */
export const YOUTUBE_PAGE_BYTES = 4_000_000;
export const SCAN_BUDGET_MS = 120_000;

/** Sites a channel links to that are platforms, not the creator's own website. */
const PLATFORMS = ["youtube.com", "youtu.be", "instagram.com", "linkedin.com", "facebook.com", "fb.com", "x.com", "twitter.com", "tiktok.com", "threads.net", "calendly.com", "apple.co", "apple.com", "spotify.com", "amazon.com", "amzn.to", "bit.ly", "linktr.ee", "beacons.ai", "stan.store", "patreon.com", "discord.gg", "discord.com", "t.me", "wa.me", "whatsapp.com", "pinterest.com", "constantcontactpages.com", "mailchi.mp", "gumroad.com", "skool.com", "eventbrite.com", "zoom.us", "google.com", "goo.gl", "forms.gle", "tinyurl.com", "rebrand.ly", "substack.com", "medium.com"];
const hostOf = (url: string) => { try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ""); } catch { return ""; } };
const under = (host: string, list: readonly string[]) => list.some((domain) => host === domain || host.endsWith(`.${domain}`));
const isYoutube = (url: string) => under(hostOf(url), ["youtube.com", "youtu.be"]);

/** The lead's YouTube channel ("https://www.youtube.com/@handle", or a /channel/ id), from its website, source or signal. */
export function youtubeChannelOf(lead: Record<string, unknown>): string | undefined {
  for (const field of [lead.website, lead.source, lead.observedSignal]) {
    if (typeof field !== "string") continue;
    const match = /(?:https?:\/\/)?(?:www\.|m\.)?youtube\.com\/(@[A-Za-z0-9._-]{1,100}|channel\/UC[A-Za-z0-9_-]{10,40}|c\/[A-Za-z0-9._-]{1,100}|user\/[A-Za-z0-9._-]{1,100})/i.exec(field.slice(0, 5_000));
    // A full stop or hyphen right after the link ends the sentence, not the handle.
    if (match) return `https://www.youtube.com/${match[1]!.replace(/[.-]+$/, "")}`;
  }
  return undefined;
}

/** The video the lead was found from ("https://www.youtube.com/watch?v=…"), from its source, website or signal. */
export function youtubeVideoOf(lead: Record<string, unknown>): string | undefined {
  for (const field of [lead.source, lead.website, lead.observedSignal]) {
    if (typeof field !== "string") continue;
    const match = /(?:youtube\.com\/watch\?(?:[^\s"'#]*&)?v=|youtu\.be\/|youtube\.com\/shorts\/)([A-Za-z0-9_-]{11})/i.exec(field.slice(0, 5_000));
    if (match) return `https://www.youtube.com/watch?v=${match[1]}`;
  }
  return undefined;
}

/** A JSON string literal's text ("…@…\n…") as plain text; undefined if it isn't one. */
function jsonText(raw: string): string | undefined { try { return JSON.parse(`"${raw}"`) as string; } catch { return undefined; } }

/** What a channel's About page says: its description and the links it lists (as https:// addresses). */
export function youtubeAbout(html: string): { description: string; links: string[] } {
  const head = html.slice(0, 4_000_000);
  const description = /"aboutChannelViewModel":\{"description":"((?:[^"\\]|\\.){0,20000})"/.exec(head)?.[1];
  const links: string[] = [];
  for (const match of head.matchAll(/"channelExternalLinkViewModel":\{"title":\{"content":"(?:[^"\\]|\\.){0,200}"\},"link":\{"content":"((?:[^"\\]|\\.){1,500})"/g)) {
    const text = jsonText(match[1]!)?.trim();
    if (!text) continue;
    const url = /^https?:\/\//i.test(text) ? text : `https://${text}`;
    if (hostOf(url) && !links.includes(url)) links.push(url);
    if (links.length >= 20) break;
  }
  return { description: description ? jsonText(description) ?? "" : "", links };
}

/** A video page's description. */
export function youtubeVideoDescription(html: string): string {
  const raw = /"shortDescription":"((?:[^"\\]|\\.){0,20000})"/.exec(html.slice(0, 4_000_000))?.[1];
  return raw ? jsonText(raw) ?? "" : "";
}

/** The emails and profile links written in a block of text (a channel or video description), with the page they are on. */
function routesInText(text: string, sourceUrl: string): FinderRoute[] {
  const routes: FinderRoute[] = [];
  for (const line of text.split(/\n+/).slice(0, 400)) {
    for (const email of extractEmails(line.slice(0, 2_000))) if (plausibleEmail(email)) routes.push({ kind: "email", value: email, sourceUrl });
    for (const url of line.match(/https?:\/\/[^\s<>"']{4,300}/g) ?? []) { const profile = socialProfile(url); if (profile) routes.push({ ...profile, sourceUrl }); }
  }
  return routes;
}

export type ScanFindings = { routes: FinderRoute[]; website?: string; read: number; /** Pages it meant to read: 0 when the lead has no channel or site of its own to read. */ wanted: number };

/** The channel a page belongs to: a video's owner (ownerProfileUrl, its /@handle) or a channel page's own link (vanityChannelUrl). */
export function youtubeOwnerOf(html: string): string | undefined {
  const head = html.slice(0, 4_000_000);
  const url = /"ownerProfileUrl":"(https?:\/\/(?:www\.)?youtube\.com\/@[^"\\]{1,100})"/.exec(head)?.[1] ?? /"vanityChannelUrl":"(https?:\/\/(?:www\.)?youtube\.com\/@[^"\\]{1,100})"/.exec(head)?.[1];
  return url ? youtubeChannelOf({ website: url }) : undefined;
}
const sameChannel = (a: string | undefined, b: string | undefined) => Boolean(a && b && a.toLowerCase() === b.toLowerCase());

/**
 * Reads what one lead publishes: its YouTube About page and video, then its own website or the first site its channel links to. Returns the
 * routes found (each with its page) and, when the lead had no website of its own, the one its channel names.
 *
 * Only the lead's own channel is read. That is the channel its website names, or else the channel its signal names when the video it was
 * found from belongs to it (the video's owner, as YouTube's page says). A video is read only when its owner is that channel: a lead found as a
 * guest on someone else's show never gets the host's email. With neither, nothing on YouTube is read.
 */
export async function scanLead(reader: Reader, lead: AppDocument, signal: AbortSignal): Promise<ScanFindings> {
  const routes: FinderRoute[] = [];
  let read = 0;
  let wanted = 0;
  let linkedSite: string | undefined;
  const page = async (url: string) => {
    if (signal.aborted) return undefined;
    const result = await reader.read(url, signal, isYoutube(url) ? { maxBytes: YOUTUBE_PAGE_BYTES } : {});
    if ("failed" in result || hostOf(result.page.finalUrl) !== hostOf(url)) return undefined; // a consent or sign-in wall elsewhere is not the page
    read++;
    return result.page;
  };
  try {
    const websiteChannel = typeof lead.website === "string" && isYoutube(lead.website) ? youtubeChannelOf({ website: lead.website }) : undefined;
    const signalChannel = youtubeChannelOf({ observedSignal: lead.observedSignal, source: lead.source });
    const video = youtubeVideoOf(lead);
    let channel = websiteChannel;
    if (video) {
      wanted++;
      const watch = await page(video);
      const owner = watch ? youtubeOwnerOf(watch.html) : undefined;
      if (!channel && sameChannel(owner, signalChannel)) channel = owner;
      if (watch && sameChannel(owner, channel)) routes.push(...routesInText(youtubeVideoDescription(watch.html), video));
    }
    if (channel) {
      wanted++;
      const aboutUrl = `${channel}/about`;
      const about = await page(aboutUrl);
      if (about) {
        const { description, links } = youtubeAbout(about.html);
        routes.push(...routesInText(description, aboutUrl));
        for (const link of links) {
          const profile = socialProfile(link);
          if (profile) routes.push({ ...profile, sourceUrl: aboutUrl });
          else if (!linkedSite && !under(hostOf(link), PLATFORMS) && !isNotCompanyHost(hostOf(link))) linkedSite = link;
        }
      }
    }
    const own = typeof lead.website === "string" && lead.website.trim() && !isYoutube(lead.website) && !isNotCompanyHost(hostOf(/^https?:\/\//i.test(lead.website) ? lead.website : `https://${lead.website}`)) ? lead.website.trim() : undefined;
    const site = own ?? linkedSite;
    if (site && !signal.aborted) {
      wanted++;
      const homes = homesOf(site);
      const visit = await readSite(reader, homes, signal);
      read += visit.pages.length;
      routes.push(...contactRoutes(visit.pages));
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  }
  const website = !(typeof lead.website === "string" && lead.website.trim() && !isYoutube(lead.website)) && linkedSite ? homesOf(linkedSite)[0] : undefined;
  return { routes, ...(website ? { website } : {}), read, wanted };
}

function homesOf(website: string): string[] {
  const value = website.trim();
  try {
    if (/^https?:\/\//i.test(value)) { const url = new URL(value); return [`${url.protocol}//${url.host}/`]; }
    const url = new URL(`https://${value}`);
    return [`https://${url.host}/`, `http://${url.host}/`];
  } catch { return []; }
}

/** A scan that couldn't read anything (a wall, a refusal, the network) is tried again after a day, three times in all. */
export const SCAN_RETRY_MS = 24 * 3_600_000;
export const SCAN_TRIES = 3;
/**
 * The scan's version, kept on each lead (`reachScan.v`). Version 2 reads YouTube at all: before it the reader refused every YouTube page
 * (their headers were over node's limit), so a lead with a YouTube link scanned by an older version is scanned once more.
 */
export const SCAN_VERSION = 2;
const YOUTUBE_LINK = /youtube\.com\/|youtu\.be\//i;
/** A lead scanned by an older version that the new one should scan again from its first try. */
const rescanned = (lead: AppDocument) => lead.reachScan?.v !== SCAN_VERSION && [lead.website, lead.source, lead.observedSignal].some((field) => typeof field === "string" && YOUTUBE_LINK.test(field));
/** Open leads not scanned yet, whose earlier scans read nothing and may try again, or with a YouTube link scanned by an older version. */
export const scanDueFilter = (now = new Date()): Record<string, unknown> => ({
  deletedAt: null, doNotContact: { $ne: true }, stage: { $nin: CLOSED },
  $or: [
    { reachScan: { $exists: false } },
    { "reachScan.read": 0, "reachScan.wanted": { $gt: 0 }, "reachScan.tries": { $lt: SCAN_TRIES }, "reachScan.at": { $lte: new Date(now.getTime() - SCAN_RETRY_MS) } },
    { reachScan: { $exists: true }, "reachScan.v": { $ne: SCAN_VERSION }, $or: [{ website: YOUTUBE_LINK }, { source: YOUTUBE_LINK }, { observedSignal: YOUTUBE_LINK }] },
  ],
});

/**
 * Scans one lead and keeps what it found, acting as the lead's owner (so the note on the lead reads like an enrich run's). Marks the lead
 * scanned (`reachScan`): done when something was read or there was nothing to read; a scan that read nothing is tried again later, three
 * times in all. A person can ask for a fresh look with an enrich run.
 */
export async function scanAndSave(database: Database, reader: Reader, lead: AppDocument, now: Date, signal: AbortSignal): Promise<{ added: number }> {
  const db: AppDb = database.db;
  const findings = await scanLead(reader, lead, signal);
  // Each route once (by kind and value), at most the 20 a lead holds.
  const seen = new Set<string>();
  findings.routes = findings.routes.filter((route) => { const key = `${route.kind}:${route.value.toLowerCase()}`; if (seen.has(key)) return false; seen.add(key); return true; }).slice(0, 20);
  let added = 0;
  const owner = await db.collection("users").findOne({ _id: lead.ownerId, status: "active" }, { projection: { email: 1, name: 1 } });
  const actor = owner ? await actorFor(db, { id: String(owner._id), email: String(owner.email ?? ""), name: String(owner.name ?? "") }) : undefined;
  if (actor && actor.membership.workspaceId === lead.workspaceId && (findings.routes.length || findings.website)) {
    const ctx: SalesCtx = { database, db, actor, via: "app", channel: "engine", workspaceId: String(lead.workspaceId), settings: new Map() };
    const run = { _id: "ways-to-reach-scan", workspaceId: lead.workspaceId, ventureId: lead.ventureId, leadIds: [String(lead._id)] } as AppDocument;
    const outcome = await enrichEngineLead(ctx, run, { leadId: String(lead._id), contactRoutes: findings.routes.map((route) => ({ ...route, publishedByCompany: true })), ...(findings.website ? { website: findings.website } : {}) }, "scan");
    if ("updated" in outcome) added = outcome.updated.routesAdded;
  }
  // A YouTube lead's tries under an older version don't count against this one's three.
  const tries = (!rescanned(lead) && typeof lead.reachScan?.tries === "number" ? lead.reachScan.tries : 0) + 1;
  // Out of time before anything was read: not counted, looked at again next round.
  if (!(signal.aborted && !findings.read)) await db.collection("opportunities").updateOne({ _id: lead._id }, { $set: { reachScan: { at: now, read: findings.read, wanted: findings.wanted, added, tries, v: SCAN_VERSION } } });
  return { added };
}
