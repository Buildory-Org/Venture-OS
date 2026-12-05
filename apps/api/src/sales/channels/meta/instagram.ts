// Instagram through a venture's professional account (docs/sales-channels.md section 5), in one of three ways the account's settings name:
// Instagram API with Facebook Login (`login: "facebook"`: graph.facebook.com, the access token of the Facebook Page linked to the account),
// Instagram API with Unified Login (`login: "unified"`: graph.facebook.com, a system-user token) or Instagram API with Instagram Login
// (graph.instagram.com, older apps; accounts saved before the choice). The test reads the account behind the token without sending a
// message, then (Facebook and Unified Login) subscribes its messages to the app, which Meta needs before it calls the webhook: Facebook
// Login reads the Page behind the token (/me) and its linked Instagram account and subscribes the Page; Unified Login reads the saved
// account id (and, when the token can't see it, lists the accounts it can) and subscribes the account; Instagram Login reads /me. A send is
// a reply to someone who wrote first, within 24 hours of their last message (the send route checks the window), to their Instagram-scoped
// id: POST /me/messages with the Page token (Facebook Login), else POST /<instagramAccountId>/messages. First messages are never sent by
// the app (Meta's rules): people copy them into the Instagram app and mark them sent.
import type { ChannelAccountTest } from "@venture-studio/contracts";
import type { AppDocument } from "../../../db.js";
import type { ChannelProvider, SendOutcome, SendRequest } from "../provider.js";
import { graphCall, instagramProduct, type MetaProduct, type MetaSecrets } from "./graph.js";
import type { MetaTestResult } from "./whatsapp.js";

const META_ID = /^\d{5,30}$/;
/** Instagram's limit for a text message: 1,000 bytes of UTF-8. */
const MAX_TEXT_BYTES = 1_000;
/** The username lookup runs while Meta waits for the webhook's answer: it gets a short timeout. */
const PROFILE_TIMEOUT_MS = 5_000;

async function testInstagram(account: AppDocument, secrets: Record<string, string>, signal: AbortSignal): Promise<MetaTestResult> {
  const settings = (account.settings ?? {}) as Record<string, unknown>;
  const missing = ["accessToken", "appSecret"].filter((name) => !secrets[name]);
  if (missing.length) {
    const detail = `Save ${missing.map((name) => (name === "accessToken" ? "the access token" : "the app secret")).join(" and ")} again: ${missing.length > 1 ? "they are" : "it is"} missing or can't be read`;
    return { ok: false, message: detail, checks: [{ name: "Token and app secret", ok: false, detail }] };
  }
  const expected = String(settings.instagramAccountId ?? "");
  if (instagramProduct(settings) === "instagram_unified") return testUnified(expected, secrets, signal);
  if (instagramProduct(settings) === "instagram_facebook") return testFacebook(expected, secrets, signal);
  const me = await graphCall<any>("instagram", secrets, "GET", "me", { query: { fields: "user_id,username" }, signal });
  if (!me.ok) return { ok: false, message: `Instagram account: ${me.message}`, checks: [{ name: "Instagram account", ok: false, detail: me.message }] };
  const userId = me.data?.user_id === undefined ? "" : String(me.data.user_id);
  const username = typeof me.data?.username === "string" ? me.data.username : undefined;
  const checks: ChannelAccountTest["checks"] = [];
  if (!userId || userId !== expected) {
    const detail = `This token belongs to ${username ? `@${username}` : "another account"}${userId ? ` (id ${userId})` : ""}, not the Instagram account id saved here${userId ? `: save ${userId} as the account id, or use that account's token` : ""}`;
    checks.push({ name: "Instagram account", ok: false, detail });
  } else checks.push({ name: "Instagram account", ok: true, detail: username ? `@${username}` : `id ${userId}` });
  checks.push({ name: "Webhook signature", ok: true, detail: "The app secret is checked when Meta's first message arrives" });
  const failed = checks.find((check) => !check.ok);
  return {
    ok: !failed, message: failed ? failed.detail ?? "Not connected" : `Connected${username ? `: @${username}` : ""}. Nothing was sent.`, checks,
    ...(username && !failed ? { learned: { username } } : {}),
  };
}

