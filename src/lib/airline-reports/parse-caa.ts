/**
 * CAA airline CSV parser & grouper.
 * Groups fee rows into one passenger account; nests CH/IN under responsible adult by PNR.
 */

import { calendarDateKey, parseCaaDate } from "@/lib/airline-reports/caa-date";
import { accountTotalsFromCharges } from "@/lib/airline-reports/charge-fingerprint";

export { parseCaaDate } from "@/lib/airline-reports/caa-date";

export type PassengerType = "ADULT" | "CH" | "IN";

export interface RawCsvRow {
  passengerName: string;
  pnr: string;
  route: string;
  classCode: string;
  ticketNo: string;
  issueDateLocal: string;
  flightNo: string;
  flightDate: string;
  status: string;
  faceValue: number;
  totalTax: number;
  netFare: number;
  agentId: string;
  [key: string]: string | number;
}

export interface ParsedChargeLine {
  statusCode: string;
  ticketNo: string;
  faceValue: number;
  netFare: number;
  totalTax: number;
  agentCode: string;
  issueDate: Date | null;
  flightNo: string;
  flightDate: Date | null;
  route: string;
  classCode: string;
  raw: Record<string, string>;
}

export interface ParsedPassenger {
  pnr: string;
  passengerName: string;
  nameKey: string;
  passengerType: PassengerType;
  ageCode: string | null;
  route: string | null;
  flightNo: string | null;
  flightDate: Date | null;
  issueDate: Date | null;
  classCode: string | null;
  agentCode: string | null;
  ticketNos: string[];
  amountDue: number;
  status: "ACTIVE" | "VOIDED" | "HOLD" | "REFUNDED";
  charges: ParsedChargeLine[];
}

export interface ParsedBookingGroup {
  pnr: string;
  route: string | null;
  flightDate: Date | null;
  issueDate: Date | null;
  groupTotal: number;
  isVoided: boolean;
  responsibleNameKey: string | null;
  members: ParsedPassenger[];
}

export interface ParseResult {
  skippedRows: number;
  rawRowCount: number;
  passengers: ParsedPassenger[];
  groups: ParsedBookingGroup[];
  totalNetFare: number;
  agentCodes: string[];
  suggestedYear: number | null;
  suggestedMonth: number | null;
  /** Sorted unique civil days from Date of Issue Local (YYYY-MM-DD). */
  issueDays: string[];
  periodStart: string | null;
  periodEnd: string | null;
  missingRequiredColumns: boolean;
  warnings: string[];
}

const NAME_SUFFIX_RE = /\.(CH|IN)(\d*)$/i;

function parseNum(v: string | undefined | null): number {
  if (v == null || v === "") return 0;
  const n = parseFloat(String(v).replace(/,/g, "").trim());
  return Number.isFinite(n) ? n : 0;
}

export function normalizeNameKey(name: string): string {
  return name.replace(NAME_SUFFIX_RE, "").trim().toUpperCase();
}

export function detectPassengerType(
  name: string
): { type: PassengerType; ageCode: string | null } {
  const m = name.match(NAME_SUFFIX_RE);
  if (!m) return { type: "ADULT", ageCode: null };
  const kind = m[1].toUpperCase() as "CH" | "IN";
  return { type: kind, ageCode: m[2] || null };
}

export function normalizeStatus(status: string): string {
  return String(status || "").trim().toUpperCase();
}

