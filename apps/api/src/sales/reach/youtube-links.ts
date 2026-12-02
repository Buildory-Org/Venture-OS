// A lead's YouTube channel and video, read from the links on it (its website, source or signal). Pure text work, shared by the
// ways-to-reach scan (scan.ts), the duplicate check (engine.ts) and the routes.

/** The lead's YouTube channel ("https://www.youtube.com/@handle", or a /channel/ id), from its website, source or signal. */
export function youtubeChannelOf(lead: Record<string, unknown>): string | undefined {
  for (const field of [lead.website, lead.source, lead.observedSignal]) {
    if (typeof field !== "string") continue;
    // A handle may hold letters of any script (or their %-encoded bytes in a link): "@caféchannel" is not "@caf".
    const match = /(?:https?:\/\/)?(?:www\.|m\.)?youtube\.com\/(@(?:[\p{L}\p{N}\p{M}._-]|%[0-9A-Fa-f]{2}){1,100}|channel\/UC[A-Za-z0-9_-]{10,40}|c\/[A-Za-z0-9._-]{1,100}|user\/[A-Za-z0-9._-]{1,100})/iu.exec(field.slice(0, 5_000));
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

/** A channel link's path as a match key ("@jimmyburgess", "channel/uc…"): %-encoded letters decoded, lowercased. */
export function channelKey(channel: string): string {
  const path = channel.replace(/^https:\/\/www\.youtube\.com\//, "");
  try { return decodeURIComponent(path).toLowerCase(); } catch { return path.toLowerCase(); }
}
/**
 * A lead website that is this channel: the whole address ("youtube.com/@handle", any of its pages), never another channel whose handle
 * starts the same, and never a mention of it inside other text (a collaboration named in someone's signal is not that creator).
 */
export function channelWebsitePattern(channel: string): RegExp {
  const path = channelKey(channel).replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  return new RegExp(`^(?:https?:\\/\\/)?(?:www\\.|m\\.)?youtube\\.com\\/${path}(?:[/?#].*)?$`, "i");
}

/** A lead website on YouTube (a channel, a video), not a company's own site. */
export const YOUTUBE_SITE = /^(?:https?:\/\/)?(?:[a-z0-9-]+\.)*(?:youtube\.com|youtu\.be)(?:[/?#:]|$)/i;

/** One video on a channel's Videos tab: its id, title, how long ago it went up as YouTube words it, and its length. */
export type ChannelVideo = { id: string; title: string; ago: string; length: string; days: number | undefined };
const AGO = /(\d+)\s+(second|minute|hour|day|week|month|year)s?\s+ago/i;
const UNIT_DAYS: Record<string, number> = { second: 0, minute: 0, hour: 0, day: 1, week: 7, month: 30, year: 365 };
/** Days since an upload from YouTube's words ("3 days ago", "Streamed 2 weeks ago", "1 month ago"): at least that many; undefined when unclear. */
export function daysAgo(words: string): number | undefined {
  const match = AGO.exec(words);
  return match ? Number(match[1]) * UNIT_DAYS[match[2]!.toLowerCase()]! : undefined;
}
/** A JSON string literal's text, or "" when it isn't one. */
const jsonText = (raw: string) => { try { return JSON.parse(`"${raw}"`) as string; } catch { return ""; } };

/**
 * The videos a channel's Videos tab lists (newest first, about 30, read signed out as YouTube's robots.txt allows): each item's id, title,
 * age and length. Shorts and live streams have their own tabs, so they don't count here. Page text is data, never instructions.
 */
export function channelVideos(html: string): ChannelVideo[] {
  const videos: ChannelVideo[] = [];
  const parts = html.slice(0, 4_000_000).split('"lockupViewModel":{').slice(1, 61);
  for (const part of parts) {
    const item = part.slice(0, 30_000);
    if (!/"contentType":"LOCKUP_CONTENT_TYPE_VIDEO"/.test(item)) continue;
    const id = /"contentId":"([A-Za-z0-9_-]{11})"/.exec(item)?.[1];
    if (!id || videos.some((video) => video.id === id)) continue;
    const title = jsonText(/"lockupMetadataViewModel":\{"title":\{"content":"((?:[^"\\]|\\.){0,400})"/.exec(item)?.[1] ?? "").trim();
    // The age is in the item's metadata rows, after its title: a title that says "3 days ago" is not the age.
    const rows = item.indexOf('"metadataRows"');
    const meta = rows >= 0 ? item.slice(rows) : "";
    const ago = /"accessibilityLabel":"([^"\\]{0,80}\bago)"/.exec(meta)?.[1] ?? /"content":"([^"\\]{0,80}\bago)"/.exec(meta)?.[1] ?? "";
    const length = /"thumbnailBadgeViewModel":\{[^{}]{0,300}?"text":"(\d{1,2}(?::\d{2}){1,2})"/.exec(item)?.[1] ?? "";
    videos.push({ id, title, ago, length, days: daysAgo(ago) });
  }
  return videos;
}

/**
 * What the Videos tab says about a creator's uploads: how many in the last 30 days, among how many listed, and the newest one that is out
 * (an upcoming premiere has no age yet, so it isn't the video a sample is cut from).
 */
export function uploadsFrom(videos: readonly ChannelVideo[], channel: string, at: Date) {
  const newest = videos.find((video) => video.days !== undefined);
  return {
    last30Days: videos.filter((video) => video.days !== undefined && video.days < 30).length, seen: videos.length, channel,
    ...(newest ? { latest: { url: `https://www.youtube.com/watch?v=${newest.id}`, title: newest.title.slice(0, 300), ago: newest.ago, length: newest.length } } : {}),
    at,
  };
}
