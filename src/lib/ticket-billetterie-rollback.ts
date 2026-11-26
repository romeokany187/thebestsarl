import { PaymentStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getTicketTotalAmount } from "@/lib/ticket-pricing";
import { buildTicketReceivableBalance, type TicketSaleForBalance } from "@/lib/ticket-payment-balance";

function computePaymentStatus(totalDue: number, totalPaid: number): PaymentStatus {
  if (totalPaid <= 0) return PaymentStatus.UNPAID;
  if (totalPaid + 0.0001 >= totalDue) return PaymentStatus.PAID;
  return PaymentStatus.PARTIAL;
}

function startOfUtcDay(date = new Date()) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 0, 0, 0, 0));
}

function endOfUtcDay(date = new Date()) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 23, 59, 59, 999));
}

export type BilletterieRollbackResult = {
  dryRun: boolean;
  day: string;
  paymentsRemoved: number;
  ticketsRemoved: number;
  depositMovementsRemoved: number;
  ticketsPaymentStatusReset: number;
  paymentIds: string[];
  ticketIds: string[];
  ticketNumbers: string[];
  message: string;
};

/**
 * Annule les effets identifiables d'un import BILLETTERIE sur une journée :
 * - paiements importSource=BILLETTERIE_EXCEL
 * - billets marqués IMPORT_BILLETTERIE:... (notes)
 * - mouvements dépôt liés à ces billets
 *
 * Ne peut PAS restaurer des billets supprimés par « Remplacer… » sans sauvegarde DB.
 */
