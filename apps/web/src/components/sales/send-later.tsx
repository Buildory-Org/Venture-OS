"use client";
import { useId } from "react";
import clsx from "clsx";
import { inputClass } from "@/components/studio/primitives";
import { labelClass } from "./channel-form-parts";

// "Send later" (docs/sales-autopilot.md section 5b): a date and a time in the venture's own time zone. The API reads them in that zone and
// sends no earlier than then, inside working hours, the daily limit and the mailbox's spacing (so it may go a little after the time picked).

export type SendLater = { day: string; time: string };
const DEFAULT_ZONE = "Asia/Kolkata";

/** "YYYY-MM-DD" for an instant in a time zone. */
function dayIn(instant: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(instant);
}
/** The first pick: tomorrow (in the venture's zone) at 10:00, when the working day starts. */
export function defaultSendLater(timeZone = DEFAULT_ZONE, now = new Date()): SendLater {
  return { day: dayIn(new Date(now.getTime() + 24 * 60 * 60_000), timeZone), time: "10:00" };
}
/** What the API takes: "YYYY-MM-DDTHH:mm" in the venture's time zone, or "" while either half is missing. */
export const sendAtOf = (value: SendLater): string => (value.day && /^\d{2}:\d{2}$/.test(value.time) ? `${value.day}T${value.time}` : "");
/** "India time" for Asia/Kolkata, else the zone's own name. */
export function zoneWords(timeZone = DEFAULT_ZONE): string {
  if (timeZone === "Asia/Kolkata" || timeZone === "Asia/Calcutta") return "India time";
  return `${timeZone.replace(/_/g, " ").split("/").pop()} time`;
}

/** The date and time boxes, with one line on what happens. `timeZone`: the venture's (more than one venture: each its own). `narrow`: one under the other (the list's batch bar). */
export function SendLaterFields({ value, onChange, timeZone, several = false, narrow = false, className }: { value: SendLater; onChange: (value: SendLater) => void; timeZone?: string | undefined; several?: boolean; narrow?: boolean; className?: string }) {
  const id = useId();
  const zone = timeZone ?? DEFAULT_ZONE;
  const today = dayIn(new Date(), zone);
  return <div className={clsx("space-y-2", className)}>
    <div className={clsx("grid max-w-sm gap-2", narrow ? "grid-cols-1" : "grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]")}>
      <div><label htmlFor={`${id}-day`} className={labelClass}>Day</label><input id={`${id}-day`} type="date" required min={today} value={value.day} onChange={(event) => onChange({ ...value, day: event.target.value })} className={clsx(inputClass, "!min-h-10")} /></div>
      <div><label htmlFor={`${id}-time`} className={labelClass}>Time ({several ? "each venture's" : zoneWords(zone)})</label><input id={`${id}-time`} type="time" required step={300} value={value.time} onChange={(event) => onChange({ ...value, time: event.target.value })} className={clsx(inputClass, "!min-h-10")} /></div>
    </div>
    <p className="text-xs leading-5 text-neutral-500">It goes no earlier than this. Outside working hours (10 am to 7 pm on working days) it waits for the next working morning, and the daily limit and the spacing between emails still apply.</p>
  </div>;
}
