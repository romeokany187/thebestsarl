import { PaymentStatus, type Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getTicketTotalAmount } from "@/lib/ticket-pricing";
import { buildTicketReceivableBalance, type TicketSaleForBalance } from "@/lib/ticket-payment-balance";
import { scheduleRecouvrementAppSync } from "@/lib/google-sheets-recouvrement";

const BILLETTERIE_IMPORT_SOURCE = "BILLETTERIE_EXCEL";
const BILLETTERIE_IMPORT_METHOD = "IMPORT_BILLETTERIE";

function toKinshasaDateKey(date: Date) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Kinshasa",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function toUtcDay(date: Date) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 0, 0, 0, 0));
}

function toSqlDateTime(date: Date) {
  return date.toISOString().slice(0, 23).replace("T", " ");
}

async function resolveFxRateUsdToCdf(effectiveAt: Date): Promise<number | null> {
  const businessDate = toKinshasaDateKey(effectiveAt);
  const rateDate = toUtcDay(new Date(`${businessDate}T00:00:00.000Z`));

  const exact = await prisma.$queryRawUnsafe<Array<{ exchangeRate: number }>>(`
    SELECT exchangeRate
    FROM \`AccountingDailyRate\`
    WHERE rateDate = '${toSqlDateTime(rateDate)}'
    LIMIT 1
  `).catch(() => []);

  if (exact[0]?.exchangeRate) return Number(exact[0].exchangeRate);

  const fallback = await prisma.$queryRawUnsafe<Array<{ exchangeRate: number }>>(`
    SELECT exchangeRate
    FROM \`AccountingDailyRate\`
    WHERE rateDate <= '${toSqlDateTime(rateDate)}'
    ORDER BY rateDate DESC
    LIMIT 1
  `).catch(() => []);

  return fallback[0]?.exchangeRate ? Number(fallback[0].exchangeRate) : null;
}

function computePaymentStatus(totalDue: number, totalPaid: number): PaymentStatus {
  if (totalPaid <= 0) return PaymentStatus.UNPAID;
  if (totalPaid + 0.0001 >= totalDue) return PaymentStatus.PAID;
  return PaymentStatus.PARTIAL;
}

function normalizePaymentAmount(
  payment: { amount: number; currency: string | null; amountUsd: number | null },
  ticketCurrency: string,
): number {
  const ticketCur = (ticketCurrency ?? "USD").toUpperCase() === "CDF" ? "CDF" : "USD";
  const paymentCur = (payment.currency ?? ticketCur).toUpperCase() === "CDF" ? "CDF" : "USD";
  if (paymentCur === ticketCur) return Number(payment.amount) || 0;
  if (ticketCur === "USD" && payment.amountUsd != null) return Number(payment.amountUsd) || 0;
  return Number(payment.amount) || 0;
}

export type BilletteriePaymentSyncInput = {
  ticketId: string;
  ticketNumber: string;
  /** Montant PAIEMENT de la feuille = total encaissé cible (0 si vide). */
  excelPaidAmount: number | null;
  excelPaidAt: Date | null;
  dryRun?: boolean;
};

export type BilletteriePaymentSyncResult = {
  action: "NONE" | "SYNC" | "SKIPPED_NO_RATE";
  delta: number;
  message: string;
};

/**
 * Aligne les encaissements billetterie sur la colonne PAIEMENT (source de vérité).
 * - Cible = montant Excel (0 si vide / null)
 * - Recrée les paiements importSource=BILLETTERIE_EXCEL pour coller à la cible
 * - Ne supprime pas les paiements caisse manuels ; s'ils dépassent la cible, alerte
 */