function isValidPnr(pnr: string): boolean {
  const p = (pnr || "").trim();
  if (!p) return false;
  if (/^TOTALS/i.test(p)) return false;
  return /^[A-Z0-9]{5,8}$/i.test(p);
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function normalizeTicketKey(ticketNo: string | null | undefined): string {
  return String(ticketNo || "")
    .replace(/\s+/g, "")
    .replace(/\/\d+$/, "")
    .toUpperCase();
}

/**
 * Account header from the latest surviving ETKT (ticket# not net-voided).
 * Issue → VOID same doc → reissue ETKT keeps the new flight/issue dates.
 */
function pickSurvivingEtktHeader(charges: ParsedChargeLine[]): {
  route: string | null;
  flightNo: string | null;
  flightDate: Date | null;
  issueDate: Date | null;
  classCode: string | null;
  agentCode: string | null;
} {
  const netByTicket = new Map<string, number>();
  for (const c of charges) {
    const key = normalizeTicketKey(c.ticketNo);
    if (!key) continue;
    netByTicket.set(key, round2((netByTicket.get(key) || 0) + Number(c.netFare || 0)));
  }
  const voidedTickets = new Set<string>();
  for (const [key, net] of netByTicket) {
    if (Math.abs(net) < 0.005) voidedTickets.add(key);
  }

  let best: ParsedChargeLine | null = null;
  let bestIssue = -1;
  for (const c of charges) {
    if (String(c.statusCode || "").toUpperCase() !== "ETKT") continue;
    if (Number(c.netFare || 0) <= 0) continue;
    const key = normalizeTicketKey(c.ticketNo);
    if (key && voidedTickets.has(key)) continue;
    const t = c.issueDate?.getTime() ?? 0;
    if (!best || t >= bestIssue) {
      best = c;
      bestIssue = t;
    }
  }
  if (!best) {
    return {
      route: null,
      flightNo: null,
      flightDate: null,
      issueDate: null,
      classCode: null,
      agentCode: null,
    };
  }
  return {
    route: best.route || null,
    flightNo: best.flightNo || null,
    flightDate: best.flightDate,
    issueDate: best.issueDate,
    classCode: best.classCode || null,
    agentCode: best.agentCode || null,
  };
}

type Acc = {
  nameKey: string;
  pnr: string;
  displayName: string;
  type: PassengerType;
  ageCode: string | null;
  route: string | null;
  flightNo: string | null;
  flightDate: Date | null;
  issueDate: Date | null;
  classCode: string | null;
  agentCode: string | null;
  ticketSet: Set<string>;
  netSum: number;
  charges: ParsedChargeLine[];
};

/**
 * Parse CAA CSV text into grouped passenger accounts and booking groups.
 */
export function parseCaaCsv(csvText: string): ParseResult {
  const warnings: string[] = [];
  const lines = csvText.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines.length < 2) {
    return emptyParse(["Le fichier semble vide"]);
  }

  const headerLine = lines[0];
  const delimiter = detectCsvDelimiter(headerLine);
  const headers = splitCsvLine(headerLine, delimiter).map((h) => h.trim());
  const col = (...names: string[]) => {
    for (const name of names) {
      const i = headers.findIndex(
        (h) => h.toLowerCase() === name.toLowerCase()
      );
      if (i >= 0) return i;
    }
    return -1;
  };

  // Raw CAA uses Net Fare / Date of Issue Local / Status.
  // Treated CAA (from Traitement) uses Amount due / Date of Issue and has no Status.
  const idx = {
    name: col("Passenger Name"),
    pnr: col("PNR"),
    route: col("Route"),
    classCode: col("Class"),
    ticket: col("Ticket#"),
    issue: col("Date of Issue Local", "Date of Issue"),
    flightNo: col("Flt#"),
    flightDate: col("Flight Date"),
    status: col("Status"),
    face: col("Face-Value"),
    tax: col("Total Tax"),
    net: col("Net Fare", "Amount due"),
    agent: col("Agent ID"),
  };
  const treatedFlatFormat = idx.status < 0 && col("Amount due") >= 0;

  const missingRequiredColumns =
    idx.name < 0 || idx.pnr < 0 || idx.net < 0;
  if (missingRequiredColumns) {
    warnings.push(
      "Colonnes requises manquantes (Passenger Name, PNR, Net Fare ou Amount due)"
    );
  }

  const accounts = new Map<string, Acc>();
  let skippedRows = 0;
  let rawRowCount = 0;
  const issueDates: Date[] = [];

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line || !line.trim()) continue;
    const cells = splitCsvLine(line, delimiter);
    const get = (j: number) => (j >= 0 && j < cells.length ? cells[j].trim() : "");

    const passengerName = get(idx.name);
    const pnr = get(idx.pnr);
    const statusRaw = get(idx.status);

    if (/^TOTALS/i.test(passengerName) || !isValidPnr(pnr)) {
      skippedRows++;
      continue;
    }

    rawRowCount++;
    // Treated flat rows are already active billed amounts — default to ETKT.
    const status =
      normalizeStatus(statusRaw) || (treatedFlatFormat ? "ETKT" : "");
    const netFare = parseNum(get(idx.net));
    const faceValue = parseNum(get(idx.face));
    const totalTax = parseNum(get(idx.tax));
    const ticketNo = get(idx.ticket);
    const agentCode = get(idx.agent);
    const route = get(idx.route);
    const flightNo = get(idx.flightNo);
    const classCode = get(idx.classCode);
    const issueDate = parseCaaDate(get(idx.issue));
    const flightDate = parseCaaDate(get(idx.flightDate));
    if (issueDate) issueDates.push(issueDate);

    const nameKey = normalizeNameKey(passengerName);
    const { type, ageCode } = detectPassengerType(passengerName);
    const key = `${pnr.toUpperCase()}::${nameKey}`;

    let acc = accounts.get(key);
    if (!acc) {
      acc = {
        nameKey,
        pnr: pnr.toUpperCase(),
        displayName: passengerName.replace(NAME_SUFFIX_RE, ""),
        type: "ADULT",
        ageCode: null,
        route: route || null,
        flightNo: flightNo || null,
        flightDate,
        issueDate,
        classCode: classCode || null,
        agentCode: agentCode || null,
        ticketSet: new Set(),
        netSum: 0,
        charges: [],
      };
      accounts.set(key, acc);
    }

    // Prefer type from CH/IN-tagged rows (usually ETKT)
    if (type !== "ADULT") {
      acc.type = type;
      acc.ageCode = ageCode;
      acc.displayName = passengerName.replace(NAME_SUFFIX_RE, "");
    }

    // Prefer ETKT agent when present; flight/route finalized after void cycle.
    if (status === "ETKT" || !acc.agentCode) {
      if (agentCode) acc.agentCode = agentCode;
    }
    if (!acc.issueDate && issueDate) acc.issueDate = issueDate;
    if (!acc.flightDate && flightDate) acc.flightDate = flightDate;
    if (!acc.route && route) acc.route = route;
    if (!acc.flightNo && flightNo) acc.flightNo = flightNo;
    if (!acc.classCode && classCode) acc.classCode = classCode;

    if (ticketNo) acc.ticketSet.add(ticketNo);
    acc.netSum = round2(acc.netSum + netFare);

    const raw: Record<string, string> = {};
    headers.forEach((h, hi) => {
      if (h) raw[h] = cells[hi] ?? "";
    });

    acc.charges.push({
      statusCode: status || "UNKNOWN",
      ticketNo,
      faceValue,
      netFare,
      totalTax,
      agentCode,
      issueDate,
      flightNo,
      flightDate,
      route,
      classCode,
      raw,
    });
  }

  const passengers: ParsedPassenger[] = [];
  for (const acc of accounts.values()) {
    const { amountDue, status } = accountTotalsFromCharges(acc.charges);
    const header = pickSurvivingEtktHeader(acc.charges);
    passengers.push({
      pnr: acc.pnr,
      passengerName: acc.displayName,
      nameKey: acc.nameKey,
      passengerType: acc.type,
      ageCode: acc.ageCode,
      route: header.route ?? acc.route,
      flightNo: header.flightNo ?? acc.flightNo,
      flightDate: header.flightDate ?? acc.flightDate,
      issueDate: header.issueDate ?? acc.issueDate,
      classCode: header.classCode ?? acc.classCode,
      agentCode: header.agentCode ?? acc.agentCode,
      ticketNos: Array.from(acc.ticketSet),
      amountDue,
      status,
      charges: acc.charges,
    });
  }

  // Build booking groups by PNR
  const byPnr = new Map<string, ParsedPassenger[]>();
  for (const p of passengers) {
    const list = byPnr.get(p.pnr) || [];
    list.push(p);
    byPnr.set(p.pnr, list);
  }

  const groups: ParsedBookingGroup[] = [];
  for (const [pnr, members] of byPnr) {
    members.sort((a, b) => {
      const ta = a.issueDate?.getTime() ?? 0;
      const tb = b.issueDate?.getTime() ?? 0;
      return ta - tb;
    });
    const adults = members.filter((m) => m.passengerType === "ADULT");
    const responsible =
      adults[0] ||
      members.find((m) => m.passengerType === "CH") ||
      members[0];
    const groupTotal = round2(members.reduce((s, m) => s + m.amountDue, 0));
    groups.push({
      pnr,
      route: responsible?.route ?? members[0]?.route ?? null,
      flightDate: responsible?.flightDate ?? members[0]?.flightDate ?? null,
      issueDate: responsible?.issueDate ?? members[0]?.issueDate ?? null,
      groupTotal,
      isVoided: Math.abs(groupTotal) < 0.005,
      responsibleNameKey: responsible?.nameKey ?? null,
      members,
    });
  }

  const totalNetFare = round2(passengers.reduce((s, p) => s + p.amountDue, 0));
  const agentCodes = Array.from(
    new Set(passengers.map((p) => p.agentCode).filter(Boolean) as string[])
  ).sort();

  let suggestedYear: number | null = null;
  let suggestedMonth: number | null = null;
  if (issueDates.length) {
    // mode month/year from issue dates
    const counts = new Map<string, number>();
    for (const d of issueDates) {
      const k = `${d.getUTCFullYear()}-${d.getUTCMonth() + 1}`;
      counts.set(k, (counts.get(k) || 0) + 1);
    }
    let best = "";
    let bestN = 0;
    for (const [k, n] of counts) {
      if (n > bestN) {
        best = k;
        bestN = n;
      }
    }
    const [y, m] = best.split("-").map(Number);
    suggestedYear = y;
    suggestedMonth = m;
  }

  const issueDaySet = new Set<string>();
  for (const d of issueDates) {
    const key = calendarDateKey(d);
    if (key) issueDaySet.add(key);
  }
  const issueDays = Array.from(issueDaySet).sort();

  return {
    skippedRows,
    rawRowCount,
    passengers,
    groups,
    totalNetFare,
    agentCodes,
    suggestedYear,
    suggestedMonth,
    issueDays,
    periodStart: issueDays[0] ?? null,
    periodEnd: issueDays[issueDays.length - 1] ?? null,
    missingRequiredColumns,
    warnings,
  };
}

