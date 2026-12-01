// Open tracking (docs/sales-channels.md section 3c): off unless a venture switches it on (`trackOpens`). A first message or follow-up by
// email then carries an HTML part with a 1-pixel picture whose address names the draft and the send attempt, signed so nobody can make up
// opens for another draft. Loading it records the open on the draft. Some mail apps load every picture by themselves (Apple Mail, some
// company filters), so an open is a rough sign, never proof.
import { createHmac, timingSafeEqual } from "node:crypto";
import type { AppDb } from "../../db.js";
import type { ChannelEnv } from "./accounts.js";

/** A transparent 1×1 GIF. */
export const PIXEL = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
/** Loads within this long after the send are a mail server's or a filter's, not a person's: not counted. */
export const OPEN_QUIET_MS = 20_000;

const mac = (env: Pick<ChannelEnv, "BETTER_AUTH_SECRET">, body: string) => createHmac("sha256", `${env.BETTER_AUTH_SECRET}:sales-open`).update(body).digest("base64url").slice(0, 22);

/** The picture's address for one send of a draft. */
export function openPixelUrl(env: Pick<ChannelEnv, "BETTER_AUTH_SECRET" | "APP_ORIGIN">, draftId: string, attempt: number): string {
  const body = `${draftId}.${attempt}`;
  return `${env.APP_ORIGIN.replace(/\/$/, "")}/v1/o/${body}.${mac(env, body)}.gif`;
}

/** The draft a picture address names, when its signature is right. */
export function readOpenToken(env: Pick<ChannelEnv, "BETTER_AUTH_SECRET">, token: string): { draftId: string; attempt: number } | undefined {
  const match = /^([A-Za-z0-9_-]{1,128})\.(\d{1,6})\.([A-Za-z0-9_-]{22})(?:\.gif)?$/.exec(token);
  if (!match) return undefined;
  const expected = Buffer.from(mac(env, `${match[1]}.${match[2]}`));
  const given = Buffer.from(match[3]!);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return undefined;
  return { draftId: match[1]!, attempt: Number(match[2]) };
}

/** Loads within this long of the last counted one are the same look (a reload, a mail app fetching it twice): not counted again. */
export const OPEN_REPEAT_MS = 60_000;

/** Records an open on a sent draft (not in its first seconds, not again within a minute): the first, the last and how many. */
export async function recordOpen(db: AppDb, draftId: string, now = new Date()): Promise<boolean> {
  const changed = await db.collection("sales_drafts").updateOne(
    { _id: draftId as never, status: "sent", sentAt: { $lte: new Date(now.getTime() - OPEN_QUIET_MS) }, $or: [{ "opens.last": { $exists: false } }, { "opens.last": { $lte: new Date(now.getTime() - OPEN_REPEAT_MS) } }] },
    { $min: { "opens.first": now }, $max: { "opens.last": now }, $inc: { "opens.count": 1 } },
  );
  return changed.modifiedCount > 0;
}