export async function syncTicketPaymentFromBilletterie(
  input: BilletteriePaymentSyncInput,
): Promise<BilletteriePaymentSyncResult> {
  const targetPaid = Number.isFinite(input.excelPaidAmount)
    ? Math.max(0, Number((input.excelPaidAmount as number).toFixed(2)))
    : 0;

  const ticket = await prisma.ticketSale.findUnique({
    where: { id: input.ticketId },
    include: {
      payments: {
        select: {
          id: true,
          amount: true,
          currency: true,
          amountUsd: true,
          importSource: true,
        },
      },
    },
  });

  if (!ticket) {
    return { action: "NONE", delta: 0, message: "Billet introuvable." };
  }

  const ticketCurrency = (ticket.currency ?? "USD").toUpperCase() === "CDF" ? "CDF" : "USD";
  const importPayments = ticket.payments.filter((payment) => payment.importSource === BILLETTERIE_IMPORT_SOURCE);
  const nonImportPayments = ticket.payments.filter((payment) => payment.importSource !== BILLETTERIE_IMPORT_SOURCE);

  const nonImportPaid = Number(
    nonImportPayments
      .reduce((sum, payment) => sum + normalizePaymentAmount(payment, ticketCurrency), 0)
      .toFixed(2),
  );
  const currentImportPaid = Number(
    importPayments
      .reduce((sum, payment) => sum + normalizePaymentAmount(payment, ticketCurrency), 0)
      .toFixed(2),
  );
  const currentPaid = Number((nonImportPaid + currentImportPaid).toFixed(2));

  // Partie billetterie nécessaire pour atteindre la cible sans toucher à la caisse manuelle.
  const desiredImportPaid = Math.max(0, Number((targetPaid - nonImportPaid).toFixed(2)));
  const delta = Number((desiredImportPaid - currentImportPaid).toFixed(2));
  const totalDue = getTicketTotalAmount(ticket);
  const nextPaid = Number((nonImportPaid + desiredImportPaid).toFixed(2));
  const nextStatus = computePaymentStatus(totalDue, nextPaid);
  const statusAlreadyOk = ticket.paymentStatus === nextStatus;

  if (Math.abs(delta) < 0.015 && Math.abs(currentPaid - nextPaid) < 0.015 && statusAlreadyOk) {
    if (nonImportPaid > targetPaid + 0.01) {
      return {
        action: "NONE",
        delta: 0,
        message: `Paiement déjà aligné côté import ; encaissements manuels (${nonImportPaid.toFixed(2)}) > cible Excel (${targetPaid.toFixed(2)}).`,
      };
    }
    return { action: "NONE", delta: 0, message: "Paiement déjà à jour dans le système." };
  }

  const paidAt = input.excelPaidAt && !Number.isNaN(input.excelPaidAt.getTime())
    ? input.excelPaidAt
    : ticket.soldAt;

  if (desiredImportPaid > 0) {
    const fxRate = await resolveFxRateUsdToCdf(paidAt);
    if (!fxRate || fxRate <= 0) {
      return {
        action: "SKIPPED_NO_RATE",
        delta,
        message: `Taux du jour manquant pour synchroniser ${desiredImportPaid.toFixed(2)} USD (${toKinshasaDateKey(paidAt)}).`,
      };
    }
  }

  const dayKey = toKinshasaDateKey(paidAt);
  const warning = nonImportPaid > targetPaid + 0.01
    ? ` Encaissements manuels (${nonImportPaid.toFixed(2)}) > cible Excel (${targetPaid.toFixed(2)}) — non modifiés.`
    : "";

  if (input.dryRun) {
    return {
      action: "SYNC",
      delta,
      message: `Paiement Excel → système: cible ${targetPaid.toFixed(2)} (import ${currentImportPaid.toFixed(2)} → ${desiredImportPaid.toFixed(2)}).${warning}`,
    };
  }

  const fxRate = desiredImportPaid > 0 ? await resolveFxRateUsdToCdf(paidAt) : 1;
  if (desiredImportPaid > 0 && (!fxRate || fxRate <= 0)) {
    return {
      action: "SKIPPED_NO_RATE",
      delta,
      message: `Taux du jour manquant pour synchroniser ${desiredImportPaid.toFixed(2)} USD (${dayKey}).`,
    };
  }

  const amountUsd = ticketCurrency === "USD" ? desiredImportPaid : desiredImportPaid / (fxRate as number);
  const amountCdf = ticketCurrency === "CDF" ? desiredImportPaid : desiredImportPaid * (fxRate as number);
  const externalKey = `BILLETTERIE:${input.ticketNumber.trim().toUpperCase()}:${dayKey}:TARGET:${desiredImportPaid.toFixed(2)}`;
  const reference = `BILL-${input.ticketNumber.trim().toUpperCase()}-${dayKey}`.slice(0, 120);

  await prisma.$transaction(async (tx) => {
    if (importPayments.length > 0) {
      await tx.payment.deleteMany({
        where: {
          ticketId: ticket.id,
          importSource: BILLETTERIE_IMPORT_SOURCE,
        },
      });
    }

    if (desiredImportPaid > 0.009) {
      await tx.payment.create({
        data: {
          ticketId: ticket.id,
          amount: desiredImportPaid,
          currency: ticketCurrency,
          fxRateUsdToCdf: fxRate as number,
          amountUsd,
          amountCdf,
          method: BILLETTERIE_IMPORT_METHOD,
          reference,
          paidAt,
          importSource: BILLETTERIE_IMPORT_SOURCE,
          importExternalKey: externalKey,
        },
      });
    }

    await tx.ticketSale.update({
      where: { id: ticket.id },
      data: { paymentStatus: nextStatus },
    });
  }, { timeout: 30_000, maxWait: 10_000 });

  scheduleRecouvrementAppSync({
    reason: `billetterie-payment:${input.ticketNumber}:${nextStatus}`,
  });

  return {
    action: "SYNC",
    delta,
    message: `Paiement aligné sur Excel: ${targetPaid.toFixed(2)} (statut ${nextStatus}).${warning}`,
  };
}

