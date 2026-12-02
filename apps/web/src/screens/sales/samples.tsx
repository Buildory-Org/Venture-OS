"use client";
import { useMemo, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import type { SampleJobRow, SampleRow, SamplesBoard, WantedSampleRow } from "@venture-studio/contracts";
import { ArrowUpRight, Check, CircleAlert, Mail, Play, RotateCcw, Timer, Video } from "@/components/ui/icons";
import { EmptyState } from "@/components/ui/empty-state";
import { toast } from "@/components/ui/toast";
import { ActionLabel, Notice, Panel, PanelHead, primaryClass, secondaryClass } from "@/components/studio/primitives";
import { describeError } from "@/lib/errors";
import { approveLeadSample, listSamples, restoreLeadSample, samplesBoards } from "@/lib/sales-api";
import { useSalesLoad } from "@/components/sales/draft-shared";
import { Instagram } from "@/components/sales/draft-icons";
import { SAMPLE_CHECK, SAMPLE_STATE, STEP_LABEL, uploadsLine } from "@/components/sales/lead-sample";
import { useSalesShell } from "@/components/sales/sales-context";
import { safeUrl, timeAgo } from "@/components/sales/sales-ui";

const GROUPS: { state: SampleRow["sample"]["state"]; title: string; empty?: string }[] = [
  { state: "to_approve", title: "Waiting for your OK", empty: "Nothing to approve: every attached sample has your OK." },
  { state: "approved", title: "Approved, not sent yet" },
  { state: "shared", title: "Sent to them" },
];

/**
 * Samples (route /sales/live/samples, docs/sales-samples.md): the practice reels attached to open leads, waiting for a person's OK first.
 * Watch one, then approve it for sending (the app checks its Drive link signed out once more). With the venture's "First messages wait for
 * an approved sample" setting, a lead's first message goes out only after that approval.
 */
export function SamplesScreen() {
  const { ventureId, openLead, refresh } = useSalesShell();
  const list = useSalesLoad(`samples:${ventureId ?? "all"}`, () => listSamples(ventureId ?? undefined));
  const boards = useSalesLoad(`samples-board:${ventureId ?? "all"}`, () => samplesBoards(ventureId ?? undefined));
  const [approved, setApproved] = useState<Record<string, true>>({});
  const rows = useMemo(() => (list.data ?? []).map((row) => approved[row.leadId] && row.sample.state === "to_approve" ? { ...row, sample: { ...row.sample, state: "approved" as const } } : row), [list.data, approved]);

  return <div className="space-y-4">
    <Panel className="space-y-2 p-4 sm:p-5">
      <h2 className="text-sm font-bold text-neutral-900">Practice reels, one per creator</h2>
      <p className="text-sm leading-6 text-neutral-600">Claude attaches each finished reel as a Google Drive link. Watch it, then tap <b>Approve for sending</b>. Before your OK, no first message goes to that creator where the venture waits for samples, and no reply carries the link.</p>
      <p className="text-xs leading-5 text-neutral-500">A venture head switches this on per venture in <Link href="/sales/live/setup" className="font-semibold text-primary-700 underline-offset-2 hover:underline">Sales settings</Link>: &quot;First messages wait for an approved sample&quot;.</p>
    </Panel>

    {boards.error && !boards.data ? <Panel><EmptyState variant="error" title="Could not load the samples to make" body={boards.error} action={{ label: "Try again", onClick: boards.reload }} /></Panel>
      : (boards.data ?? []).filter((board) => board.required).map((board) => <BoardPanel key={board.ventureId} board={board} onOpenLead={openLead} onChanged={() => { boards.reload(); refresh(); }} />)}

    {list.error && !list.data ? <Panel><EmptyState variant="error" title="Could not load the samples" body={list.error} action={{ label: "Try again", onClick: list.reload }} /></Panel>
      : !list.data ? <Panel><p className="px-5 py-4 text-sm text-neutral-500">Loading…</p></Panel>
      : !rows.length ? <Panel><EmptyState variant="card" tone="green" icon={Video} title="No samples yet" body="Once Claude attaches a finished reel to a creator's lead, it shows up here for your OK." /></Panel>
      : GROUPS.map((group) => {
        const items = rows.filter((row) => row.sample.state === group.state);
        if (!items.length && !group.empty) return null;
        return <Panel key={group.state}>
          <PanelHead title={`${group.title} (${items.length})`} />
          {items.length ? <ul className="divide-y divide-neutral-100">{items.map((row) => <SampleCard key={row.leadId} row={row} onOpenLead={() => openLead(row.leadId)} onApproved={() => { setApproved((value) => ({ ...value, [row.leadId]: true })); refresh(); }} />)}</ul>
            : <p className="px-5 py-4 text-sm text-neutral-500">{group.empty}</p>}
        </Panel>;
      })}
  </div>;
}

function SampleCard({ row, onOpenLead, onApproved }: { row: SampleRow; onOpenLead: () => void; onApproved: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { sample } = row;
  const link = safeUrl(sample.link);
  const video = safeUrl(sample.video);
  const opens = sample.check.state === "opens";
  const state = SAMPLE_STATE[sample.state];

  async function approve() {
    setBusy(true); setError("");
    try {
      await approveLeadSample(row.leadId);
      toast({ title: "Sample approved", body: `${row.companyName}: its first message can go out, and a reply may carry the link.` });
      onApproved();
    } catch (cause) { setError(describeError(cause, "Could not approve the sample. Try again.")); }
    finally { setBusy(false); }
  }

  return <li className="space-y-2.5 px-4 py-4 sm:px-5">
    <div className="flex items-start gap-3">
      <span aria-hidden="true" className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-neutral-100 text-neutral-600"><Video size={17} /></span>
      <button type="button" onClick={onOpenLead} className="min-w-0 flex-1 rounded-lg text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-600">
        <span className="block truncate text-sm font-semibold text-neutral-900 hover:underline">{row.companyName}</span>
        <span className="block truncate text-xs text-neutral-500">{[row.contactName, row.country, sample.version > 1 ? `version ${sample.version}` : "", `attached ${timeAgo(sample.attachedAt)}`].filter(Boolean).join(" · ")}</span>
      </button>
      <span className={clsx("shrink-0 rounded-full px-2.5 py-0.5 text-xs font-semibold", state.tone)}>{state.label}</span>
    </div>
    {sample.note && <p className="text-sm leading-5 text-neutral-700 [overflow-wrap:anywhere]">{sample.note}</p>}
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-neutral-500">
      <span className="inline-flex items-center gap-1"><Mail size={13} aria-hidden="true" />{row.hasEmail ? "Has an email" : "No email"}</span>
      <span className="inline-flex items-center gap-1"><Instagram size={13} aria-hidden="true" />{row.instagram ? "Has Instagram" : "No Instagram"}</span>
      {video && <a href={video} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-8 items-center gap-1 font-semibold text-primary-700 hover:underline">Their video<ArrowUpRight size={12} aria-hidden="true" /></a>}
    </div>
    {!opens && <p className="flex items-start gap-1.5 text-xs font-semibold leading-5 text-warning-text"><CircleAlert size={14} aria-hidden="true" className="mt-0.5 shrink-0" />{SAMPLE_CHECK[sample.check.state]}</p>}
    {row.doNotContact && <p className="text-xs font-semibold leading-5 text-danger-text">This lead is on the do-not-contact list: nothing goes to it.</p>}
    <Notice tone="error" message={error} onDismiss={() => setError("")} />
    <div className="flex flex-wrap gap-2">
      {link && <a href={link} target="_blank" rel="noopener noreferrer" className={clsx(sample.state === "to_approve" ? secondaryClass : primaryClass, "max-sm:w-full")}><Play size={14} aria-hidden="true" />Watch the reel<ArrowUpRight size={13} aria-hidden="true" /></a>}
      {sample.state === "to_approve" && !row.doNotContact && <button type="button" disabled={busy} onClick={() => void approve()} aria-label={`Approve the sample for ${row.companyName} for sending`} className={clsx(primaryClass, "max-sm:w-full")}><ActionLabel busy={busy} busyText="Checking the link…" idle={<><Check size={15} aria-hidden="true" />Approve for sending</>} /></button>}
    </div>
  </li>;
}

const REACH_LABEL: Record<WantedSampleRow["reach"][number], string> = { email: "Email", instagram: "Instagram", linkedin: "LinkedIn" };

/**
 * One venture's samples to make (docs/sales-samples.md section 7): how many may start this week, the creators that want one (approved for
 * contact, reachable now, uploading steadily), the ones being made and where they are, why other approved leads don't qualify yet, and the
 * dropped ones a person can put back.
 */
function BoardPanel({ board, onOpenLead, onChanged }: { board: SamplesBoard; onOpenLead: (leadId: string) => void; onChanged: () => void }) {
  const { notYet } = board;
  const waiting = [
    notYet.notChecked ? `${notYet.notChecked} waiting for their uploads to be read` : "",
    notYet.notSteady ? `${notYet.notSteady} posting fewer than 2 videos a month` : "",
    notYet.noRoute ? `${notYet.noRoute} with no way to reach them now` : "",
  ].filter(Boolean);
  return <Panel>
    <PanelHead title={`${board.ventureName}: samples to make`} aside={<span className={clsx("rounded-full px-2.5 py-0.5 text-xs font-semibold", board.room ? "bg-primary-50 text-primary-800" : "bg-neutral-100 text-neutral-700")}>{board.startedThisWeek} of {board.perWeek} started this week</span>} />
    <div className="space-y-4 p-4 sm:px-5">
      <p className="text-xs leading-5 text-neutral-500">The engine chat takes the next creator, checks the footage and makes the reel. Your OK on the footage and your Sendable happen in that chat; then Claude attaches the reel here for your approval.</p>
      {board.making.length > 0 && <section aria-label="Being made" className="space-y-2">
        <h3 className="text-[11px] font-semibold uppercase tracking-[.08em] text-neutral-400">Being made ({board.making.length})</h3>
        <ul className="divide-y divide-neutral-100 rounded-xl border border-neutral-100">{board.making.map((row) => <JobItem key={row.leadId} row={row} onOpenLead={() => onOpenLead(row.leadId)} />)}</ul>
      </section>}
      <section aria-label="Next to make" className="space-y-2">
        <h3 className="text-[11px] font-semibold uppercase tracking-[.08em] text-neutral-400">Next to make ({board.wanted.length})</h3>
        {board.wanted.length
          ? <ul className="divide-y divide-neutral-100 rounded-xl border border-neutral-100">{board.wanted.map((row, index) => <WantedItem key={row.leadId} row={row} later={index >= board.room} onOpenLead={() => onOpenLead(row.leadId)} />)}</ul>
          : <p className="text-sm leading-6 text-neutral-500">No creator qualifies right now: a sample is wanted once a lead is approved for contact, can be reached, and uploads at least 2 videos a month.</p>}
        {!board.room && board.wanted.length > 0 && <p className="text-xs leading-5 text-neutral-500">This week&apos;s {board.perWeek} are started: the next can start once one is more than 7 days old, or raise &quot;Samples per week&quot; in <Link href="/sales/live/setup" className="font-semibold text-primary-700 underline-offset-2 hover:underline">Sales settings</Link>.</p>}
      </section>
      {waiting.length > 0 && <p className="text-xs leading-5 text-neutral-500"><b className="font-semibold text-neutral-700">Not ready yet:</b> {waiting.join(", ")}.</p>}
      {board.dropped.length > 0 && <details className="group rounded-xl border border-neutral-100">
        <summary className="flex min-h-11 cursor-pointer items-center px-3 text-xs font-semibold text-neutral-600 hover:text-neutral-900">Dropped ({board.dropped.length})</summary>
        <ul className="divide-y divide-neutral-100 border-t border-neutral-100">{board.dropped.map((row) => <DroppedItem key={row.leadId} row={row} onOpenLead={() => onOpenLead(row.leadId)} onChanged={onChanged} />)}</ul>
      </details>}
    </div>
  </Panel>;
}

function LeadName({ name, detail, onOpenLead }: { name: string; detail: string; onOpenLead: () => void }) {
  return <button type="button" onClick={onOpenLead} className="min-w-0 flex-1 rounded-lg text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-600">
    <span className="block truncate text-sm font-semibold text-neutral-900 hover:underline">{name}</span>
    {detail && <span className="block truncate text-xs text-neutral-500">{detail}</span>}
  </button>;
}

function WantedItem({ row, later, onOpenLead }: { row: WantedSampleRow; later: boolean; onOpenLead: () => void }) {
  const video = safeUrl(row.uploads?.latest?.url);
  const uploads = uploadsLine(row.uploads);
  return <li className={clsx("space-y-1.5 px-3 py-3", later && "opacity-60")}>
    <div className="flex items-start gap-2">
      <LeadName name={row.companyName} detail={[row.contactName, row.country].filter(Boolean).join(" · ")} onOpenLead={onOpenLead} />
      {later && <span className="shrink-0 rounded-full bg-neutral-100 px-2 py-0.5 text-[11px] font-semibold text-neutral-600">After this week&apos;s number</span>}
    </div>
    <div className="flex flex-wrap items-center gap-1.5">{row.reach.map((channel) => <span key={channel} className="rounded-full bg-primary-50 px-2 py-0.5 text-[11px] font-semibold text-primary-800">{REACH_LABEL[channel]}</span>)}</div>
    {uploads && <p className="text-xs leading-5 text-neutral-600 [overflow-wrap:anywhere]">{uploads}{video && <> · <a href={video} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-0.5 font-semibold text-primary-700 hover:underline">Newest video<ArrowUpRight size={11} aria-hidden="true" /></a></>}</p>}
  </li>;
}

/** A sample with no news for 8 hours may be taken over by another chat (sales/samples.ts SAMPLE_STALE_MS). */
const isStale = (updatedAt: string, now = Date.now()) => now - new Date(updatedAt).getTime() > 8 * 3_600_000;

function JobItem({ row, onOpenLead }: { row: SampleJobRow; onOpenLead: () => void }) {
  const { job } = row;
  const stale = isStale(job.updatedAt);
  return <li className="space-y-1 px-3 py-3">
    <div className="flex items-start gap-2">
      <LeadName name={row.companyName} detail={job.startedAt ? `started ${timeAgo(job.startedAt)}` : ""} onOpenLead={onOpenLead} />
      <span className="shrink-0 rounded-full bg-warning-surface px-2 py-0.5 text-[11px] font-semibold text-warning-text">{job.step ? STEP_LABEL[job.step] : "Being made"}</span>
    </div>
    {job.note && <p className="text-xs leading-5 text-neutral-600 [overflow-wrap:anywhere]">{job.note}</p>}
    <p className={clsx("flex items-center gap-1 text-[11px] leading-5", stale ? "font-semibold text-warning-text" : "text-neutral-400")}><Timer size={12} aria-hidden="true" />Last news {timeAgo(job.updatedAt)}{stale ? ": another chat may take it over" : ""}</p>
  </li>;
}

function DroppedItem({ row, onOpenLead, onChanged }: { row: SampleJobRow; onOpenLead: () => void; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function restore() {
    setBusy(true); setError("");
    try {
      await restoreLeadSample(row.leadId);
      toast({ title: "Back on the list", body: `${row.companyName} can get a sample again.` });
      onChanged();
    } catch (cause) { setError(describeError(cause, "Could not put it back. Try again.")); }
    finally { setBusy(false); }
  }
  return <li className="space-y-1.5 px-3 py-3">
    <div className="flex items-start gap-2">
      <LeadName name={row.companyName} detail={row.job.droppedAt ? `dropped ${timeAgo(row.job.droppedAt)}` : ""} onOpenLead={onOpenLead} />
      <button type="button" disabled={busy} onClick={() => void restore()} aria-label={`Put ${row.companyName} back on the samples list`} className={clsx(secondaryClass, "!min-h-9 shrink-0 text-xs")}><ActionLabel busy={busy} busyText="Putting back…" idle={<><RotateCcw size={13} aria-hidden="true" />Put back</>} /></button>
    </div>
    {row.job.reason && <p className="text-xs leading-5 text-neutral-600 [overflow-wrap:anywhere]">{row.job.reason}</p>}
    <Notice tone="error" message={error} onDismiss={() => setError("")} />
  </li>;
}
