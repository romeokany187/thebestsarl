/**
 * Airline status code → lifecycle meaning + billability policy.
 * Unknown / POLICY_PENDING codes must not silently inflate ACTIVE créances.
 */

export type StatusSource = "CAA" | "ETH_AIRCONGO" | "ANY";

export type LifecycleKind =
  | "ACTIVE"
  | "HOLD"
  | "VOIDED"
  | "REFUNDED"
  | "EXCHANGED"
  | "UNKNOWN";

export type BillablePolicy = "YES" | "NO" | "POLICY_PENDING";

export type StatusDictEntry = {
  code: string;
  source: StatusSource;
  lifecycle: LifecycleKind;
  billable: BillablePolicy;
  /** When true, unmapped or POLICY_PENDING contribute to quarantine diagnostics. */
  quarantineIfPending: boolean;
  note?: string;
};

const ENTRIES: StatusDictEntry[] = [
  // --- ETH / Air Congo ---
  {
    code: "HOLD",
    source: "ETH_AIRCONGO",
    lifecycle: "HOLD",
    billable: "NO",
    quarantineIfPending: false,
    note: "Reserved; confirm within ~48h",
  },
  {
    code: "TKT",
    source: "ETH_AIRCONGO",
    lifecycle: "ACTIVE",
    billable: "YES",
    quarantineIfPending: false,
  },
  {
    code: "ETKT",
    source: "ANY",
    lifecycle: "ACTIVE",
    billable: "YES",
    quarantineIfPending: false,
  },
  {
    code: "EXCH",
    source: "ETH_AIRCONGO",
    lifecycle: "EXCHANGED",
    billable: "YES",
    quarantineIfPending: false,
    note: "Itinerary/date change — continuation of lifecycle",
  },
  {
    code: "VOID",
    source: "ANY",
    lifecycle: "VOIDED",
    billable: "YES",
    quarantineIfPending: false,
    note: "Nets prior ticketed amount",
  },
  {
    code: "VOIDED",
    source: "ANY",
    lifecycle: "VOIDED",
    billable: "YES",
    quarantineIfPending: false,
  },
  {
    code: "CXL",
    source: "ETH_AIRCONGO",
    lifecycle: "VOIDED",
    billable: "NO",
    quarantineIfPending: false,
    note: "Cancelled; fee may apply separately",
  },
  {
    code: "RFND",
    source: "ETH_AIRCONGO",
    lifecycle: "REFUNDED",
    billable: "YES",
    quarantineIfPending: false,
  },
  // --- CAA ---
  {
    code: "REFUND",
    source: "CAA",
    lifecycle: "REFUNDED",
    billable: "YES",
    quarantineIfPending: false,
    note: "CAA refund — same lifecycle family as RFND",
  },
  {
    code: "BG00",
    source: "CAA",
    lifecycle: "ACTIVE",
    billable: "YES",
    quarantineIfPending: false,
  },
  {
    code: "FL00",
    source: "CAA",
    lifecycle: "ACTIVE",
    billable: "YES",
    quarantineIfPending: false,
  },
  {
    code: "ML00",
    source: "CAA",
    lifecycle: "ACTIVE",
    billable: "YES",
    quarantineIfPending: false,
  },
  {
    code: "ML86",
    source: "CAA",
    lifecycle: "ACTIVE",
    billable: "YES",
    quarantineIfPending: false,
  },
  {
    code: "ML87",
    source: "CAA",
    lifecycle: "ACTIVE",
    billable: "YES",
    quarantineIfPending: false,
  },
  {
    code: "CH00",
    source: "CAA",
    lifecycle: "ACTIVE",
    billable: "YES",
    quarantineIfPending: false,
  },
  {
    code: "CH80",
    source: "CAA",
    lifecycle: "ACTIVE",
    billable: "YES",
    quarantineIfPending: false,
  },
  {
    code: "SSSS",
    source: "CAA",
    lifecycle: "ACTIVE",
    billable: "YES",
    quarantineIfPending: false,
  },
  /**
   * Policy: RF10 / RF00 = CAA late-cancellation / refund-penalty fees charged
   * to the agency. **Excluded from client créance** (billable=NO) so they never
   * inflate ACTIVE dues after a REFUND. Still stored on ChargeLine and shown in
   * Clients Aperçu / Fiche as « coût annulation tardive » (agency cost).
   */
  {
    code: "RF10",
    source: "CAA",
    lifecycle: "UNKNOWN",
    billable: "NO",
    quarantineIfPending: true,
    note: "Late-cancel / refund penalty — agency cost; not client créance",
  },
  {
    code: "RF00",
    source: "CAA",
    lifecycle: "UNKNOWN",
    billable: "NO",
    quarantineIfPending: true,
    note: "Late-cancel / refund penalty — agency cost; not client créance",
  },
  /**
   * Policy: bare "USD" status rows (often fee-shaped Face=Net) are not mapped
   * fare codes — exclude from créance until a real code is confirmed in source.
   */
  {
    code: "USD",
    source: "CAA",
    lifecycle: "UNKNOWN",
    billable: "NO",
    quarantineIfPending: true,
    note: "Unclassified CAA status — excluded from créance; keep on charge timeline",
  },
];

