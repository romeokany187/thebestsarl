/** Statuts créance / paiement locaux (indépendants du Prisma TravelCollect). */
export type AccountStatus = "ACTIVE" | "VOIDED" | "HOLD" | "REFUNDED";
export type PaymentStatus = "UNPAID" | "PARTIAL" | "PAID" | "SURPLUS" | "VOIDED";
import { calendarDateKey, parseCaaDate } from "@/lib/airline-reports/caa-date";
import {
  classifyStatusCode,
  isBillableStatusCode,
  isLateCancelFeeStatusCode,
  type StatusSource,
} from "@/lib/airline-reports/status-dictionary";

export type ChargeIdentity = {
  ticketNo?: string | null;
  statusCode: string;
  netFare: number;
  issueDate: Date | string | null;
};

export type AccountStatusValue = Extract<
  AccountStatus,
  "ACTIVE" | "VOIDED" | "HOLD" | "REFUNDED"
>;

/** Coerce parser output to a Prisma AccountStatus (HOLD/REFUNDED for Air Congo / Ethiopian). */
export function normalizeAccountStatus(
  value: unknown
): AccountStatusValue {
  const s = String(value || "")
    .trim()
    .toUpperCase();
  if (s === "HOLD") return "HOLD";
  if (s === "REFUNDED" || s === "RFND" || s === "REFUND") return "REFUNDED";
  if (s === "VOIDED" || s === "VOID") return "VOIDED";
  return "ACTIVE";
}