export async function rollbackBilletterieImport(options?: {
  day?: string;
  dryRun?: boolean;
}): Promise<BilletterieRollbackResult> {
  const dryRun = options?.dryRun ?? true;
  const dayKey = options?.day?.trim() || new Date().toISOString().slice(0, 10);
  const dayStart = startOfUtcDay(new Date(`${dayKey}T00:00:00.000Z`));
  const dayEnd = endOfUtcDay(dayStart);

  const [importPayments, taggedTickets, dayCreatedTickets, createAudits, importExecLogs] = await Promise.all([
    prisma.payment.findMany({
      where: {
        importSource: "BILLETTERIE_EXCEL",
        createdAt: { gte: dayStart, lte: dayEnd },
      },
      select: { id: true, ticketId: true, amount: true, reference: true },
    }),
    prisma.ticketSale.findMany({
      where: {
        createdAt: { gte: dayStart, lte: dayEnd },
        notes: { contains: "IMPORT_BILLETTERIE:" },
      },
      select: {
        id: true,
        ticketNumber: true,
        amount: true,
        notes: true,
        createdAt: true,
      },
    }),
    prisma.ticketSale.findMany({
      where: { createdAt: { gte: dayStart, lte: dayEnd } },
      select: {
        id: true,
        ticketNumber: true,
        amount: true,
        notes: true,
        createdAt: true,
      },
    }),
    prisma.auditLog.findMany({
      where: {
        action: "TICKET_CREATED",
        entityType: "TICKET_SALE",
        createdAt: { gte: dayStart, lte: dayEnd },
      },
      select: { payload: true },
    }),
    prisma.auditLog.findMany({
      where: {
        action: "TICKET_IMPORT_EXECUTED",
        entityType: "TICKET_IMPORT",
        createdAt: { gte: dayStart, lte: dayEnd },
      },
      select: { id: true, createdAt: true, payload: true },
      orderBy: { createdAt: "asc" },
    }),
  ]);

  const auditedTicketNumbers = new Set<string>();
  for (const log of createAudits) {
    const payload = (log.payload && typeof log.payload === "object" && !Array.isArray(log.payload)
      ? log.payload
      : {}) as Record<string, unknown>;
    const details = (payload.details && typeof payload.details === "object" && !Array.isArray(payload.details)
      ? payload.details
      : {}) as Record<string, unknown>;
    if (typeof details.ticketNumber === "string" && details.ticketNumber.trim()) {
      auditedTicketNumbers.add(details.ticketNumber.trim().toUpperCase());
    }
  }

  const hadImportExecution = importExecLogs.length > 0;
  // Billets créés le jour même sans audit TICKET_CREATED = très probablement créés par import Excel
  // (l'encodage manuel écrit toujours un audit). Uniquement si un import réel a bien eu lieu ce jour-là.
  const inferredImportTickets = hadImportExecution
    ? dayCreatedTickets.filter((ticket) => {
      if (ticket.notes?.includes("IMPORT_BILLETTERIE:")) return true;
      return !auditedTicketNumbers.has(ticket.ticketNumber.trim().toUpperCase());
    })
    : taggedTickets;

  const importedTicketsMap = new Map<string, (typeof dayCreatedTickets)[number]>();
  for (const ticket of [...taggedTickets, ...inferredImportTickets]) {
    importedTicketsMap.set(ticket.id, ticket);
  }
  const importedTickets = Array.from(importedTicketsMap.values());

  const ticketIdsFromPayments = Array.from(new Set(importPayments.map((payment) => payment.ticketId)));
  const ticketIdsToDelete = importedTickets.map((ticket) => ticket.id);
  const affectedTicketIds = Array.from(new Set([...ticketIdsFromPayments, ...ticketIdsToDelete]));

  const depositMovements = affectedTicketIds.length > 0
    ? await prisma.airlineDepositMovement.findMany({
      where: {
        OR: [
          { ticketSaleId: { in: ticketIdsToDelete } },
          {
            createdAt: { gte: dayStart, lte: dayEnd },
            reference: { startsWith: "REMIMPORT " },
          },
        ],
      },
      select: { id: true, ticketSaleId: true, reference: true },
    })
    : [];

  if (dryRun) {
    return {
      dryRun: true,
      day: dayKey,
      paymentsRemoved: importPayments.length,
      ticketsRemoved: importedTickets.length,
      depositMovementsRemoved: depositMovements.length,
      ticketsPaymentStatusReset: ticketIdsFromPayments.filter((id) => !ticketIdsToDelete.includes(id)).length,
      paymentIds: importPayments.map((payment) => payment.id),
      ticketIds: ticketIdsToDelete,
      ticketNumbers: importedTickets.map((ticket) => ticket.ticketNumber),
      message: `Simulation: ${importPayments.length} paiement(s) BILLETTERIE, ${importedTickets.length} billet(s) importés marqués, ${depositMovements.length} mouvement(s) dépôt à retirer.`,
    };
  }

  await prisma.$transaction(async (tx) => {
    if (depositMovements.length > 0) {
      await tx.airlineDepositMovement.deleteMany({
        where: { id: { in: depositMovements.map((movement) => movement.id) } },
      });
    }

    if (importPayments.length > 0) {
      await tx.payment.deleteMany({
        where: { id: { in: importPayments.map((payment) => payment.id) } },
      });
    }

    if (ticketIdsToDelete.length > 0) {
      await tx.payment.deleteMany({ where: { ticketId: { in: ticketIdsToDelete } } });
      await tx.airlineDepositMovement.deleteMany({ where: { ticketSaleId: { in: ticketIdsToDelete } } });
      await tx.ticketSale.deleteMany({ where: { id: { in: ticketIdsToDelete } } });
    }

    const ticketsToRecalc = ticketIdsFromPayments.filter((id) => !ticketIdsToDelete.includes(id));
    if (ticketsToRecalc.length > 0) {
      const tickets = await tx.ticketSale.findMany({
        where: { id: { in: ticketsToRecalc } },
        include: { payments: true },
      });
      for (const ticket of tickets) {
        const paid = buildTicketReceivableBalance(ticket as TicketSaleForBalance).paidAmount;
        const totalDue = getTicketTotalAmount(ticket);
        await tx.ticketSale.update({
          where: { id: ticket.id },
          data: { paymentStatus: computePaymentStatus(totalDue, paid) },
        });
      }
    }
  }, { timeout: 180_000, maxWait: 30_000 });

  return {
    dryRun: false,
    day: dayKey,
    paymentsRemoved: importPayments.length,
    ticketsRemoved: importedTickets.length,
    depositMovementsRemoved: depositMovements.length,
    ticketsPaymentStatusReset: ticketIdsFromPayments.filter((id) => !ticketIdsToDelete.includes(id)).length,
    paymentIds: importPayments.map((payment) => payment.id),
    ticketIds: ticketIdsToDelete,
    ticketNumbers: importedTickets.map((ticket) => ticket.ticketNumber),
    message: `Rollback effectué: ${importPayments.length} paiement(s), ${importedTickets.length} billet(s) importés, ${depositMovements.length} mouvement(s) dépôt retirés.`,
  };
}
