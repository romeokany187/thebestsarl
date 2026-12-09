/**
 * Combined Air Congo + Ethiopian agency export → CAA-shaped charge rows.
 *
 * Carrier assignment is lifecycle-safe:
 *   1. Group rows by ticket/transaction id (chronological soft HOLD → merge into TKT).
 *   2. Prefer carrier from an unambiguous ticketed row (TKT/EXCH) with a route.
 *   3. Empty-route VOID/CXL/RFND attach to that same lifecycle — never invent Ethiopian.
 *   4. Carrier conflicts quarantine into warnings (rows still kept on ticketed carrier).
 *
 * Lifecycle statuses (Statut du billet) — full map in docs/rules.md §6:
 *   HOLD — reserved, confirm within ~48h (non-billable timeline)
 *   TKT  — confirmed (stored as ETKT for CAA totals)
 *   EXCH — itinerary/date change (continuation)
 *   CXL  — cancelled (timeline; closes open doc)
 *   VOID — voided (nets same ticket document)
 *   RFND — refund
 *
 * Classic rebook (same or new PNR):
 *   HOLD → TKT → VOID → CXL → HOLD → TKT
 * Closed doc nets to VOIDED; new HOLD+TKT is a fresh ACTIVE créance.
 */

import type { CarrierCode } from "@/lib/airline-reports/carriers";
import { parseCaaDate } from "@/lib/airline-reports/caa-date";
import {
  detectCsvDelimiter,
  normalizeNameKey,
  parseCaaCsv,
  splitCsvLine,
  type ParseResult,
} from "@/lib/airline-reports/parse-caa";

/**
 * Ethiopian / Air Congo status chain (document lifecycle).
 * Used by docs + tests — keep in sync with mapEthTicketStatus + rules.md §6.
 */
export const ETH_LIFECYCLE_CASES = [
  {
    id: "HOLD_OPEN",
    chain: ["HOLD"],
    account: "HOLD",
    note: "Reservation only — not a créance",
  },
  {
    id: "HOLD_TKT",
    chain: ["HOLD", "TKT"],
    account: "ACTIVE",
    note: "Issued — due = TKT net (HOLD non-billable)",
  },
  {
    id: "HOLD_TKT_EXCH",
    chain: ["HOLD", "TKT", "EXCH"],
    account: "ACTIVE",
    note: "Exchange continues same document",
  },
  {
    id: "HOLD_TKT_VOID",
    chain: ["HOLD", "TKT", "VOID"],
    account: "VOIDED",
    note: "Void nets TKT → due 0",
  },
  {
    id: "HOLD_TKT_VOID_CXL",
    chain: ["HOLD", "TKT", "VOID", "CXL"],
    account: "VOIDED",
    note: "Cancel after void — still due 0 (GZPQSQ)",
  },
  {
    id: "HOLD_TKT_CXL_VOID",
    chain: ["HOLD", "TKT", "CXL", "VOID"],
    account: "VOIDED",
    note: "CXL then VOID same ticket (AASCSW)",
  },
  {
    id: "REBOOK_NEW_PNR",
    chain: ["HOLD", "TKT", "VOID", "CXL", "+", "HOLD", "TKT"],
    account: "VOIDED + ACTIVE",
    note: "Closed PNR VOIDED; new PNR HOLD→TKT ACTIVE (MNQQKK after GZPQSQ)",
  },
  {
    id: "REBOOK_SAME_PNR",
    chain: ["HOLD", "TKT", "VOID", "CXL", "HOLD", "TKT"],
    account: "ACTIVE",
    note: "Second HOLD must not stick to closed ticket — new TKT residual due",
  },
  {
    id: "RFND",
    chain: ["TKT", "RFND"],
    account: "REFUNDED",
    note: "Refund lifecycle",
  },
  {
    id: "EMPTY_ROUTE_VOID_FOLLOWS_ADD",
    chain: ["TKT(ADD)", "VOID(empty)"],
    account: "VOIDED on ETHIOPIAN",
    note: "Never invent Ethiopian for orphan empty-route VOID",
  },
  {
    id: "CROSS_MONTH_RFND_FOLLOWS_TKT",
    chain: ["HOLD", "TKT", "+", "CXL", "RFND"],
    account: "REFUNDED on original carrier",
    note:
      "OJLRGS: Aug ETH TKT then Sept empty-route CXL/RFND must attach to same ticket — not orphan Air Congo",
  },
] as const;

