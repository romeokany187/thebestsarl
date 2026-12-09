/**
 * Pure ticket-lifecycle rules (no DB). Used by ETH/AC parse, import remount, tests.
 */

import { isLateCancelFeeStatusCode } from "@/lib/airline-reports/status-dictionary";
import { ticketsNormEqual } from "@/lib/airline-reports/ticket-identity";

export const TICKETED_HOME_STATUSES = ["ETKT", "TKT", "EXCH"] as const;

export const TERMINAL_STATUSES = [
  "VOID",
  "VOIDED",
  "CXL",
  "RFND",
  "REFUND",
] as const;

/**
 * CAA late-cancel / refund-penalty fee rows that ride with a REFUND remount.
 * Often use a fresh ticket# (e.g. AFTCNX RF10) — must not block follow-home.
 */
export const REMOUNT_COMPANION_STATUSES = ["RF10", "RF00"] as const;

/** Statuses that continue an already-issued ticket (no new document). */
export const CONTINUATION_STATUSES = [
  ...TERMINAL_STATUSES,
  "HOLD",
  "EXCH",
] as const;

export function normalizeLifecycleStatus(
  code: string | null | undefined
): string {
  return String(code || "")
    .trim()
    .toUpperCase();
}

export function isTerminalStatus(code: string | null | undefined): boolean {
  const s = normalizeLifecycleStatus(code);
  return (TERMINAL_STATUSES as readonly string[]).includes(s);
}

export function isTicketedHomeStatus(code: string | null | undefined): boolean {
  const s = normalizeLifecycleStatus(code);
  return (TICKETED_HOME_STATUSES as readonly string[]).includes(s);
}

export function isContinuationStatus(code: string | null | undefined): boolean {
  const s = normalizeLifecycleStatus(code);
  return (CONTINUATION_STATUSES as readonly string[]).includes(s);
}

/** RF10 / RF00 — agency late-cancel fee; remount companion, not a new lifecycle. */
export function isRemountCompanionStatus(
  code: string | null | undefined
): boolean {
  return isLateCancelFeeStatusCode(code);
}

/**
 * Passenger is only terminal events (± remount companions like RF10).
 * Requires at least one real VOID/CXL/RFND/REFUND — RF10-only must not remount.
 */
export function isTerminalOnlyPassenger(p: {
  charges: Array<{ statusCode: string }>;
}): boolean {
  if (!p.charges.length) return false;
  let hasTerminal = false;
  for (const c of p.charges) {
    if (isTerminalStatus(c.statusCode)) {
      hasTerminal = true;
      continue;
    }
    if (isRemountCompanionStatus(c.statusCode)) continue;
    return false;
  }
  return hasTerminal;
}

/**
 * Empty-route terminal orphan. In-file ETH/AC split still defaults these to
 * Air Congo; import remounts by ticket# onto the real home.
 */
export function isOrphanTerminalPassenger(p: {
  route?: string | null;
  charges: Array<{ statusCode: string; route?: string | null }>;
}): boolean {
  if (!isTerminalOnlyPassenger(p)) return false;
  const hasRoute =
    !!(p.route && String(p.route).trim()) ||
    p.charges.some((c) => !!(c.route && String(c.route).trim()));
  return !hasRoute;
}

export function collectTicketNos(
  ticketNos: unknown,
  charges?: Array<{ ticketNo?: string | null }>
): string[] {
  const fromJson = Array.isArray(ticketNos) ? ticketNos.map(String) : [];
  const fromCharges = (charges || [])
    .map((c) => c.ticketNo || "")
    .filter(Boolean);
  return [
    ...new Set([...fromJson, ...fromCharges].filter((t) => String(t).trim())),
  ];
}

/**
 * Ticket#s that bind a continuation to its home (exclude RF10/RF00 fee docs).
 */
export function collectLifecycleBindTicketNos(
  ticketNos: unknown,
  charges?: Array<{ statusCode?: string; ticketNo?: string | null }>
): string[] {
  const fromJson = Array.isArray(ticketNos) ? ticketNos.map(String) : [];
  const fromCharges = (charges || [])
    .filter((c) => !isRemountCompanionStatus(c.statusCode))
    .map((c) => c.ticketNo || "")
    .filter(Boolean);
  return [
    ...new Set([...fromJson, ...fromCharges].filter((t) => String(t).trim())),
  ];
}

function ticketMatchesAny(
  raw: string | null | undefined,
  known: string[]
): boolean {
  if (!raw || !known.length) return false;
  return known.some((k) => ticketsNormEqual(raw, k));
}

/**
 * True when every charge belongs to an already-issued home ticket
 * (continuation / terminal), and nothing opens a brand-new ticketed document.
 * RF10/RF00 may carry a fresh ticket# and still follow when other charges bind.
 */
export function shouldFollowTicketHome(
  p: {
    ticketNos: string[];
    charges: Array<{ statusCode: string; ticketNo?: string | null }>;
  },
  homeTicketNos: string[]
): boolean {
  if (!homeTicketNos.length) return false;
  const homeTickets = collectTicketNos(homeTicketNos);
  if (!homeTickets.length) return false;

  // Bind via lifecycle tickets only — ignore RF10/RF00 fee document numbers.
  const bindTickets = collectLifecycleBindTicketNos(p.ticketNos, p.charges);
  if (!bindTickets.some((t) => ticketMatchesAny(t, homeTickets))) return false;

  for (const c of p.charges) {
    const s = normalizeLifecycleStatus(c.statusCode);
    if (s === "ETKT" || s === "TKT") {
      const t = c.ticketNo;
      if (t && String(t).trim() && !ticketMatchesAny(t, homeTickets)) {
        return false;
      }
    }
  }

  for (const c of p.charges) {
    if (isRemountCompanionStatus(c.statusCode)) continue;
    const t = c.ticketNo;
    if (!t || !String(t).trim()) {
      if (
        !isContinuationStatus(c.statusCode) &&
        !isTerminalStatus(c.statusCode)
      ) {
        return false;
      }
      continue;
    }
    if (!ticketMatchesAny(t, homeTickets)) return false;
  }

  return true;
}