/** Stable identity of a CAA fee/void row for additive merge (not filename). */
export function chargeFingerprint(c: ChargeIdentity): string {
  const ticket = String(c.ticketNo || "").trim();
  const status = String(c.statusCode || "")
    .trim()
    .toUpperCase();
  const net = (Math.round(Number(c.netFare) * 100) / 100).toFixed(2);
  const day = calendarDateKey(c.issueDate) || "";
  return `${ticket}|${status}|${net}|${day}`;
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** CAA change / exchange fee codes (CH80 date change, CH00 fare diff, …). */
export function isChangeFeeStatusCode(raw: string | null | undefined): boolean {
  return /^CH\d+/i.test(String(raw || "").trim());
}

export function sumChangeFees(
  charges: { statusCode: string; netFare: number }[]
): number {
  return round2(
    charges
      .filter((c) => isChangeFeeStatusCode(c.statusCode))
      .reduce((s, c) => s + Number(c.netFare || 0), 0)
  );
}

/**
 * Sum of CAA RF10/RF00 late-cancellation penalty nets (agency cost).
 * Never added to client amountDue — display in Aperçu / Fiche only.
 */
export function sumLateCancelFees(
  charges: { statusCode: string; netFare: number }[]
): number {
  return round2(
    charges
      .filter((c) => isLateCancelFeeStatusCode(c.statusCode))
      .reduce((s, c) => s + Math.abs(Number(c.netFare || 0)), 0)
  );
}

/**
 * CAA cancel / void breakdown for Clients + finance matching.
 *
 * - **positiveFare** = what was ticketed (ETKT + BG00 + FL00 + …) — finance often
 *   books this total even when the cycle later voids to net 0 (AFRHK3 = 230).
 * - **negativeFareAbs** = abs of VOID/REFUND nets (reimbursed / cancelled).
 * - Full reverse (within ~24h, no penalty kept): positives ≈ negatives → VOIDED due 0.
 * - After 24h / penalty kept: some positive fees not voided (or CH*) → residual ACTIVE.
 */
export type VoidCycleBreakdown = {
  positiveFare: number;
  negativeFareAbs: number;
  netFare: number;
  /** |positive − negativeAbs| &lt; 1¢ — full cancel, no kept penalty. */
  fullyReversed: boolean;
  /** max(0, net) — penalty / kept accessories after voids. */
  residualDue: number;
  /** True when first VOID/RFND is within 24h of first positive issue (when datetimes exist). */
  cancelWithin24h: boolean | null;
};

export function sumPositiveBillableFare(
  charges: { statusCode: string; netFare: number }[],
  source: StatusSource = "ANY"
): number {
  return round2(
    charges
      .filter(
        (c) =>
          isBillableStatusCode(c.statusCode, source) &&
          Number(c.netFare || 0) > 0.005
      )
      .reduce((s, c) => s + Number(c.netFare || 0), 0)
  );
}

export function sumNegativeBillableAbs(
  charges: { statusCode: string; netFare: number }[],
  source: StatusSource = "ANY"
): number {
  return round2(
    charges
      .filter(
        (c) =>
          isBillableStatusCode(c.statusCode, source) &&
          Number(c.netFare || 0) < -0.005
      )
      .reduce((s, c) => s + Math.abs(Number(c.netFare || 0)), 0)
  );
}

function issueTimeMs(v: Date | string | null | undefined): number | null {
  if (v instanceof Date && !Number.isNaN(v.getTime())) return v.getTime();
  if (typeof v === "string" && v.trim()) {
    const d = parseCaaDate(v) || new Date(v);
    if (d && !Number.isNaN(d.getTime())) return d.getTime();
  }
  return null;
}

export function analyzeVoidCycle(
  charges: Array<{
    statusCode: string;
    netFare: number;
    issueDate?: Date | string | null;
  }>,
  source: StatusSource = "ANY"
): VoidCycleBreakdown {
  const billable = charges.filter((c) =>
    isBillableStatusCode(c.statusCode, source)
  );
  const positiveFare = sumPositiveBillableFare(billable, source);
  const negativeFareAbs = sumNegativeBillableAbs(billable, source);
  const netFare = round2(
    billable.reduce((s, c) => s + Number(c.netFare || 0), 0)
  );
  const fullyReversed =
    positiveFare > 0.005 && Math.abs(positiveFare - negativeFareAbs) < 0.015;

  let cancelWithin24h: boolean | null = null;
  const posTimes = billable
    .filter((c) => Number(c.netFare || 0) > 0.005)
    .map((c) => issueTimeMs(c.issueDate ?? null))
    .filter((t): t is number => t != null);
  const voidTimes = billable
    .filter((c) => {
      const s = String(c.statusCode || "")
        .trim()
        .toUpperCase();
      return (
        (s === "VOID" ||
          s === "VOIDED" ||
          s === "RFND" ||
          s === "REFUND") &&
        Number(c.netFare || 0) < -0.005
      );
    })
    .map((c) => issueTimeMs(c.issueDate ?? null))
    .filter((t): t is number => t != null);
  if (posTimes.length && voidTimes.length) {
    const firstPos = Math.min(...posTimes);
    const firstVoid = Math.min(...voidTimes);
    cancelWithin24h = firstVoid - firstPos <= 24 * 60 * 60 * 1000;
  }

  return {
    positiveFare,
    negativeFareAbs,
    netFare,
    fullyReversed,
    residualDue: netFare > 0.005 ? netFare : 0,
    cancelWithin24h,
  };
}

/**
 * Original ticketed total for VOIDED/REFUNDED display + finance matching.
 * Sum of **all positive billable** nets (ETKT + BG00 + FL00 + …), not ETKT alone.
 * AFRHK3: 158+37+35 = 230 (finance PAIEMENT), while créance due stays 0 after full VOID.
 */
export function originalTicketedFare(
  charges: { statusCode: string; netFare: number }[],
  source: StatusSource = "ANY"
): number {
  const positive = sumPositiveBillableFare(charges, source);
  if (positive > 0.005) return positive;
  // Fallback: legacy ETKT-only if no positives classified billable
  return round2(
    charges
      .filter((c) => {
        const s = String(c.statusCode || "")
          .trim()
          .toUpperCase();
        return (
          (s === "ETKT" || s === "TKT" || s === "EXCH") &&
          Number(c.netFare || 0) > 0.005
        );
      })
      .reduce((s, c) => s + Number(c.netFare || 0), 0)
  );
}

/**
 * Air Congo / Ethiopian RFND (and full VOID) economics for Fiche.
 *
 * Source columns (ETH&AIRCONGO):
 * - Montant total → stored |RFND netFare| = refundGross
 * - Commissariat (− on RFND) → agencyCost (commission clawback)
 * - Frais → airlinePenalty kept from refund
 *
 * Client receives = refundGross − agencyCost
 * Client cost vs original TKT = originalTicketFare − clientReceived
 * EXCH fees are listed separately (not folded into clientCost).
 *
 * Fixtures: DFSMLU (agency 5, received 46.5, cost 160),
 * FKLQNM (13.85 / 292.95 / 107.25 + EXCH 111.6),
 * OJLRGS (3.8 / 190.2 / 818.05).
 */
export type EthRefundBreakdown = {
  kind:
    | "annule_sans_penalite"
    | "rembourse_sans_penalite"
    | "rembourse_avec_penalite";
  /** |Montant| on RFND line(s). */
  refundGross: number;
  /** |Commissariat| clawback on RFND — cost to the agency. */
  agencyCost: number;
  /** What the client actually gets back. */
  clientReceived: number;
  /** Frais on RFND — airline penalty kept. */
  airlinePenalty: number;
  /** Sum of positive TKT nets (excludes EXCH). */
  originalTicketFare: number;
  /** Sum of positive EXCH nets. */
  exchangeFees: number;
  /** originalTicketFare − clientReceived. */
  clientCost: number;
  /** originalTicketFare + exchangeFees − clientReceived. */
  clientCostTotal: number;
  /** True when Commissariat/Frais were not stored on the charge (pre-import). */
  incompleteFees: boolean;
};

function chargeOriginalStatus(c: {
  statusCode: string;
  originalStatus?: string | null;
  rawPayload?: unknown;
}): string {
  const fromField = String(c.originalStatus || "")
    .trim()
    .toUpperCase();
  if (fromField) return fromField;
  const raw =
    c.rawPayload &&
    typeof c.rawPayload === "object" &&
    !Array.isArray(c.rawPayload)
      ? (c.rawPayload as Record<string, unknown>)
      : null;
  const fromRaw = String(raw?.["Original Status"] || "")
    .trim()
    .toUpperCase();
  if (fromRaw) return fromRaw;
  return String(c.statusCode || "")
    .trim()
    .toUpperCase();
}

function payloadNumber(
  raw: Record<string, unknown> | null,
  keys: string[]
): number | null {
  if (!raw) return null;
  for (const k of keys) {
    const v = raw[k];
    if (v == null || String(v).trim() === "") continue;
    const n = Number(String(v).replace(/\s/g, "").replace(",", "."));
    if (Number.isFinite(n)) return n;
  }
  return null;
}

export function analyzeEthRefundBreakdown(
  charges: Array<{
    statusCode: string;
    netFare: number;
    originalStatus?: string | null;
    rawPayload?: unknown;
  }>
): EthRefundBreakdown | null {
  const rfndCharges = charges.filter((c) => {
    const o = chargeOriginalStatus(c);
    const s = String(c.statusCode || "")
      .trim()
      .toUpperCase();
    return o === "RFND" || o === "REFUND" || s === "RFND" || s === "REFUND";
  });

  const voidCycle = analyzeVoidCycle(charges);
  const hasRfnd = rfndCharges.length > 0;

  // Full cancel / void without RFND — annulé sans pénalité.
  if (!hasRfnd) {
    if (!voidCycle.fullyReversed || voidCycle.positiveFare < 0.005) {
      return null;
    }
    return {
      kind: "annule_sans_penalite",
      refundGross: voidCycle.negativeFareAbs,
      agencyCost: 0,
      clientReceived: voidCycle.negativeFareAbs,
      airlinePenalty: 0,
      originalTicketFare: voidCycle.positiveFare,
      exchangeFees: 0,
      clientCost: 0,
      clientCostTotal: 0,
      incompleteFees: false,
    };
  }

  let refundGross = 0;
  let agencyCost = 0;
  let airlinePenalty = 0;
  let sawFeeFields = false;

  for (const c of rfndCharges) {
    refundGross = round2(refundGross + Math.abs(Number(c.netFare || 0)));
    const raw =
      c.rawPayload &&
      typeof c.rawPayload === "object" &&
      !Array.isArray(c.rawPayload)
        ? (c.rawPayload as Record<string, unknown>)
        : null;
    // Prefer dedicated ETH columns (post-import). Legacy rows only have Comm.=0.
    const hasEthFeeKeys =
      !!raw &&
      (("Commissariat" in raw &&
        String(raw.Commissariat ?? "").trim() !== "") ||
        ("Frais" in raw && String(raw.Frais ?? "").trim() !== ""));
    if (hasEthFeeKeys) sawFeeFields = true;
    const comm = payloadNumber(raw, ["Commissariat"]);
    const frais = payloadNumber(raw, ["Frais"]);
    if (comm != null) {
      // Clawback is negative on RFND in source; store abs as agency cost.
      agencyCost = round2(agencyCost + Math.abs(comm));
    } else if (hasEthFeeKeys) {
      const commAbs = payloadNumber(raw, ["Comm."]);
      if (commAbs != null) {
        agencyCost = round2(agencyCost + Math.abs(commAbs));
      }
    }
    if (frais != null) {
      airlinePenalty = round2(airlinePenalty + Math.abs(frais));
    }
  }

  // Prefer TKT-only original (exclude EXCH) — matches ops: cost vs issued ticket.
  let originalTicketFare = 0;
  let exchangeFees = 0;
  for (const c of charges) {
    const o = chargeOriginalStatus(c);
    const net = Number(c.netFare || 0);
    if (net <= 0.005) continue;
    if (o === "EXCH") {
      exchangeFees = round2(exchangeFees + net);
      continue;
    }
    if (
      o === "TKT" ||
      o === "ETKT" ||
      o === "BG00" ||
      o === "FL00"
    ) {
      originalTicketFare = round2(originalTicketFare + net);
    }
  }
  if (originalTicketFare < 0.005) {
    originalTicketFare = round2(
      Math.max(0, voidCycle.positiveFare - exchangeFees)
    );
  }

  const clientReceived = round2(Math.max(0, refundGross - agencyCost));
  const clientCost = round2(Math.max(0, originalTicketFare - clientReceived));
  const clientCostTotal = round2(
    Math.max(0, originalTicketFare + exchangeFees - clientReceived)
  );

  const noPenalty =
    airlinePenalty < 0.005 &&
    agencyCost < 0.005 &&
    clientCost < 1;

  return {
    kind: noPenalty ? "rembourse_sans_penalite" : "rembourse_avec_penalite",
    refundGross,
    agencyCost,
    clientReceived,
    airlinePenalty,
    originalTicketFare,
    exchangeFees,
    clientCost,
    clientCostTotal,
    incompleteFees: !sawFeeFields,
  };
}

/** Ordered unique status labels for aperçu (prefer airline original: TKT not ETKT). */
export function lifecycleChainLabels(
  charges: Array<{
    statusCode: string;
    originalStatus?: string | null;
  }>
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const c of charges) {
    let raw = String(c.originalStatus || c.statusCode || "")
      .trim()
      .toUpperCase();
    if (raw === "ETKT") raw = "TKT";
    if (raw === "VOIDED") raw = "VOID";
    if (raw === "REFUND") raw = "RFND";
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    out.push(raw);
  }
  return out;
}