function emptyParse(warnings: string[]): ParseResult {
  return {
    skippedRows: 0,
    rawRowCount: 0,
    passengers: [],
    groups: [],
    totalNetFare: 0,
    agentCodes: [],
    suggestedYear: null,
    suggestedMonth: null,
    issueDays: [],
    periodStart: null,
    periodEnd: null,
    missingRequiredColumns: false,
    warnings,
  };
}

/**
 * Excel (locale FR) exports CAA files with `;`. US/UK exports use `,`.
 * Count separators outside quotes on the header row.
 */
export function detectCsvDelimiter(headerLine: string): "," | ";" | "\t" {
  const counts: Record<"," | ";" | "\t", number> = {
    ",": 0,
    ";": 0,
    "\t": 0,
  };
  let inQuotes = false;
  for (let i = 0; i < headerLine.length; i++) {
    const ch = headerLine[i];
    if (ch === '"') {
      if (inQuotes && headerLine[i + 1] === '"') {
        i++;
        continue;
      }
      inQuotes = !inQuotes;
      continue;
    }
    if (inQuotes) continue;
    if (ch === "," || ch === ";" || ch === "\t") counts[ch]++;
  }
  if (counts[";"] > counts[","] && counts[";"] > counts["\t"]) return ";";
  if (counts["\t"] > counts[","] && counts["\t"] > counts[";"]) return "\t";
  return ",";
}

/** Minimal CSV line splitter (handles quoted fields). */
export function splitCsvLine(
  line: string,
  delimiter: "," | ";" | "\t" = ","
): string[] {
  const out: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}