export type BilletterieTicketUpdateInput = {
  ticketId: string;
  data: Prisma.TicketSaleUncheckedUpdateInput;
  dryRun?: boolean;
};

export type BilletterieTicketUpdateResult = {
  action: "NONE" | "UPDATED";
  changedFields: string[];
  message: string;
};

const TRACKED_TICKET_FIELDS = [
  "customerName",
  "route",
  "travelClass",
  "travelDate",
  "soldAt",
  "amount",
  "baseFareAmount",
  "currency",
  "airlineId",
  "sellerId",
  "sellerName",
  "saleNature",
  "payerName",
  "agencyMarkupAmount",
  "commissionBaseAmount",
  "commissionCalculationStatus",
  "commissionRateUsed",
  "commissionAmount",
  "commissionModeApplied",
] as const;

function valuesEqual(a: unknown, b: unknown): boolean {
  if (a instanceof Date && b instanceof Date) {
    return a.getTime() === b.getTime();
  }
  if (a instanceof Date || b instanceof Date) {
    const aTime = a instanceof Date ? a.getTime() : a ? new Date(String(a)).getTime() : NaN;
    const bTime = b instanceof Date ? b.getTime() : b ? new Date(String(b)).getTime() : NaN;
    return aTime === bTime;
  }
  if (typeof a === "number" || typeof b === "number") {
    const an = typeof a === "number" ? a : Number(a);
    const bn = typeof b === "number" ? b : Number(b);
    if (Number.isFinite(an) && Number.isFinite(bn)) {
      return Math.abs(an - bn) < 0.015;
    }
  }
  const as = a == null ? "" : String(a);
  const bs = b == null ? "" : String(b);
  return as === bs;
}

/** Met à jour un billet existant avec les valeurs de la feuille (Excel = source). */
export async function updateTicketFromBilletterie(
  input: BilletterieTicketUpdateInput,
): Promise<BilletterieTicketUpdateResult> {
  const existing = await prisma.ticketSale.findUnique({ where: { id: input.ticketId } });
  if (!existing) {
    return { action: "NONE", changedFields: [], message: "Billet introuvable." };
  }

  const patch: Prisma.TicketSaleUncheckedUpdateInput = {};
  const changedFields: string[] = [];

  for (const field of TRACKED_TICKET_FIELDS) {
    if (!(field in input.data)) continue;
    const nextValue = input.data[field];
    if (nextValue === undefined) continue;
    const currentValue = existing[field as keyof typeof existing];
    if (!valuesEqual(currentValue, nextValue)) {
      (patch as Record<string, unknown>)[field] = nextValue;
      changedFields.push(field);
    }
  }

  if (changedFields.length === 0) {
    return { action: "NONE", changedFields: [], message: "Fiche billet déjà alignée sur Excel." };
  }

  if (input.dryRun) {
    return {
      action: "UPDATED",
      changedFields,
      message: `Mise à jour billet: ${changedFields.join(", ")}.`,
    };
  }

  await prisma.ticketSale.update({
    where: { id: input.ticketId },
    data: patch,
  });

  return {
    action: "UPDATED",
    changedFields,
    message: `Billet mis à jour depuis Excel (${changedFields.join(", ")}).`,
  };
}

export type ExistingTicketForImport = {
  id: string;
  ticketNumber: string;
  customerName: string;
  amount: number;
  soldAt: Date;
  paymentStatus: PaymentStatus;
  paidAmount: number;
};

