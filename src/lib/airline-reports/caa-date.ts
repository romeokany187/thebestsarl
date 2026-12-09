/**
 * Calendar-date source of truth for CAA ticket reports.
 *
 * Flight Date / Date of Issue Local are calendar (and optional wall-clock) values
 * from the uploaded file — never "now", never import time.
 *
 * Stored as UTC midnight (or UTC wall-clock for datetimes) so the civil day
 * cannot shift across timezones.
 */

export function utcCalendarDate(
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0
): Date | null {
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59
  ) {
    return null;
  }
  const d = new Date(Date.UTC(year, month - 1, day, hour, minute, 0, 0));
  if (
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() !== month - 1 ||
    d.getUTCDate() !== day
  ) {
    return null;
  }
  return d;
}

export function calendarDateKey(
  d: Date | string | null | undefined
): string | null {
  const date = d instanceof Date ? d : parseCaaDate(d);
  if (!date) return null;
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/**
 * Inclusive UTC day/month/year range for Prisma DateTime filters.
 * Accepts issueDate/issueMonth (preferred) or legacy flightDate/flightMonth.
 */
export function issueDateRange(params: {
  issueDate?: string | null;
  issueMonth?: string | null;
  issueYear?: string | null;
  flightDate?: string | null;
  flightMonth?: string | null;
  flightYear?: string | null;
}): { gte: Date; lt: Date } | null {
  const day = (params.issueDate || params.flightDate || "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    const [y, m, d] = day.split("-").map(Number);
    const gte = utcCalendarDate(y, m, d);
    const next = utcCalendarDate(y, m, d + 1) ?? nextUtcDay(y, m, d);
    if (!gte || !next) return null;
    return { gte, lt: next };
  }

  const month = (params.issueMonth || params.flightMonth || "").trim();
  if (/^\d{4}-\d{2}$/.test(month)) {
    const [y, m] = month.split("-").map(Number);
    const gte = utcCalendarDate(y, m, 1);
    const lt =
      m === 12 ? utcCalendarDate(y + 1, 1, 1) : utcCalendarDate(y, m + 1, 1);
    if (!gte || !lt) return null;
    return { gte, lt };
  }

  const year = (params.issueYear || params.flightYear || "").trim();
  if (/^\d{4}$/.test(year)) {
    const y = Number(year);
    const gte = utcCalendarDate(y, 1, 1);
    const lt = utcCalendarDate(y + 1, 1, 1);
    if (!gte || !lt) return null;
    return { gte, lt };
  }

  return null;
}

/** @deprecated Use issueDateRange — same logic with legacy param names. */
export function flightDateRange(params: {
  flightDate?: string | null;
  flightMonth?: string | null;
  flightYear?: string | null;
  issueDate?: string | null;
  issueMonth?: string | null;
  issueYear?: string | null;
}): { gte: Date; lt: Date } | null {
  return issueDateRange(params);
}

function nextUtcDay(year: number, month: number, day: number): Date {
  return new Date(Date.UTC(year, month - 1, day + 1, 0, 0, 0, 0));
}

function expandTwoDigitYear(yy: number): number {
  return yy < 100 ? 2000 + yy : yy;
}

/**
 * Parse a CAA / Excel leftover date into a timezone-stable Date.
 *
 * Rules:
 * - 4-digit year with / or -: day/month/year (CAA CSV: 15/08/2026)
 * - 2-digit year (8/4/26): month/day/year — SheetJS US leftover from Excel
 *   unless one side is > 12, which disambiguates D/M vs M/D
 * - ISO YYYY-MM-DD
 * - Excel serial (≈ 20000–80000)
 * - Date objects: civil day from UTC midnight, else local midnight, else local
 */
export function parseCaaDate(
  value: string | Date | number | null | undefined
): Date | null {
  if (value == null || value === "") return null;

  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return dateObjectToUtc(value);
  }

  if (typeof value === "number") {
    return parseExcelSerial(value);
  }

  const s = String(value).trim();
  if (!s) return null;

  const iso = s.match(
    /^(\d{4})-(\d{2})-(\d{2})(?:[T\s](\d{1,2}):(\d{2})(?::\d{2}(?:\.\d+)?)?)?(?:Z)?$/
  );
  if (iso) {
    return utcCalendarDate(
      Number(iso[1]),
      Number(iso[2]),
      Number(iso[3]),
      iso[4] ? Number(iso[4]) : 0,
      iso[5] ? Number(iso[5]) : 0
    );
  }

  const serial = Number(s);
  if (/^\d{5}(?:\.\d+)?$/.test(s) && serial >= 20000 && serial <= 80000) {
    return parseExcelSerial(serial);
  }

  const slash = s.match(
    /^(\d{1,2})[/-](\d{1,2})[/-](\d{2}|\d{4})(?:\s+(\d{1,2}):(\d{2})(?::\d{2})?)?(?:\s*[AaPp][Mm])?$/
  );
  if (!slash) return null;

  const a = Number(slash[1]);
  const b = Number(slash[2]);
  const yearRaw = Number(slash[3]);
  const hour = slash[4] ? Number(slash[4]) : 0;
  const minute = slash[5] ? Number(slash[5]) : 0;
  const twoDigitYear = slash[3].length === 2;
  const year = expandTwoDigitYear(yearRaw);

  let day: number;
  let month: number;
  if (twoDigitYear) {
    if (a > 12 && b <= 12) {
      day = a;
      month = b;
    } else if (a <= 12 && b > 12) {
      month = a;
      day = b;
    } else {
      // Ambiguous 8/4/26 — Excel SheetJS leftover is M/D/YY
      month = a;
      day = b;
    }
  } else {
    day = a;
    month = b;
  }

  return utcCalendarDate(year, month, day, hour, minute);
}