/**
 * Derive billable amount + account status from charge lines.
 * Dictionary-driven: HOLD/CXL timeline-only; POLICY_PENDING quarantined
 * (excluded from créance); REFUND/RFND → REFUNDED.
 *
 * VOID alone does **not** force VOIDED: signed net of the document cycle wins.
 * Issue → VOID → reissue ETKT (+ CH80) stays ACTIVE with residual due
 * (e.g. AFV5SG / AFSDX7). Only a ~0 net (full cancel) is VOIDED.
 * Never abs()/force-zero a negative balance without void/refund evidence.
 */
export function accountTotalsFromCharges(
  charges: { statusCode: string; netFare: number }[],
  source: StatusSource = "ANY"
): {
  amountDue: number;
  status: AccountStatusValue;
  quarantinedCodes?: string[];
} {
  const quarantinedCodes: string[] = [];
  for (const c of charges) {
    const cl = classifyStatusCode(c.statusCode, source);
    if (cl.quarantine) quarantinedCodes.push(cl.code || String(c.statusCode));
  }

  const holdCharges = charges.filter(
    (c) => String(c.statusCode || "").toUpperCase() === "HOLD"
  );
  const billableCharges = charges.filter((c) =>
    isBillableStatusCode(c.statusCode, source)
  );
  const billableSum = round2(
    billableCharges.reduce((s, c) => s + Number(c.netFare || 0), 0)
  );
  const hasRfnd = billableCharges.some((c) => {
    const s = String(c.statusCode || "").toUpperCase();
    return s === "RFND" || s === "REFUND";
  });
  const hasCxl = charges.some(
    (c) => String(c.statusCode || "").toUpperCase() === "CXL"
  );
  const onlyNonBillable =
    charges.length > 0 && billableCharges.length === 0;

  if (onlyNonBillable && holdCharges.length > 0 && !hasCxl) {
    return {
      amountDue: round2(
        Math.abs(holdCharges.reduce((s, c) => s + Number(c.netFare || 0), 0))
      ),
      status: "HOLD",
      quarantinedCodes: quarantinedCodes.length ? quarantinedCodes : undefined,
    };
  }
  if (onlyNonBillable && hasCxl) {
    return {
      amountDue: 0,
      status: "VOIDED",
      quarantinedCodes: quarantinedCodes.length ? quarantinedCodes : undefined,
    };
  }
  if (hasRfnd) {
    // Keep non-negative due; do not invent debt via abs of negative residual.
    const due = round2(billableSum);
    return {
      amountDue: due < 0 ? 0 : due,
      status: "REFUNDED",
      quarantinedCodes: quarantinedCodes.length ? quarantinedCodes : undefined,
    };
  }
  // Full cancel / void cycle nets to ~0 → VOIDED. Residual after void+reissue → ACTIVE.
  if (Math.abs(billableSum) < 0.005) {
    return {
      amountDue: 0,
      status: "VOIDED",
      quarantinedCodes: quarantinedCodes.length ? quarantinedCodes : undefined,
    };
  }
  if (billableSum < 0) {
    // Over-voided without refund code — do not invent a credit créance.
    return {
      amountDue: 0,
      status: "VOIDED",
      quarantinedCodes: quarantinedCodes.length ? quarantinedCodes : undefined,
    };
  }
  return {
    amountDue: billableSum,
    status: "ACTIVE",
    quarantinedCodes: quarantinedCodes.length ? quarantinedCodes : undefined,
  };
}

