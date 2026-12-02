"use client";
import { useState } from "react";
import clsx from "clsx";
import type { Lead, Sample, SampleJob, Uploads } from "@venture-studio/contracts";
import { ArrowUpRight, Check, CircleAlert, Play, RotateCcw, Trash } from "@/components/ui/icons";
import { toast } from "@/components/ui/toast";
import { ActionLabel, Notice, primaryClass, secondaryClass } from "@/components/studio/primitives";
import { describeError } from "@/lib/errors";
import { approveLeadSample, removeLeadSample, restoreLeadSample } from "@/lib/sales-api";
import { absoluteDate, safeUrl, timeAgo } from "@/components/sales/sales-ui";

/** What each state means on the lead (docs/sales-samples.md). */
export const SAMPLE_STATE: Record<Sample["state"], { label: string; tone: string }> = {
  to_approve: { label: "Waiting for your OK", tone: "bg-warning-surface text-warning-text" },
  approved: { label: "Approved for sending", tone: "bg-primary-50 text-primary-800" },
  shared: { label: "Sent to them", tone: "bg-neutral-100 text-neutral-700" },
};
/** What the signed-out link check saw. */
export const SAMPLE_CHECK: Record<Sample["check"]["state"], string> = {
  opens: "The link opens for anyone who has it.",
  sign_in: "The link asks for a sign-in. In Drive, share it as \"Anyone with the link\".",
  missing: "Drive says \"not found\" to someone who isn't signed in: share it as \"Anyone with the link\" (or it was deleted).",
  unreadable: "The link couldn't be checked just now. Approving checks it again.",
};

/** Where a sample being made is (docs/sales-samples.md section 7). */
export const STEP_LABEL: Record<NonNullable<SampleJob["step"]>, string> = {
  footage_check: "Checking the footage", footage_ok_wait: "Footage waits for your OK", building: "Reel being built", sendable_wait: "Waits for your Sendable",
};
/** A creator's uploads in one line: "4 videos in the last 30 days · newest “Title”, 3 days ago". */
export function uploadsLine(uploads?: Uploads): string {
  if (!uploads) return "";
  const latest = uploads.latest;
  return `${uploads.last30Days} ${uploads.last30Days === 1 ? "video" : "videos"} in the last 30 days${latest ? ` · newest “${latest.title || "untitled"}”${latest.ago ? `, ${latest.ago}` : ""}` : ""}`;
}

/**
 * The practice sample on a lead: the reel's Drive link, the creator's video it was cut from, what the link check saw, and the person's
 * approval. Approving is a person's decision (the app checks the link once more first); Claude attaches samples through the connector.
 */