export {
  isOrphanTerminalPassenger,
  isTerminalOnlyPassenger,
  shouldFollowTicketHome,
} from "@/lib/airline-reports/ticket-lifecycle-rules";

/** Addis Ababa — any itinerary touching ADD is Ethiopian. */
export const ETHIOPIAN_HUB = "ADD";

export type EthAirCongoSplit = {
  kind: "eth_aircongo";
  airCongoCaaCsv: string;
  ethiopianCaaCsv: string;
  airCongo: ParseResult;
  ethiopian: ParseResult;
  warnings: string[];
  rawRowCount: number;
  skippedRows: number;
};

function normHeader(h: string): string {
  return h
    .replace(/^\uFEFF/, "")
    .trim()
    .toLowerCase()
    .replace(/[\u2018\u2019\u201a\u201b`']/g, "'")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ");
}

function parseSignedAmount(v: string): number {
  const s = String(v || "")
    .replace(/\s/g, "")
    .replace(",", ".")
    .trim();
  if (!s) return 0;
  const n = parseFloat(s.replace(/^\+/, ""));
  return Number.isFinite(n) ? n : 0;
}

function escapeCsv(value: string | number): string {
  const s = String(value ?? "");
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

export function isEthAirCongoReport(csvText: string): boolean {
  const header = (csvText || "")
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)[0] || "";
  const n = normHeader(header);
  return (
    n.includes("transactionid") &&
    (n.includes("ticket status") ||
      n.includes("statut du billet") ||
      n.includes("passenger name")) &&
    (n.includes("createdby") || n.includes("created time") || n.includes("route"))
  );
}

export function parseRouteAirports(route: string): string[] {
  return String(route || "")
    .toUpperCase()
    .split(/[~/\-]+/)
    .map((a) => a.trim())
    .filter((a) => /^[A-Z]{3}$/.test(a));
}

/** True when the itinerary includes Addis Ababa (ADD). */
export function routeTouchesAddis(route: string): boolean {
  return parseRouteAirports(route).includes(ETHIOPIAN_HUB);
}

/**
 * Combined ETH&AIRCONGO split:
 * - escale ADD (Addis Ababa) → Ethiopian
 * - no ADD in the route → Air Congo
 */
export function classifyCarrierFromRoute(route: string): CarrierCode {
  return routeTouchesAddis(route) ? "ETHIOPIAN" : "AIR_CONGO";
}

function normalizeRouteCaa(route: string): string {
  return parseRouteAirports(route).join("-");
}

/** Internal charge status codes used by totals + fingerprints. */
export type EthMappedStatus = "ETKT" | "VOID" | "RFND" | "HOLD" | "CXL";

/** Original airline “Statut du billet” for UI / details. */
export type EthOriginalStatus = "HOLD" | "TKT" | "CXL" | "VOID" | "RFND" | "EXCH";

export function mapEthTicketStatus(raw: string): {
  mapped: EthMappedStatus;
  original: EthOriginalStatus;
} | null {
  const s = String(raw || "").trim().toUpperCase();
  if (s === "HOLD") return { mapped: "HOLD", original: "HOLD" };
  if (s === "TKT") return { mapped: "ETKT", original: "TKT" };
  if (s === "EXCH") return { mapped: "ETKT", original: "EXCH" };
  if (s === "VOID") return { mapped: "VOID", original: "VOID" };
  if (s === "RFND") return { mapped: "RFND", original: "RFND" };
  if (s === "CXL") return { mapped: "CXL", original: "CXL" };
  return null;
}

const CAA_HEADER =
  "Passenger Name,PNR,Route,Class,Ticket#,Date of Issue Local,Flt#,Flight Date,Status,Face-Value,CD,RQ,RS,RV,TV,Total Tax,Comm. Paid,Comm.,Net Fare,W/Tax,Agent ID,Manual TKT No,Running Credit Value (USD),Original Status,Revised By,Revised Time UTC,Revised Time,Created Time UTC,Endorsement,Remark,Commissariat,Frais";

/**
 * Convert one ETH/AirCongo export into two CAA-compatible CSVs + parse results.
 */
export function splitEthAirCongoReport(csvText: string): EthAirCongoSplit {
  const warnings: string[] = [];
  const lines = csvText.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines.length < 2) {
    const empty = parseCaaCsv(CAA_HEADER + "\n");
    return {
      kind: "eth_aircongo",
      airCongoCaaCsv: CAA_HEADER + "\n",
      ethiopianCaaCsv: CAA_HEADER + "\n",
      airCongo: empty,
      ethiopian: empty,
      warnings: ["Fichier vide"],
      rawRowCount: 0,
      skippedRows: 0,
    };
  }

  const delimiter = detectCsvDelimiter(lines[0] || "");
  const headers = splitCsvLine(lines[0] || "", delimiter).map((h) => h.trim());
  const mapped = headers.map((h) => normHeader(h));
  /**
   * Exact header match first, then the longest alias as a substring.
   * Exact wins so "Created Time" is not swallowed by "Created Time (UTC)".
   * Airline English names are canonical; French portal names stay as aliases.
   */
  const col = (...aliases: string[]) => {
    const norms = aliases.map((a) => normHeader(a)).filter(Boolean);
    for (const a of norms) {
      const i = mapped.findIndex((h) => h === a);
      if (i >= 0) return i;
    }
    const byLen = [...norms].sort((a, b) => b.length - a.length);
    for (const a of byLen) {
      if (a.length < 4) continue;
      const i = mapped.findIndex((h) => h.includes(a));
      if (i >= 0) return i;
    }
    return -1;
  };

  const idx = {
    pnr: col("pnr"),
    transactionId: col("transactionid", "transaction id"),
    status: col("ticket status", "statut du billet"),
    currency: col("transaction currency", "monnaie de transaction"),
    amount: col(
      "total transaction amount",
      "montant total de la transaction",
      "montant total"
    ),
    baseFare: col("basefare", "base fare"),
    tax: col("tax detail", "detail fiscal", "tax"),
    /** Commission earned (+) on TKT / clawback (−) on RFND — agency cost when refunded. */
    commissariat: col("commision", "commission", "commissariat"),
    /** Airline refund penalty kept from Montant (Fees on RFND). */
    frais: col("fees", "frais"),
    passengerName: col("passenger name", "nom du passager", "nom"),
    createdBy: col("createdby", "created by"),
    createdTime: col("created time"),
    createdTimeUtc: col("created time (utc)", "temps cree (utc)"),
    revisedBy: col("revisedby", "revised by"),
    revisedTimeUtc: col("revisedtime (utc)", "revised time (utc)"),
    revisedTime: col("revisedtime", "revised time"),
    route: col("route", "itineraire"),
    coupon: col("coupon number", "numero de coupon", "coupon"),
    endorsement: col("endorsement"),
    remark: col("remark", "remarque"),
  };

  if (idx.pnr < 0 || idx.passengerName < 0 || idx.status < 0) {
    warnings.push(
      "Colonnes ETH/Air Congo manquantes (PNR, Passenger Name, Ticket Status)"
    );
  }

  type EthRawRow = {
    lineNo: number;
    pnr: string;
    name: string;
    nameKey: string;
    statusInfo: NonNullable<ReturnType<typeof mapEthTicketStatus>>;
    routeRaw: string;
    route: string;
    ticket: string;
    issue: string;
    agent: string;
    revisedBy: string;
    revisedTimeUtc: string;
    revisedTime: string;
    createdTimeUtc: string;
    endorsement: string;
    remark: string;
    netFare: number;
    face: number;
    tax: number;
    /** Signed Commissariat from source (TKT +, RFND − clawback). */
    commissariat: number;
    /** Absolute Frais (airline penalty on RFND). */
    frais: number;
    routeCarrier: CarrierCode | null;
  };

  const rawRows: EthRawRow[] = [];
  let skippedRows = 0;
  let revisedCount = 0;
  const statusCounts: Record<string, number> = {};

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line || !line.trim()) continue;
    const cells = splitCsvLine(line, delimiter);
    const get = (j: number) =>
      j >= 0 && j < cells.length ? String(cells[j] ?? "").trim() : "";

    const pnr = get(idx.pnr).toUpperCase();
    const name = get(idx.passengerName);
    const statusInfo = mapEthTicketStatus(get(idx.status));
    if (!/^[A-Z0-9]{5,8}$/.test(pnr) || !name) {
      skippedRows++;
      continue;
    }
    if (!statusInfo) {
      skippedRows++;
      continue;
    }

    statusCounts[statusInfo.original] =
      (statusCounts[statusInfo.original] || 0) + 1;

    const routeRaw = get(idx.route);
    const route = normalizeRouteCaa(routeRaw);
    const ticket = get(idx.transactionId) || get(idx.coupon) || "";
    const issue = get(idx.createdTime) || get(idx.createdTimeUtc);
    const agent = get(idx.createdBy);
    const revisedBy = get(idx.revisedBy);
    const revisedTimeUtc = get(idx.revisedTimeUtc);
    const revisedTime = get(idx.revisedTime);
    if (revisedBy || revisedTimeUtc || revisedTime) revisedCount++;

    const signed = parseSignedAmount(get(idx.amount));
    // File signs are inverted vs CAA Net Fare (TKT negative → due positive).
    const netFare =
      statusInfo.mapped === "CXL"
        ? 0
        : Math.round(-signed * 100) / 100;
    const face =
      statusInfo.mapped === "CXL"
        ? 0
        : Math.abs(parseSignedAmount(get(idx.baseFare)));
    const tax =
      statusInfo.mapped === "CXL"
        ? 0
        : Math.abs(parseSignedAmount(get(idx.tax)));
    const commissariat =
      statusInfo.mapped === "CXL"
        ? 0
        : Math.round(parseSignedAmount(get(idx.commissariat)) * 100) / 100;
    const frais =
      statusInfo.mapped === "CXL"
        ? 0
        : Math.abs(
            Math.round(parseSignedAmount(get(idx.frais)) * 100) / 100
          );

    rawRows.push({
      lineNo: i + 1,
      pnr,
      name,
      nameKey: normalizeNameKey(name),
      statusInfo,
      routeRaw,
      route,
      ticket,
      issue,
      agent,
      revisedBy,
      revisedTimeUtc,
      revisedTime,
      createdTimeUtc: get(idx.createdTimeUtc),
      endorsement: get(idx.endorsement),
      remark: get(idx.remark),
      netFare,
      face,
      tax,
      commissariat,
      frais,
      routeCarrier: routeRaw ? classifyCarrierFromRoute(routeRaw) : null,
    });
  }

  const rawRowCount = rawRows.length;

  /**
   * Lifecycle grouping (chronological):
   * - Ticketed rows share `T:{transactionId}`.
   * - Ticketless HOLD opens a soft `P:{pnr}::{name}` bucket, then merges into
   *   the next TKT/EXCH for that passenger (same PNR+name).
   * - VOID / CXL / RFND close the open document so a later HOLD starts a
   *   fresh reservation (same-PNR rebook after cancel — not stuck on voided doc).
   * A VOID must not cancel every document under a PNR — only its lifecycle.
   */
  const byLife = new Map<string, EthRawRow[]>();
  /** Open lifecycle key per PNR+name (ticket doc or soft HOLD). */
  const openLifeByPn = new Map<string, string>();

  function lifeBucket(life: string): EthRawRow[] {
    let list = byLife.get(life);
    if (!list) {
      list = [];
      byLife.set(life, list);
    }
    return list;
  }

  function issueMs(r: EthRawRow): number {
    const d = parseCaaDate(r.issue);
    return d ? d.getTime() : 0;
  }

  const sortedRows = [...rawRows].sort(
    (a, b) => issueMs(a) - issueMs(b) || a.lineNo - b.lineNo
  );

  for (const r of sortedRows) {
    const t = r.ticket.replace(/\s+/g, "").toUpperCase();
    const pnKey = `${r.pnr}::${r.nameKey}`;
    const orig = r.statusInfo.original;

    if (t) {
      const life = `T:${t}`;
      lifeBucket(life).push(r);

      if (orig === "VOID" || orig === "CXL" || orig === "RFND") {
        if (openLifeByPn.get(pnKey) === life) openLifeByPn.delete(pnKey);
        continue;
      }

      // TKT / EXCH / HOLD-with-ticket — absorb prior soft HOLD rows.
      const soft = `P:${pnKey}`;
      const softRows = byLife.get(soft);
      if (softRows?.length) {
        lifeBucket(life).push(...softRows);
        byLife.delete(soft);
      }
      openLifeByPn.set(pnKey, life);
      continue;
    }

    // Ticketless (typical HOLD before ticket number exists).
    const open = openLifeByPn.get(pnKey);
    if (open && byLife.has(open)) {
      lifeBucket(open).push(r);
      continue;
    }
    const soft = `P:${pnKey}`;
    lifeBucket(soft).push(r);
    if (orig === "HOLD") openLifeByPn.set(pnKey, soft);
  }

  let emptyRouteBound = 0;
  let carrierConflicts = 0;
  let emptyRouteUnbound = 0;

  function resolveLifecycleCarrier(rows: EthRawRow[]): {
    carrier: CarrierCode;
    conflict: boolean;
    fromTicketed: boolean;
  } {
    const ticketedWithRoute = rows.filter(
      (r) =>
        (r.statusInfo.original === "TKT" ||
          r.statusInfo.original === "EXCH" ||
          r.statusInfo.original === "HOLD") &&
        r.routeCarrier
    );
    const carriers = new Set(
      ticketedWithRoute
        .map((r) => r.routeCarrier)
        .filter(Boolean) as CarrierCode[]
    );
    if (carriers.size === 1) {
      return {
        carrier: [...carriers][0]!,
        conflict: false,
        fromTicketed: true,
      };
    }
    if (carriers.size > 1) {
      // Prefer ETHIOPIAN if any ADD ticketed row exists (explicit hub), else AIR_CONGO
      const prefer = carriers.has("ETHIOPIAN") ? "ETHIOPIAN" : "AIR_CONGO";
      return { carrier: prefer, conflict: true, fromTicketed: true };
    }
    const anyRoute = rows.find((r) => r.routeCarrier);
    if (anyRoute?.routeCarrier) {
      return {
        carrier: anyRoute.routeCarrier,
        conflict: false,
        fromTicketed: false,
      };
    }
    // No route anywhere in lifecycle → Air Congo (never invent Ethiopian)
    return { carrier: "AIR_CONGO", conflict: false, fromTicketed: false };
  }

  const airRows: string[] = [];
  const ethRows: string[] = [];

  for (const rows of byLife.values()) {
    const resolved = resolveLifecycleCarrier(rows);
    if (resolved.conflict) carrierConflicts++;

    for (const r of rows) {
      let carrier = resolved.carrier;
      if (!r.routeRaw) {
        if (resolved.fromTicketed || rows.some((x) => x.routeCarrier)) {
          emptyRouteBound++;
          carrier = resolved.carrier;
        } else {
          emptyRouteUnbound++;
          carrier = "AIR_CONGO";
        }
      } else if (r.routeCarrier && r.routeCarrier !== resolved.carrier) {
        // Keep row on its own route carrier when ticketed routes conflict across docs
        // sharing only a weak key — still flag conflict above.
        if (
          r.statusInfo.original === "TKT" ||
          r.statusInfo.original === "EXCH"
        ) {
          carrier = r.routeCarrier;
        }
      }

      // Comm. = |clawback| on RFND (agency cost); else |commissariat| earned on TKT.
      const commAbs = Math.abs(r.commissariat);
      const caaLine = [
        r.name,
        r.pnr,
        r.route,
        "",
        r.ticket,
        r.issue,
        "",
        "",
        r.statusInfo.mapped,
        r.face,
        0,
        0,
        0,
        0,
        0,
        r.tax,
        0,
        commAbs,
        r.netFare,
        0,
        r.agent,
        "",
        "",
        r.statusInfo.original,
        r.revisedBy,
        r.revisedTimeUtc,
        r.revisedTime,
        r.createdTimeUtc,
        r.endorsement,
        r.remark,
        r.commissariat,
        r.frais,
      ]
        .map(escapeCsv)
        .join(",");

      if (carrier === "AIR_CONGO") airRows.push(caaLine);
      else ethRows.push(caaLine);
    }
  }

  if (emptyRouteBound) {
    warnings.push(
      `${emptyRouteBound} ligne(s) sans itinéraire rattachée(s) au cycle billet (carrier du TKT/HOLD avec route)`
    );
  }
  if (emptyRouteUnbound) {
    warnings.push(
      `${emptyRouteUnbound} ligne(s) sans itinéraire ni cycle ticketé — classée(s) Air Congo (jamais Ethiopian par défaut)`
    );
  }
  if (carrierConflicts) {
    warnings.push(
      `${carrierConflicts} cycle(s) avec carriers conflictuels — quarantaine partielle (voir diagnostics)`
    );
  }
  if (revisedCount) {
    warnings.push(
      `${revisedCount} ligne(s) avec révision (RevisedBy / RevisedTime)`
    );
  }
  const statusSummary = Object.entries(statusCounts)
    .map(([k, v]) => `${k}:${v}`)
    .join(" · ");
  if (statusSummary) {
    warnings.push(`Statuts importés — ${statusSummary}`);
  }

  const airCongoCaaCsv = [CAA_HEADER, ...airRows].join("\n");
  const ethiopianCaaCsv = [CAA_HEADER, ...ethRows].join("\n");
  const airCongo = parseCaaCsv(airCongoCaaCsv);
  const ethiopian = parseCaaCsv(ethiopianCaaCsv);
  airCongo.warnings = [...warnings, ...airCongo.warnings];
  ethiopian.warnings = [...warnings, ...ethiopian.warnings];

  return {
    kind: "eth_aircongo",
    airCongoCaaCsv,
    ethiopianCaaCsv,
    airCongo,
    ethiopian,
    warnings,
    rawRowCount,
    skippedRows,
  };
}

function carrierPreviewBucket(parse: ParseResult) {
  return {
    passengerCount: parse.passengers.length,
    groupCount: parse.groups.length,
    totalNetFare: parse.totalNetFare,
    voidedCount: parse.passengers.filter((p) => p.status === "VOIDED").length,
    holdCount: parse.passengers.filter((p) => p.status === "HOLD").length,
    refundedCount: parse.passengers.filter((p) => p.status === "REFUNDED")
      .length,
  };
}

export function ethAirCongoPreviewStats(split: EthAirCongoSplit) {
  return {
    rawRowCount: split.rawRowCount,
    skippedRows: split.skippedRows,
    airCongo: carrierPreviewBucket(split.airCongo),
    ethiopian: carrierPreviewBucket(split.ethiopian),
    warnings: split.warnings,
    suggestedYear:
      split.airCongo.suggestedYear || split.ethiopian.suggestedYear,
    suggestedMonth:
      split.airCongo.suggestedMonth || split.ethiopian.suggestedMonth,
  };
}