function dateObjectToUtc(d: Date): Date | null {
  const utcMidnight =
    d.getUTCHours() === 0 &&
    d.getUTCMinutes() === 0 &&
    d.getUTCSeconds() === 0 &&
    d.getUTCMilliseconds() === 0;
  if (utcMidnight) {
    return utcCalendarDate(
      d.getUTCFullYear(),
      d.getUTCMonth() + 1,
      d.getUTCDate()
    );
  }
  const localMidnight =
    d.getHours() === 0 &&
    d.getMinutes() === 0 &&
    d.getSeconds() === 0 &&
    d.getMilliseconds() === 0;
  if (localMidnight) {
    return utcCalendarDate(d.getFullYear(), d.getMonth() + 1, d.getDate());
  }
  return utcCalendarDate(
    d.getFullYear(),
    d.getMonth() + 1,
    d.getDate(),
    d.getHours(),
    d.getMinutes()
  );
}

function parseExcelSerial(n: number): Date | null {
  if (!Number.isFinite(n) || n < 20000 || n > 80000) return null;
  const epoch = Date.UTC(1899, 11, 30);
  const ms = Math.round(n * 86400000);
  const d = new Date(epoch + ms);
  if (Number.isNaN(d.getTime())) return null;
  return utcCalendarDate(
    d.getUTCFullYear(),
    d.getUTCMonth() + 1,
    d.getUTCDate(),
    d.getUTCHours(),
    d.getUTCMinutes()
  );
}

/**
 * Format an Excel cell Date as CAA `DD/MM/YYYY` or `DD/MM/YYYY H:mm`.
 * SheetJS may yield UTC midnight (integer serial) or a local Date shifted by TZ /
 * floating-point (e.g. 23:59 previous UTC day).
 */
export function excelValueToCaaDateString(d: Date): string | null {
  if (!(d instanceof Date) || Number.isNaN(d.getTime())) return null;

  const utcMidnight =
    d.getUTCHours() === 0 &&
    d.getUTCMinutes() === 0 &&
    d.getUTCSeconds() === 0;
  if (utcMidnight) {
    const dd = String(d.getUTCDate()).padStart(2, "0");
    const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
    return `${dd}/${mm}/${d.getUTCFullYear()}`;
  }

  const local = new Date(d.getTime() - d.getTimezoneOffset() * 60_000);
  let y = local.getUTCFullYear();
  let month = local.getUTCMonth() + 1;
  let day = local.getUTCDate();
  let hour = local.getUTCHours();
  let minute = local.getUTCMinutes();

  if (hour === 23 && minute >= 50) {
    const next = new Date(Date.UTC(y, month - 1, day + 1));
    y = next.getUTCFullYear();
    month = next.getUTCMonth() + 1;
    day = next.getUTCDate();
    hour = 0;
    minute = 0;
  }

  const dd = String(day).padStart(2, "0");
  const mm = String(month).padStart(2, "0");
  if (hour === 0) {
    return `${dd}/${mm}/${y}`;
  }
  return `${dd}/${mm}/${y} ${hour}:${String(minute).padStart(2, "0")}`;
}

export function formatCalendarDate(
  d: Date | string | null | undefined
): string {
  if (!d) return "—";
  let date: Date;
  if (typeof d === "string") {
    if (/^\d{4}-\d{2}-\d{2}$/.test(d)) {
      date = new Date(`${d}T00:00:00.000Z`);
    } else {
      const parsed = parseCaaDate(d);
      date = parsed ?? new Date(d);
    }
  } else {
    date = d;
  }
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat("fr-FR", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(date);
}