export function LeadSample({ lead, canEdit, personName, onChanged, className }: { lead: Lead; canEdit: boolean; personName: (id: string) => string; onChanged: () => void; className?: string }) {
  const [busy, setBusy] = useState<"" | "approve" | "remove">("");
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [error, setError] = useState("");
  const sample = lead.sample;
  if (!sample) return lead.sampleJob || lead.uploads ? <SampleMaking lead={lead} canEdit={canEdit} onChanged={onChanged} className={className} /> : null;
  const state = SAMPLE_STATE[sample.state];
  const link = safeUrl(sample.link);
  const video = safeUrl(sample.video);
  const opens = sample.check.state === "opens";

  async function run(kind: "approve" | "remove") {
    setBusy(kind); setError("");
    try {
      if (kind === "approve") {
        await approveLeadSample(lead.id);
        toast({ title: "Sample approved", body: `${lead.companyName}: its first message can go out, and a reply may carry the link.` });
      } else {
        await removeLeadSample(lead.id);
        toast({ title: "Sample removed", body: `${lead.companyName} has no sample now.` });
        setConfirmRemove(false);
      }
      onChanged();
    } catch (cause) { setError(describeError(cause, kind === "approve" ? "Could not approve the sample. Try again." : "Could not remove the sample. Try again.")); }
    finally { setBusy(""); }
  }

  return <section aria-label="Practice sample" className={clsx("min-w-0 rounded-2xl border border-neutral-100 bg-neutral-50 p-3.5", className)}>
    <div className="flex min-h-6 flex-wrap items-center justify-between gap-2">
      <h3 className="text-[11px] font-semibold uppercase tracking-[.08em] text-neutral-400">Practice sample{sample.version > 1 ? ` · version ${sample.version}` : ""}</h3>
      <span className={clsx("rounded-full px-2.5 py-0.5 text-xs font-semibold", state.tone)}>{state.label}</span>
    </div>
    <div className="mt-2 grid gap-2">
      <div className="flex flex-wrap items-center gap-2">
        {link && <a href={link} target="_blank" rel="noopener noreferrer" className={clsx(secondaryClass, "!min-h-10")}><Play size={14} />Watch the reel<ArrowUpRight size={13} /></a>}
        {video && <a href={video} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-10 items-center gap-1 text-xs font-semibold text-primary-700 hover:underline">Their video<ArrowUpRight size={12} /></a>}
      </div>
      {sample.note && <p className="text-sm leading-5 text-neutral-700 [overflow-wrap:anywhere]">{sample.note}</p>}
      <p className={clsx("flex items-start gap-1.5 text-xs leading-5", opens ? "text-neutral-500" : "font-semibold text-warning-text")}>{!opens && <CircleAlert size={14} className="mt-0.5 shrink-0" />}{SAMPLE_CHECK[sample.check.state]} <span className="font-normal text-neutral-400" title={absoluteDate(sample.check.at)}>Checked {timeAgo(sample.check.at)}.</span></p>
      <p className="text-xs leading-5 text-neutral-500">
        Attached by {sample.attachedVia === "claude" ? "Claude" : personName(sample.attachedBy)} {timeAgo(sample.attachedAt)}
        {sample.approvedBy && sample.approvedAt ? ` · approved by ${personName(sample.approvedBy)} ${timeAgo(sample.approvedAt)}` : ""}
        {sample.sharedAt ? ` · link sent ${timeAgo(sample.sharedAt)}` : ""}
      </p>
      <UploadsLine uploads={lead.uploads} />
      <Notice tone="error" message={error} onDismiss={() => setError("")} />
      {canEdit && <div className="flex flex-wrap items-center gap-2">
        {sample.state === "to_approve" && <button type="button" disabled={busy !== ""} onClick={() => void run("approve")} className={clsx(primaryClass, "!min-h-11 max-sm:w-full")}><ActionLabel busy={busy === "approve"} busyText="Checking the link…" idle={<><Check size={15} />Approve for sending</>} /></button>}
        {confirmRemove
          ? <span className="flex flex-wrap items-center gap-2 text-xs font-semibold text-neutral-700">Remove this sample?
            <button type="button" disabled={busy !== ""} onClick={() => void run("remove")} className={clsx(secondaryClass, "!min-h-10")}><ActionLabel busy={busy === "remove"} busyText="Removing…" idle="Yes, remove it" /></button>
            <button type="button" onClick={() => setConfirmRemove(false)} className="inline-flex min-h-10 items-center px-1 text-xs font-semibold text-neutral-500 hover:underline">Keep it</button>
          </span>
          : <button type="button" disabled={busy !== ""} onClick={() => setConfirmRemove(true)} className="inline-flex min-h-10 items-center gap-1 px-1 text-xs font-semibold text-neutral-500 hover:text-danger-text hover:underline"><Trash size={13} />Remove</button>}
      </div>}
    </div>
  </section>;
}

function UploadsLine({ uploads }: { uploads?: Uploads }) {
  const line = uploadsLine(uploads);
  const video = safeUrl(uploads?.latest?.url);
  if (!line) return null;
  return <p className="text-xs leading-5 text-neutral-500 [overflow-wrap:anywhere]" title={uploads ? `Read from their Videos tab ${absoluteDate(uploads.at)}` : undefined}>
    Uploads: {line}{video && <> · <a href={video} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-0.5 font-semibold text-primary-700 hover:underline">Newest video<ArrowUpRight size={11} aria-hidden="true" /></a></>}
  </p>;
}

/** A lead with no sample yet: the one being made and where it is, why it was dropped (a person can put it back), and the creator's uploads. */
function SampleMaking({ lead, canEdit, onChanged, className }: { lead: Lead; canEdit: boolean; onChanged: () => void; className?: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const job = lead.sampleJob;
  const making = job?.state === "making";
  const dropped = job?.state === "dropped";
  // A lead outside the samples flow (no job) shows only its uploads, not a "practice sample" it was never meant to get.
  const title = job ? "Practice sample" : "Uploads";

  async function restore() {
    setBusy(true); setError("");
    try {
      await restoreLeadSample(lead.id);
      toast({ title: "Back on the list", body: `${lead.companyName} can get a sample again.` });
      onChanged();
    } catch (cause) { setError(describeError(cause, "Could not put it back. Try again.")); }
    finally { setBusy(false); }
  }

  return <section aria-label={title} className={clsx("min-w-0 rounded-2xl border border-neutral-100 bg-neutral-50 p-3.5", className)}>
    <div className="flex min-h-6 flex-wrap items-center justify-between gap-2">
      <h3 className="text-[11px] font-semibold uppercase tracking-[.08em] text-neutral-400">{title}</h3>
      {making && <span className="rounded-full bg-warning-surface px-2.5 py-0.5 text-xs font-semibold text-warning-text">{job?.step ? STEP_LABEL[job.step] : "Being made"}</span>}
      {dropped && <span className="rounded-full bg-neutral-100 px-2.5 py-0.5 text-xs font-semibold text-neutral-700">Dropped</span>}
      {job && !making && !dropped && <span className="rounded-full bg-neutral-100 px-2.5 py-0.5 text-xs font-semibold text-neutral-700">None yet</span>}
    </div>
    <div className="mt-2 grid gap-1.5">
      {(making || dropped) && job?.note && <p className="text-sm leading-5 text-neutral-700 [overflow-wrap:anywhere]">{job.note}</p>}
      {dropped && job?.reason && <p className="text-sm leading-5 text-neutral-700 [overflow-wrap:anywhere]">Why: {job.reason}</p>}
      {making && <p className="text-xs leading-5 text-neutral-500">Started {timeAgo(job?.startedAt)} · last news {timeAgo(job?.updatedAt)}</p>}
      <UploadsLine uploads={lead.uploads} />
      <Notice tone="error" message={error} onDismiss={() => setError("")} />
      {dropped && canEdit && <div><button type="button" disabled={busy} onClick={() => void restore()} className={clsx(secondaryClass, "!min-h-10 max-sm:w-full")}><ActionLabel busy={busy} busyText="Putting back…" idle={<><RotateCcw size={14} aria-hidden="true" />Put back on the samples list</>} /></button></div>}
    </div>
  </section>;
}