/** ABC-1 / ABC-2 → ABC (suffixe d'incrément import). */
export function basePnrKey(ticketNumber: string): string {
  const key = ticketNumber.trim().toUpperCase();
  const match = key.match(/^(.*)-(\d+)$/);
  return match?.[1] ? match[1] : key;
}

/**
 * Prochain numéro pour un billet supplémentaire : PNR-1, PNR-2, …
 * (le premier billet garde le PNR brut).
 */
export function allocateIncrementedPnr(
  basePnr: string,
  existingForBase: ExistingTicketForImport[],
  reservedNumbers: Set<string>,
): string {
  const base = basePnr.trim().toUpperCase();
  const used = new Set<string>(
    existingForBase.map((ticket) => ticket.ticketNumber.trim().toUpperCase()),
  );
  for (const value of reservedNumbers) {
    used.add(value.trim().toUpperCase());
  }

  let n = 1;
  while (used.has(`${base}-${n}`)) {
    n += 1;
  }
  const next = `${base}-${n}`;
  reservedNumbers.add(next);
  return next;
}

export async function loadExistingTicketsByPnr(): Promise<Map<string, ExistingTicketForImport[]>> {
  const tickets = await prisma.ticketSale.findMany({
    select: {
      id: true,
      ticketNumber: true,
      customerName: true,
      amount: true,
      soldAt: true,
      paymentStatus: true,
      payments: { select: { amount: true, currency: true, amountUsd: true } },
    },
    orderBy: [{ soldAt: "asc" }, { createdAt: "asc" }],
  });

  const map = new Map<string, ExistingTicketForImport[]>();
  for (const ticket of tickets) {
    const key = basePnrKey(ticket.ticketNumber);
    const paidAmount = buildTicketReceivableBalance(ticket as TicketSaleForBalance).paidAmount;
    const list = map.get(key) ?? [];
    list.push({
      id: ticket.id,
      ticketNumber: ticket.ticketNumber,
      customerName: ticket.customerName,
      amount: ticket.amount,
      soldAt: ticket.soldAt,
      paymentStatus: ticket.paymentStatus,
      paidAmount,
    });
    map.set(key, list);
  }

  for (const list of map.values()) {
    list.sort((a, b) => {
      const aKey = a.ticketNumber.trim().toUpperCase();
      const bKey = b.ticketNumber.trim().toUpperCase();
      const aBase = basePnrKey(a.ticketNumber);
      const bBase = basePnrKey(b.ticketNumber);
      const aSuffix = aKey === aBase ? 0 : Number(aKey.slice(aBase.length + 1)) || 0;
      const bSuffix = bKey === bBase ? 0 : Number(bKey.slice(bBase.length + 1)) || 0;
      if (aSuffix !== bSuffix) return aSuffix - bSuffix;
      return a.soldAt.getTime() - b.soldAt.getTime();
    });
  }

  return map;
}

/** Choisit le billet système le plus proche pour une occurrence fichier. */
export function pickExistingTicketForOccurrence(
  candidates: ExistingTicketForImport[],
  usedIds: Set<string>,
  hint: { customerName: string; amount: number; soldAt: Date },
): ExistingTicketForImport | null {
  const available = candidates.filter((ticket) => !usedIds.has(ticket.id));
  if (available.length === 0) return null;

  const normalize = (value: string) => value.trim().toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const hintName = normalize(hint.customerName);
  const hintDay = hint.soldAt.toISOString().slice(0, 10);

  const scored = available.map((ticket) => {
    let score = 0;
    if (normalize(ticket.customerName) === hintName) score += 5;
    if (Math.abs(ticket.amount - hint.amount) < 0.02) score += 3;
    if (ticket.soldAt.toISOString().slice(0, 10) === hintDay) score += 2;
    return { ticket, score };
  });

  scored.sort((a, b) => b.score - a.score || a.ticket.soldAt.getTime() - b.ticket.soldAt.getTime());
  const best = scored[0];
  if (!best) return null;
  // Score < 2 : même PNR mais aucun signal (nom / montant / date) → ne pas écraser un ancien dossier.
  // L'import créera plutôt un billet supplémentaire (PNR-1, …) après confirmation / auto-confirm Sheets.
  if (best.score < 2) return null;
  return best.ticket;
}

export type TxClient = Prisma.TransactionClient;
