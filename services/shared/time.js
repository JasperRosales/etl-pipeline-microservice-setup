// UTC offset helpers shared by the transformer (business date of a sale), the
// reporter (local-day report ranges) and the dashboard summary.
//
// Offsets are fixed strings such as "+08:00" or "Z". The Philippines has no
// daylight saving time, so a fixed offset is exact for Asia/Manila.

"use strict";

const TZ_RE = /^([+-])(\d{2}):(\d{2})$/;
const DAY_NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

// "+08:00" -> 480, "Z" -> 0, invalid -> null.
function parseTz(tz) {
  if (tz === "Z") return 0;
  const m = typeof tz === "string" && TZ_RE.exec(tz);
  if (!m) return null;
  const hours = Number(m[2]);
  const minutes = Number(m[3]);
  if (hours > 14 || minutes > 59) return null;
  return (m[1] === "-" ? -1 : 1) * (hours * 60 + minutes);
}

function formatTz(offsetMinutes) {
  const sign = offsetMinutes < 0 ? "-" : "+";
  const abs = Math.abs(offsetMinutes);
  return `${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}

// Local calendar parts of an ISO instant at a fixed offset (minutes).
function localParts(iso, offsetMinutes) {
  const t = new Date(Date.parse(iso) + offsetMinutes * 60_000);
  return { y: t.getUTCFullYear(), mo: t.getUTCMonth() + 1, d: t.getUTCDate(), h: t.getUTCHours(), dow: t.getUTCDay() };
}

// "2026-10-01T18:30:00.000Z" at +08:00 -> "2026-10-02".
function localDate(iso, offsetMinutes) {
  const p = localParts(iso, offsetMinutes);
  return `${p.y}-${String(p.mo).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`;
}

// Calendar attributes for dim_date, keyed YYYYMMDD. day_of_week is ISO (1 = Monday).
function dateAttributes(ymd) {
  const [y, mo, d] = ymd.split("-").map(Number);
  const jsDow = new Date(Date.UTC(y, mo - 1, d)).getUTCDay(); // 0 = Sunday
  const isoDow = jsDow === 0 ? 7 : jsDow;
  return {
    date_key: y * 10000 + mo * 100 + d,
    full_date: ymd,
    year: y,
    quarter: Math.floor((mo - 1) / 3) + 1,
    month: mo,
    month_name: MONTH_NAMES[mo - 1],
    day: d,
    day_of_week: isoDow,
    day_name: DAY_NAMES[isoDow - 1],
    is_weekend: isoDow >= 6 ? 1 : 0,
  };
}

module.exports = { parseTz, formatTz, localParts, localDate, dateAttributes, DAY_NAMES, MONTH_NAMES };