const handle = (username: unknown) => (typeof username === "string" && /^[A-Za-z0-9._]{1,30}$/.test(username) ? username : undefined);

/**
 * A failed check. The card lists each check as "<name>: <detail>", so the detail never repeats the name; the test's one-line message
 * names the check once (`named`), unless the detail is already a whole sentence that says what is wrong.
 */
function failed(checks: ChannelAccountTest["checks"], name: string, detail: string, named = true): MetaTestResult {
  checks.push({ name, ok: false, detail });
  return { ok: false, message: named ? `${name}: ${detail}` : detail, checks };
}

/**
 * Unified Login: the token is a system user's, so /me is not the Instagram account. Read the saved account id directly; only when Meta says
 * the token can't see it (code 100, subcode 33) say which accounts it can see (/me/assigned_instagram_accounts); any other refusal is shown
 * as Meta gave it. Then subscribe the account's messages to this app (idempotent): without it Meta never calls the webhook.
 */
async function testUnified(expected: string, secrets: Record<string, string>, signal: AbortSignal): Promise<MetaTestResult> {
  const product: MetaProduct = "instagram_unified";
  const checks: ChannelAccountTest["checks"] = [];
  const account = META_ID.test(expected) ? await graphCall<any>(product, secrets, "GET", expected, { query: { fields: "id,username" }, signal }) : undefined;
  const seen = account?.ok ? String(account.data?.id ?? "") : "";
  if (account && !account.ok && !(account.code === 100 && account.subcode === 33)) return failed(checks, "Instagram account", account.message);
  if (!account?.ok || seen !== expected) {
    const reachable = await graphCall<any>(product, secrets, "GET", "me/assigned_instagram_accounts", { query: { fields: "id,username" }, signal });
    const found = reachable.ok && Array.isArray(reachable.data?.data)
      ? reachable.data.data.map((item: any) => ({ id: String(item?.id ?? ""), username: handle(item?.username) })).filter((item: { id: string }) => META_ID.test(item.id)).slice(0, 5)
      : [];
    if (found.some((item: { id: string }) => item.id === expected)) return failed(checks, "Instagram account", account && !account.ok ? account.message : "Meta answered for another account: press Test again");
    const named = found.map((item: { id: string; username?: string }) => `${item.username ? `@${item.username} ` : ""}(id ${item.id})`).join(", ");
    if (found.length) return failed(checks, "Instagram account", `This token can't see Instagram account ${expected}. It can see ${named}: save ${found.length > 1 ? "one of those ids" : "that id"} as the Instagram account id, or give this account to the token's configuration in the Meta app`, false);
    if (reachable.ok) return failed(checks, "Instagram account", "This token can't see any Instagram account: in the Meta app's Unified login configuration, add the venture's Instagram account and generate the token again", false);
    return failed(checks, "Instagram account", account && !account.ok ? account.message : reachable.message);
  }
  const username = handle(account.data?.username);
  checks.push({ name: "Instagram account", ok: true, detail: username ? `@${username}` : `id ${expected}` });
  const subscribed = await graphCall<any>(product, secrets, "POST", `${expected}/subscribed_apps`, { query: { subscribed_fields: "messages" }, signal });
  if (!subscribed.ok || subscribed.data?.success !== true) return failed(checks, "Messages to the app", subscribed.ok ? "Meta didn't confirm that this account's messages go to the app: press Test again" : subscribed.message);
  checks.push({ name: "Messages to the app", ok: true, detail: "On: Meta sends this account's messages to the app's webhook" });
  checks.push({ name: "Webhook signature", ok: true, detail: "Meta signs each message with the app secret (App settings > Basic): it is checked when the first one arrives" });
  return { ok: true, message: `Connected${username ? `: @${username}` : ""}. Nothing was sent.`, checks, ...(username ? { learned: { username } } : {}) };
}

