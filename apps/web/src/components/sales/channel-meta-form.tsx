"use client";
import { useState } from "react";
import clsx from "clsx";
import { channelAccountInputSchema, instagramAccountSettingsSchema, whatsappAccountSettingsSchema, type ChannelAccount, type InstagramLogin } from "@venture-studio/contracts";
import { toast } from "@/components/ui/toast";
import { describeError } from "@/lib/errors";
import { ActionLabel, DetailDrawer, Notice, primaryClass, secondaryClass } from "@/components/studio/primitives";
import { createChannelAccount, updateChannelAccount, type ChannelAccountUpdate } from "@/lib/sales-channels-api";
import { instagramSettingsOf, whatsappSettingsOf } from "./channel-model";
import { firstProblem, hintClass, HowToConnect, labelClass, SecretField, TextField, VentureChoice } from "./channel-form-parts";

// Add or change a venture's WhatsApp Business number or Instagram professional account (Meta). A venture head (of every venture it serves)
// or an admin connects it; everyone selling for those ventures sends through it. Meta's own field names are kept, each with where to find it.

type Kind = "whatsapp" | "instagram";
const LABELS: Record<string, string> = {
  label: "The name for this account", phoneNumberId: "Phone number id", businessAccountId: "WhatsApp Business account id", instagramAccountId: "Instagram account id",
  accessToken: "Access token", appSecret: "App secret", ventureIds: "Ventures",
};
const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((item) => b.includes(item));
/** The three ways a Meta app reaches Instagram. A new account starts on Unified login, the only one new Meta apps show (the others are legacy). */
const LOGINS: { key: InstagramLogin; label: string; hint: string }[] = [
  { key: "unified", label: "Unified login", hint: "New Meta apps: Instagram > API setup with Unified login" },
  { key: "facebook", label: "Facebook login", hint: "Instagram > API setup with Facebook login (legacy): an Instagram account linked to a Facebook Page" },
  { key: "instagram", label: "Instagram login", hint: "Older Meta apps that still show API setup with Instagram login" },
];
const IG_HINTS: Record<InstagramLogin, { id: string; token: string; secret: string }> = {
  facebook: {
    id: "The Instagram account's id (Meta app > Instagram > API setup with Facebook login, or Business settings > Instagram accounts). If it's wrong, Test shows the id the Page is linked to.",
    token: "The access token of the Facebook Page linked to the Instagram account, from the Graph API Explorer (GET me/accounts with an extended user token gives one that doesn't expire).",
    secret: "Meta app > App settings > Basic > App secret. It proves messages really come from Meta.",
  },
  unified: {
    id: "Next to the account under Generate access tokens (API setup with Unified login), or Business settings > Instagram accounts. If it's wrong, Test lists the accounts the token can see.",
    token: "API setup with Unified login > Generate access tokens > Generate token. Meta shows it only once.",
    secret: "Meta app > App settings > Basic > App secret. It proves messages really come from Meta.",
  },
  instagram: {
    id: "Meta app > Instagram > API setup with Instagram login, next to the connected account.",
    token: "The long-lived token generated on the same setup page.",
    secret: "The Instagram app secret on the same setup page. It proves messages really come from Meta.",
  },
};