export function paymentFieldsFromCharges(opts: {
  amountDue: number;
  amountPaid: number;
  /** When set (HOLD / REFUNDED from Air Congo / Ethiopian), overrides amount-based status */
  accountStatus?: AccountStatusValue | string;
}): {
  status: AccountStatusValue;
  paymentStatus: Extract<
    PaymentStatus,
    "UNPAID" | "PARTIAL" | "PAID" | "VOIDED"
  >;
  balance: number;
} {
  const accountStatus = normalizeAccountStatus(opts.accountStatus);
  if (accountStatus === "HOLD") {
    return {
      status: "HOLD",
      paymentStatus: "VOIDED",
      balance: 0,
    };
  }
  if (accountStatus === "REFUNDED") {
    return {
      status: "REFUNDED",
      paymentStatus: "VOIDED",
      balance: 0,
    };
  }
  const amountDue = round2(opts.amountDue);
  const amountPaid = round2(opts.amountPaid);
  const isVoid =
    accountStatus === "VOIDED" || Math.abs(amountDue) < 0.005;
  if (isVoid) {
    return { status: "VOIDED", paymentStatus: "VOIDED", balance: 0 };
  }
  const balance = round2(amountDue - amountPaid);
  if (amountPaid <= 0) {
    return { status: "ACTIVE", paymentStatus: "UNPAID", balance };
  }
  if (amountPaid + 0.005 >= amountDue) {
    return { status: "ACTIVE", paymentStatus: "PAID", balance: 0 };
  }
  return { status: "ACTIVE", paymentStatus: "PARTIAL", balance };
}

export function mergeTicketNos(
  existing: unknown,
  incoming: string[]
): string[] {
  const set = new Set<string>();
  if (Array.isArray(existing)) {
    for (const t of existing) {
      if (t) set.add(String(t));
    }
  }
  for (const t of incoming) {
    if (t) set.add(String(t));
  }
  return Array.from(set);
}