const BY_CODE = new Map<string, StatusDictEntry>();
for (const e of ENTRIES) {
  BY_CODE.set(e.code.toUpperCase(), e);
}

export function normalizeStatusCode(raw: string | null | undefined): string {
  return String(raw || "")
    .trim()
    .toUpperCase();
}

export function lookupStatusCode(
  raw: string | null | undefined,
  source: StatusSource = "ANY"
): StatusDictEntry | null {
  const code = normalizeStatusCode(raw);
  if (!code) return null;
  const hit = BY_CODE.get(code);
  if (!hit) return null;
  if (hit.source === "ANY" || source === "ANY" || hit.source === source) {
    return hit;
  }
  // Allow CAA-coded rows when looking up ANY, and ETH codes when source mismatches lightly
  if (source === "CAA" && hit.source === "ETH_AIRCONGO") return hit;
  if (source === "ETH_AIRCONGO" && hit.source === "CAA") return hit;
  return hit;
}

export function classifyStatusCode(
  raw: string | null | undefined,
  source: StatusSource = "ANY"
): {
  code: string;
  known: boolean;
  entry: StatusDictEntry | null;
  lifecycle: LifecycleKind;
  billable: BillablePolicy;
  quarantine: boolean;
} {
  const code = normalizeStatusCode(raw);
  const entry = lookupStatusCode(code, source);
  if (!entry) {
    return {
      code,
      known: false,
      entry: null,
      lifecycle: "UNKNOWN",
      billable: "POLICY_PENDING",
      quarantine: true,
    };
  }
  return {
    code,
    known: true,
    entry,
    lifecycle: entry.lifecycle,
    billable: entry.billable,
    // Flag for import diagnostics when policy says "show but don't bill"
    quarantine:
      entry.quarantineIfPending &&
      (entry.billable === "POLICY_PENDING" || entry.billable === "NO"),
  };
}

/** True when charge should enter billable net-fare sum. */
export function isBillableStatusCode(
  raw: string | null | undefined,
  source: StatusSource = "ANY"
): boolean {
  const c = classifyStatusCode(raw, source);
  if (c.billable === "YES") return true;
  if (c.billable === "NO") return false;
  // POLICY_PENDING / unknown → exclude from créance totals (quarantine)
  return false;
}

/** Non-billable timeline statuses (HOLD / CXL). */
export function isTimelineOnlyStatus(
  raw: string | null | undefined,
  source: StatusSource = "ANY"
): boolean {
  const c = classifyStatusCode(raw, source);
  return c.billable === "NO" && (c.lifecycle === "HOLD" || c.code === "CXL");
}

/** CAA late-cancellation / refund-penalty fees (agency cost, not client due). */
export function isLateCancelFeeStatusCode(
  raw: string | null | undefined
): boolean {
  const code = normalizeStatusCode(raw);
  return code === "RF10" || code === "RF00";
}

export function listKnownStatusCodes(): string[] {
  return ENTRIES.map((e) => e.code);
}