export function MetaAccountForm({ kind, account, choices, initialVentures, initialDefaults, ventureName, onClose, onSaved }: {
  kind: Kind; account?: ChannelAccount; choices: { id: string; name: string }[]; initialVentures: string[]; initialDefaults: string[]; ventureName: (id: string) => string; onClose: () => void; onSaved: (account: ChannelAccount) => void;
}) {
  const whatsapp = account ? whatsappSettingsOf(account) : null;
  const instagram = account ? instagramSettingsOf(account) : null;
  const noun = kind === "whatsapp" ? "WhatsApp number" : "Instagram account";
  const suggested = (ventureIds: string[]) => ventureIds.length === 1 ? `${ventureName(ventureIds[0]!)} ${kind === "whatsapp" ? "WhatsApp" : "Instagram"}` : kind === "whatsapp" ? "WhatsApp number" : "Instagram account";
  // The starting values are taken once, when the form opens.
  const [initial] = useState(() => ({
    label: account?.label ?? suggested(initialVentures), phoneNumberId: whatsapp?.phoneNumberId ?? "", businessAccountId: whatsapp?.businessAccountId ?? "", instagramAccountId: instagram?.instagramAccountId ?? "",
    // Accounts saved before the choice existed use Instagram login; a new one starts on Unified login.
    login: (instagram?.login ?? (account ? "instagram" : "unified")) as InstagramLogin,
    ventureIds: account?.ventureIds ?? initialVentures, defaultFor: account?.defaultFor ?? initialDefaults,
  }));
  const [form, setForm] = useState(initial);
  const [labelTouched, setLabelTouched] = useState(Boolean(account));
  const [token, setToken] = useState("");
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const set = <K extends keyof typeof form>(key: K, value: (typeof form)[K]) => { setForm((now) => ({ ...now, [key]: value })); if (error) setError(""); };
  const dirty = JSON.stringify(form) !== JSON.stringify(initial) || Boolean(token || secret);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const ids = kind === "whatsapp" ? whatsappAccountSettingsSchema.safeParse({ phoneNumberId: form.phoneNumberId, businessAccountId: form.businessAccountId }) : instagramAccountSettingsSchema.safeParse({ instagramAccountId: form.instagramAccountId, login: form.login });
    if (!ids.success) { setError(firstProblem(ids.error, LABELS)); return; }
    if (!form.ventureIds.length) { setError("Pick at least one venture it is for."); return; }
    const defaults = form.defaultFor.filter((id) => form.ventureIds.includes(id));
    setBusy(true); setError("");
    try {
      let saved: ChannelAccount;
      if (!account) {
        if (!token.trim() || !secret.trim()) { setError(!token.trim() ? "Paste the access token." : "Paste the app secret."); setBusy(false); return; }
        const input = channelAccountInputSchema.safeParse({ kind, label: form.label.trim(), ventureIds: form.ventureIds, defaultFor: defaults, enabled: true, settings: ids.data, secrets: { accessToken: token, appSecret: secret } });
        if (!input.success) { setError(firstProblem(input.error, LABELS)); setBusy(false); return; }
        saved = await createChannelAccount(input.data);
        toast({ title: `${kind === "whatsapp" ? "WhatsApp number" : "Instagram account"} saved`, body: `${saved.label}. Press Test, then paste the webhook details into the Meta app.` });
      } else {
        const change: ChannelAccountUpdate = {};
        if (form.label.trim() !== account.label) change.label = form.label.trim();
        if (!sameSet(form.ventureIds, account.ventureIds)) change.ventureIds = form.ventureIds;
        if (!sameSet(defaults, account.defaultFor)) change.defaultFor = defaults;
        // A changed id makes the number or username Meta reported stale: it comes back with the next test.
        if (kind === "whatsapp" && (form.phoneNumberId.trim() !== whatsapp?.phoneNumberId || form.businessAccountId.trim() !== whatsapp?.businessAccountId)) change.settings = ids.data;
        if (kind === "instagram" && (form.instagramAccountId.trim() !== instagram?.instagramAccountId || form.login !== (instagram?.login ?? "instagram"))) change.settings = ids.data;
        if (token.trim() || secret.trim()) change.secrets = { ...(token.trim() ? { accessToken: token } : {}), ...(secret.trim() ? { appSecret: secret } : {}) };
        if (!Object.keys(change).length) { onClose(); return; }
        saved = await updateChannelAccount(account.id, change);
        toast({ title: `${saved.label} updated`, body: change.settings || change.secrets ? "Test it again: the change needs a new check." : "Saved." });
      }
      setToken(""); setSecret("");
      onSaved(saved);
    } catch (cause) { setError(describeError(cause, "Could not save it. Try again.")); }
    finally { setBusy(false); }
  }

  return <DetailDrawer title={account ? `Edit ${account.label}` : kind === "whatsapp" ? "Add a WhatsApp number" : "Add an Instagram account"} subtitle={kind === "whatsapp" ? "The venture's WhatsApp Business number. Everyone selling for the venture sends through it, to leads who said yes to WhatsApp." : "The venture's professional Instagram account. The app answers people who wrote to it in the last 24 hours."} dirty={dirty} onClose={onClose}>
    <form onSubmit={submit} noValidate className="space-y-5" autoComplete="off">
      <HowToConnect kind={kind} {...(kind === "instagram" ? { login: form.login } : {})} defaultOpen={!account} />
      {kind === "instagram" && <fieldset>
        <legend className={labelClass}>How does your Meta app connect Instagram?</legend>
        <div role="radiogroup" aria-label="How the Meta app connects Instagram" className="grid gap-2">{LOGINS.map((option) => <button key={option.key} type="button" role="radio" aria-checked={form.login === option.key} onClick={() => set("login", option.key)} className={clsx("min-h-12 rounded-xl border px-3 py-2 text-left transition-[background-color,border-color,transform] duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 active:scale-[0.98]", form.login === option.key ? "border-primary-600 bg-primary-50 text-primary-900" : "border-neutral-200 bg-white text-neutral-700 hover:bg-neutral-50")}>
          <span className="block text-[13px] font-semibold leading-5">{option.label}</span><span className="block text-xs leading-5 text-neutral-500">{option.hint}</span>
        </button>)}</div>
      </fieldset>}
      {kind === "whatsapp" ? <div className="grid gap-4 sm:grid-cols-2">
        <TextField id="wa-phone-id" label="Phone number id" inputMode="numeric" autoComplete="off" spellCheck={false} maxLength={30} value={form.phoneNumberId} onChange={(event) => set("phoneNumberId", event.target.value.trim())} hint="Meta app > WhatsApp > API setup, under the phone number. Not the phone number itself." />
        <TextField id="wa-business-id" label="WhatsApp Business account id" inputMode="numeric" autoComplete="off" spellCheck={false} maxLength={30} value={form.businessAccountId} onChange={(event) => set("businessAccountId", event.target.value.trim())} hint="Same page, above the phone number id." />
      </div> : <TextField id="ig-account-id" label="Instagram account id" inputMode="numeric" autoComplete="off" spellCheck={false} maxLength={30} value={form.instagramAccountId} onChange={(event) => set("instagramAccountId", event.target.value.trim())} hint={IG_HINTS[form.login].id} />}
      <SecretField id={`${kind}-token`} label="Access token" saved={account?.secrets.accessToken} value={token} onChange={(value) => { setToken(value); if (error) setError(""); }} hint={kind === "whatsapp" ? "A permanent token from a system user (Business settings > System users > Generate new token)." : IG_HINTS[form.login].token} />
      <SecretField id={`${kind}-secret`} label="App secret" saved={account?.secrets.appSecret} value={secret} onChange={(value) => { setSecret(value); if (error) setError(""); }} hint={kind === "whatsapp" ? "Meta app > App settings > Basic > App secret. It proves messages really come from Meta." : IG_HINTS[form.login].secret} />
      <TextField id={`${kind}-label`} label="Name for this account" maxLength={120} required value={form.label} onChange={(event) => { setLabelTouched(true); set("label", event.target.value); }} hint="Shown to the team when they send and on new conversations." />
      <VentureChoice choices={choices} ventureIds={form.ventureIds} defaultFor={form.defaultFor} noun={noun} onChange={(next) => setForm((now) => ({ ...now, ...next, ...(!labelTouched && !account ? { label: suggested(next.ventureIds) } : {}) }))} />
      <Notice tone="error" message={error} onDismiss={() => setError("")} />
      <div className="flex flex-wrap gap-2"><button disabled={busy} className={primaryClass}><ActionLabel busy={busy} idle={account ? "Save changes" : `Save ${kind === "whatsapp" ? "number" : "account"}`} /></button><button type="button" onClick={onClose} className={secondaryClass}>Cancel</button></div>
      <p className={hintClass}>The token and app secret are stored encrypted and never shown again, not even to admins. The webhook details appear on the card once it is saved.</p>
    </form>
  </DetailDrawer>;
}