/**
 * Facebook Login: the token is the linked Facebook Page's, so /me is the Page. It must be linked to the saved Instagram account; the
 * username is read from the account (best effort). Then the Page must be subscribed to this app: Meta sends a Page's Instagram messages
 * only to apps the Page is subscribed to. Which Instagram fields arrive (messages) is set in the Meta app's webhook settings, not here: a
 * Page's own `messages` field is Messenger's and needs pages_messaging ("(#200) To subscribe to the messages field, one of these
 * permissions is needed: pages_messaging"). So an existing subscription of this app is left as it is, else the Page is subscribed with
 * `feed` (any Page field will do; it needs only pages_manage_metadata).
 */
async function testFacebook(expected: string, secrets: Record<string, string>, signal: AbortSignal): Promise<MetaTestResult> {
  const product: MetaProduct = "instagram_facebook";
  const checks: ChannelAccountTest["checks"] = [];
  const fail = (name: string, detail: string, named = true) => failed(checks, name, detail, named);
  const page = await graphCall<any>(product, secrets, "GET", "me", { query: { fields: "id,name,instagram_business_account" }, signal });
  // A person's own token (or a system user's) is not a Page: Meta answers "(#100) Tried accessing nonexisting field (instagram_business_account)".
  if (!page.ok && page.code === 100 && page.subcode !== 33) return fail("Facebook Page", "This is a person's or system user's access token, not a Facebook Page's: in the Graph API Explorer run me/accounts and paste the access_token of the Page the venture's Instagram is linked to", false);
  if (!page.ok) return fail("Facebook Page", page.message);
  const pageId = String(page.data?.id ?? "");
  const pageName = typeof page.data?.name === "string" ? page.data.name.trim().slice(0, 120) : "";
  const linked = String(page.data?.instagram_business_account?.id ?? "");
  if (!META_ID.test(pageId) || !META_ID.test(linked)) return fail("Facebook Page", "This isn't the access token of a Facebook Page linked to an Instagram account: paste the Page access token of the Facebook Page the venture's Instagram is linked to", false);
  if (linked !== expected) return fail("Facebook Page", `${pageName ? `The Page ${pageName}` : "This Page"} is linked to Instagram account id ${linked}, not ${expected}: save ${linked} as the Instagram account id, or use the token of the Page linked to ${expected}`, false);
  const account = await graphCall<any>(product, secrets, "GET", expected, { query: { fields: "id,username" }, signal });
  const username = account.ok ? handle(account.data?.username) : undefined;
  checks.push({ name: "Instagram account", ok: true, detail: `${username ? `@${username}` : `id ${expected}`}${pageName ? `, linked to the Page ${pageName}` : ""}` });
  // The token's own app, then whether the Page is already subscribed to it (both best effort: when either is unknown, subscribe).
  const app = await graphCall<any>(product, secrets, "GET", "app", { query: { fields: "id,name" }, signal });
  const appId = app.ok ? String(app.data?.id ?? "") : "";
  const appName = app.ok && typeof app.data?.name === "string" ? app.data.name.trim().slice(0, 80) : "";
  const current = META_ID.test(appId) ? await graphCall<any>(product, secrets, "GET", `${pageId}/subscribed_apps`, { query: { fields: "id,name" }, signal }) : undefined;
  const already = Boolean(current?.ok && Array.isArray(current.data?.data) && current.data.data.some((item: any) => String(item?.id ?? "") === appId));
  if (!already) {
    const subscribed = await graphCall<any>(product, secrets, "POST", `${pageId}/subscribed_apps`, { query: { subscribed_fields: "feed" }, signal });
    if (!subscribed.ok || subscribed.data?.success !== true) return fail("Messages to the app", subscribed.ok ? "Meta didn't confirm that the Page is subscribed to the app: press Test again" : subscribed.message);
  }
  checks.push({ name: "Messages to the app", ok: true, detail: `On: the Page is subscribed to ${appName ? `the app ${appName}` : "the app"}. Meta sends its Instagram messages to the webhook set in the app's Instagram webhook settings (subscribe to messages there)` });
  checks.push({ name: "Webhook signature", ok: true, detail: "Meta signs each message with the app secret (App settings > Basic): it is checked when the first one arrives" });
  return { ok: true, message: `Connected${username ? `: @${username}` : ""}. Nothing was sent.`, checks, ...(username ? { learned: { username } } : {}) };
}

