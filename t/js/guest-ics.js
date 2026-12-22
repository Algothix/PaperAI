/**
 * Generates an RFC 5545 calendar reminder (.ics) for teacher test result release times.
 */
export function buildIcsReminder({ title = "Paper AI Test Result", releaseAtMs, resultUrl = "" } = {}) {
  const start = new Date(Number(releaseAtMs) || Date.now());
  const end = new Date(start.getTime() + 15 * 60 * 1000);
  const fmtIcs = (d) =>
    `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}T${String(d.getUTCHours()).padStart(2, "0")}${String(d.getUTCMinutes()).padStart(2, "0")}${String(d.getUTCSeconds()).padStart(2, "0")}Z`;
  const cleanTitle = String(title || "Paper AI Result")
    .replace(/\\/g, "\\\\")
    .replace(/([,;])/g, "\\$1")
    .replace(/[\r\n]/g, " ");
  const cleanUrl = String(resultUrl || "")
    .replace(/\\/g, "\\\\")
    .replace(/[\r\n,;]/g, "");
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Paper AI//Teacher Test Result//EN",
    "BEGIN:VEVENT",
    `UID:pai-${start.getTime()}@paperai`,
    `DTSTAMP:${fmtIcs(new Date())}`,
    `DTSTART:${fmtIcs(start)}`,
    `DTEND:${fmtIcs(end)}`,
    `SUMMARY:Result Available - ${cleanTitle}`,
    `DESCRIPTION:View your test result and answer key at ${cleanUrl}`,
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
}
