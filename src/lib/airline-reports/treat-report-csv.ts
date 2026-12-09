/**
 * Convert a parsed CAA ticket report into a flat treated CSV
 * (voids removed, fee lines summed per passenger). Does not persist anything.
 */

import {
  parseCaaCsv,
  type ParsedPassenger,
  type ParseResult,
} from "@/lib/airline-reports/parse-caa";

/** Output columns in order. Issue date first (ops primary), then flight. */
export const TREATED_REPORT_COLUMNS = [
  "Date of Issue",
  "Flight Date",
  "Passenger Name",
  "Route",
  "PNR",
  "Ticket#",
  "Agent ID",
  "Amount due",
] as const;

export type TreatedReportRow = {
  /** Calendar day only (DD/MM/YYYY), no time. */
  issueDate: string;
  flightDate: string;
  passengerName: string;
  route: string;
  pnr: string;
  /** Ticket numbers joined with " / " (NUMÉRO DU BILLET). */
  ticketNo: string;
  agentId: string;
  amountDue: number;
};

const PREVIEW_MAX_ROWS = 5000;

export type TreatReportResult = {
  parse: ParseResult;
  rows: TreatedReportRow[];
  csv: string;
  voidedRemoved: number;
  totalAmountDue: number;
};

export function treatedRowsToSheet(rows: TreatedReportRow[]): {
  columns: string[];
  rows: string[][];
  truncated: boolean;
} {
  const truncated = rows.length > PREVIEW_MAX_ROWS;
  const slice = truncated ? rows.slice(0, PREVIEW_MAX_ROWS) : rows;
  return {
    columns: [...TREATED_REPORT_COLUMNS],
    rows: slice.map((r) => [
      r.issueDate,
      r.flightDate,
      r.passengerName,
      r.route,
      r.pnr,
      r.ticketNo,
      r.agentId,
      String(r.amountDue ?? ""),
    ]),
    truncated,
  };
}

function formatCaaDay(d: Date | null | undefined): string {
  if (!d || Number.isNaN(d.getTime())) return "";
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  return `${dd}/${mm}/${d.getUTCFullYear()}`;
}

function escapeCsvCell(value: string | number): string {
  const s = String(value);
  if (/[",\n\r;]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function ticketLabel(p: ParsedPassenger): string {
  return (p.ticketNos || []).filter(Boolean).join(" / ");
}

function passengerToRow(p: ParsedPassenger): TreatedReportRow {
  return {
    issueDate: formatCaaDay(p.issueDate),
    flightDate: formatCaaDay(p.flightDate),
    passengerName: p.passengerName,
    route: p.route || "",
    pnr: p.pnr,
    ticketNo: ticketLabel(p),
    agentId: p.agentCode || "",
    amountDue: round2(p.amountDue),
  };
}

function sortRows(a: TreatedReportRow, b: TreatedReportRow): number {
  const byIssue = a.issueDate.localeCompare(b.issueDate);
  if (byIssue !== 0) return byIssue;
  const byFlight = a.flightDate.localeCompare(b.flightDate);
  if (byFlight !== 0) return byFlight;
  const byPnr = a.pnr.localeCompare(b.pnr);
  if (byPnr !== 0) return byPnr;
  return a.passengerName.localeCompare(b.passengerName);
}

export function buildTreatedCsv(rows: TreatedReportRow[]): string {
  const header = TREATED_REPORT_COLUMNS.join(",");
  const body = rows.map((r) =>
    [
      escapeCsvCell(r.issueDate),
      escapeCsvCell(r.flightDate),
      escapeCsvCell(r.passengerName),
      escapeCsvCell(r.route),
      escapeCsvCell(r.pnr),
      escapeCsvCell(r.ticketNo),
      escapeCsvCell(r.agentId),
      escapeCsvCell(r.amountDue),
    ].join(",")
  );
  return [header, ...body].join("\r\n") + (body.length ? "\r\n" : "");
}

/**
 * Parse CAA CSV text, drop voided (net-zero) passengers, emit treated CSV.
 */
export function treatReportCsv(csvText: string): TreatReportResult {
  const parse = parseCaaCsv(csvText);
  const voidedRemoved = parse.passengers.filter(
    (p) => p.status === "VOIDED"
  ).length;
  const rows = parse.passengers
    .filter((p) => p.status === "ACTIVE")
    .map(passengerToRow)
    .sort(sortRows);
  const totalAmountDue = round2(
    rows.reduce((s, r) => s + r.amountDue, 0)
  );
  return {
    parse,
    rows,
    csv: buildTreatedCsv(rows),
    voidedRemoved,
    totalAmountDue,
  };
}

export function treatedDownloadFilename(sourceFilename?: string): string {
  const base = (sourceFilename || "report")
    .replace(/\.[^.]+$/i, "")
    .replace(/[^\w\-]+/g, "_")
    .slice(0, 80);
  return `${base || "report"}_treated.csv`;
}