async function sendInstagram(request: SendRequest, signal: AbortSignal): Promise<SendOutcome> {
  const { account, secrets } = request;
  const settings = (account.settings ?? {}) as Record<string, unknown>;
  const accountId = String(settings.instagramAccountId ?? "");
  if (!META_ID.test(accountId)) return { state: "failed", error: "This Instagram account has no valid account id: fix it in Sales > Channels" };
  if (!secrets.accessToken) return { state: "failed", error: "This Instagram account's access token can't be read: save it again in Sales > Channels" };
  const recipient = request.to.trim();
  if (!/^\d{5,40}$/.test(recipient)) return { state: "failed", error: "There is no Instagram conversation with this person to answer: they need to write to the venture's account first" };
  if (request.template) return { state: "failed", error: "Instagram has no message templates: answer within 24 hours of their last message, or from the Instagram app" };
  if (!request.body.trim()) return { state: "failed", error: "The message is empty" };
  if (Buffer.byteLength(request.body, "utf8") > MAX_TEXT_BYTES) return { state: "failed", error: "Instagram messages can be at most 1,000 bytes (about 1,000 letters, fewer with emoji or Hindi): shorten it" };
  const product = instagramProduct(settings);
  // Facebook Login sends as the Page (its token is the Page's); the other logins send as the Instagram account.
  const path = product === "instagram_facebook" ? "me/messages" : `${accountId}/messages`;
  const answer = await graphCall<any>(product, secrets, "POST", path, { body: { recipient: { id: recipient }, message: { text: request.body } }, signal });
  if (!answer.ok) return { state: answer.kind, error: answer.message };
  const id = answer.data?.message_id;
  const from = typeof settings.username === "string" && settings.username ? `@${settings.username.replace(/^@/, "")}` : undefined;
  return { state: "sent", ...(typeof id === "string" && id ? { externalId: id } : {}), threadKey: `${String(account._id)}:${recipient}`, to: recipient, ...(from ? { from } : {}) };
}

/**
 * The username and name behind an Instagram-scoped id (allowed once they have written to the account), asked on the host the account's
 * login uses. Undefined when Instagram doesn't say (a block, no consent, a network problem): the message then waits as a new conversation.
 */
export async function instagramProfile(secrets: MetaSecrets, igsid: string, product: MetaProduct = "instagram", signal?: AbortSignal): Promise<{ username?: string; name?: string } | undefined> {
  if (!/^\d{5,40}$/.test(igsid)) return undefined;
  const answer = await graphCall<any>(product, secrets, "GET", igsid, { query: { fields: "username,name" }, signal, timeoutMs: PROFILE_TIMEOUT_MS });
  if (!answer.ok) return undefined;
  const username = typeof answer.data?.username === "string" && /^[A-Za-z0-9._]{1,30}$/.test(answer.data.username) ? answer.data.username : undefined;
  const name = typeof answer.data?.name === "string" && answer.data.name.trim() ? answer.data.name.trim().slice(0, 120) : undefined;
  return username || name ? { ...(username ? { username } : {}), ...(name ? { name } : {}) } : undefined;
}

export const instagramProvider: ChannelProvider = {
  kind: "instagram",
  async test(account, secrets, signal) {
    try { return await testInstagram(account, secrets, signal); } catch { return { ok: false, message: "The Instagram test could not finish: try again", checks: [] }; }
  },
  async send(request, signal) {
    try { return await sendInstagram(request, signal); } catch { return { state: "uncertain", error: "Something broke while sending through Instagram: check the Instagram app before sending again" }; }
  },
};
