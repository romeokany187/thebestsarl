import { PaymentStatus, type Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getTicketTotalAmount } from "@/lib/ticket-pricing";
import { buildTicketReceivableBalance, type TicketSaleForBalance } from "@/lib/ticket-payment-balance";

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

export type BilletteriePaymentSyncInput = {
  ticketId: string;
  ticketNumber: string;
  excelPaidAmount: number;
  excelPaidAt: Date | null;
  dryRun?: boolean;
};

export type BilletteriePaymentSyncResult = {
  action: "NONE" | "SYNC" | "SKIPPED_NO_RATE" | "SKIPPED_NO_AMOUNT";
  delta: number;
  message: string;
};

/** Crée un paiement manquant si le fichier Excel indique un encaissement supérieur au système. */
export async function syncTicketPaymentFromBilletterie(
  input: BilletteriePaymentSyncInput,
): Promise<BilletteriePaymentSyncResult> {
  if (!Number.isFinite(input.excelPaidAmount) || input.excelPaidAmount <= 0) {
    return { action: "SKIPPED_NO_AMOUNT", delta: 0, message: "Aucun montant paiement dans le fichier." };
  }

  const ticket = await prisma.ticketSale.findUnique({
    where: { id: input.ticketId },
    include: { payments: true },
  });

  if (!ticket) {
    return { action: "NONE", delta: 0, message: "Billet introuvable." };
  }

  // On ne touche que les billets non payés / partiels ; un billet déjà PAID est laissé intact.
  if (ticket.paymentStatus === PaymentStatus.PAID) {
    return { action: "NONE", delta: 0, message: "Billet déjà payé en système — aucun paiement ajouté." };
  }

  const balance = buildTicketReceivableBalance(ticket as TicketSaleForBalance);
  const delta = Number((input.excelPaidAmount - balance.paidAmount).toFixed(2));
  if (delta <= 0.01) {
    return { action: "NONE", delta: 0, message: "Paiement déjà à jour dans le système." };
  }

  const paidAt = input.excelPaidAt && !Number.isNaN(input.excelPaidAt.getTime())
    ? input.excelPaidAt
    : ticket.soldAt;
  const fxRate = await resolveFxRateUsdToCdf(paidAt);
  if (!fxRate || fxRate <= 0) {
    return {
      action: "SKIPPED_NO_RATE",
      delta,
      message: `Taux du jour manquant pour synchroniser ${delta.toFixed(2)} USD (${toKinshasaDateKey(paidAt)}).`,
    };
  }

  const dayKey = toKinshasaDateKey(paidAt);
  const externalKey = `BILLETTERIE:${input.ticketNumber.trim().toUpperCase()}:${dayKey}:${delta.toFixed(2)}`;
  const reference = `BILL-${input.ticketNumber.trim().toUpperCase()}-${dayKey}`.slice(0, 120);

  if (input.dryRun) {
    return {
      action: "SYNC",
      delta,
      message: `Paiement à synchroniser: +${delta.toFixed(2)} USD le ${dayKey}.`,
    };
  }

  const existingKey = await prisma.payment.findUnique({
    where: { importExternalKey: externalKey },
    select: { id: true },
  }).catch(() => null);

  if (existingKey) {
    return { action: "NONE", delta: 0, message: "Paiement import déjà enregistré." };
  }

  const currency = (ticket.currency ?? "USD").toUpperCase() === "CDF" ? "CDF" : "USD";
  const amountUsd = currency === "USD" ? delta : delta / fxRate;
  const amountCdf = currency === "CDF" ? delta : delta * fxRate;
  const totalDue = getTicketTotalAmount(ticket);
  const nextPaid = balance.paidAmount + delta;

  await prisma.$transaction(async (tx) => {
    await tx.payment.create({
      data: {
        ticketId: ticket.id,
        amount: delta,
        currency,
        fxRateUsdToCdf: fxRate,
        amountUsd,
        amountCdf,
        method: "IMPORT_BILLETTERIE",
        reference,
        paidAt,
        importSource: "BILLETTERIE_EXCEL",
        importExternalKey: externalKey,
      },
    });
    await tx.ticketSale.update({
      where: { id: ticket.id },
      data: { paymentStatus: computePaymentStatus(totalDue, nextPaid) },
    });
  }, { timeout: 30_000, maxWait: 10_000 });

  return {
    action: "SYNC",
    delta,
    message: `Paiement synchronisé: +${delta.toFixed(2)} USD le ${dayKey}.`,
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
  return scored[0]?.ticket ?? null;
}

export type TxClient = Prisma.TransactionClient;
