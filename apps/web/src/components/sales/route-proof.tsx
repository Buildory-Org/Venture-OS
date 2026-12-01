"use client";
import { useState } from "react";
import type { ContactRouteView } from "@venture-studio/contracts";
import { Badge } from "@/components/studio/primitives";
import { toast } from "@/components/ui/toast";
import { describeError } from "@/lib/errors";
import { confirmLeadAddress } from "@/lib/sales-api";
import { hostOf } from "./sales-ui";

/**
 * Who vouches for an email address (the API's address check): the app saw it on its page, a person confirmed it, or it isn't proven yet,
 * with an "It's theirs" button for the lead's owner. The send queue (and the autopilot) only mails a proven address.
 */
export function RouteProof({ leadId, route, canConfirm, onConfirmed }: { leadId: string; route: Pick<ContactRouteView, "kind" | "value" | "check">; canConfirm: boolean; onConfirmed?: () => void }) {
  const [busy, setBusy] = useState(false);
  if (route.kind !== "email") return null;
  const check = route.check;
  const where = check?.url ? hostOf(check.url) : "";
  const proven = check?.state === "seen" || check?.state === "person" || check?.state === "worked";
  const label = check?.state === "seen" ? `Seen on ${where || "its page"}`
    : check?.state === "person" ? "Checked by a person"
    : check?.state === "worked" ? "Worked before"
    : check?.state === "not_found" ? `Not found on ${where || "its page"}`
    : check?.state === "unreadable" ? `Couldn't read ${where || "its page"}`
    : "Not checked yet";
  const title = proven ? "The send queue can mail this address."
    : check?.state === "not_found" ? "The app read the page this address came from and it isn't there: it may be a guess. The send queue won't mail it until a person says it's theirs."
    : "The send queue won't mail this address until the app finds it on its page or a person says it's theirs.";
  async function confirm() {
    setBusy(true);
    try { await confirmLeadAddress(leadId, route.value); toast({ title: "Address confirmed", body: route.value }); onConfirmed?.(); }
    catch (cause) { toast({ title: "Couldn't confirm it", body: describeError(cause, "Try again."), tone: "error" }); }
    finally { setBusy(false); }
  }
  return <span className="inline-flex flex-wrap items-center gap-1.5" title={title}>
    <Badge tone={proven ? "green" : check?.state === "not_found" ? "amber" : "neutral"}>{label}</Badge>
    {!proven && canConfirm && <button type="button" disabled={busy} onClick={() => void confirm()} className="inline-flex min-h-8 items-center rounded-md px-1.5 text-[11px] font-semibold text-primary-700 underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 disabled:opacity-60">{busy ? "Saving…" : "It's theirs"}</button>}
  </span>;
}
