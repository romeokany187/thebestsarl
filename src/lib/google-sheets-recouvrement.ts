import { PaymentStatus } from "@prisma/client";
import {
  getGoogleSheetsAccessToken,
  getGoogleSheetsServiceAccountConfig,
} from "@/lib/google-sheets-auth";
import { prisma } from "@/lib/prisma";
import { buildTicketReceivableBalance } from "@/lib/ticket-payment-balance";
import { TICKET_PAYMENT_SELECT } from "@/lib/ticket-recovery-dispatch";

export const RECOUVREMENT_APP_SHEET_NAME = "RECOUVREMENT_APP";

const HEADER = [
  "DATE DE PAIEMENT",
  "DATE D'EMISION",
  "Date de vol",
  "NOM DU PASSAGER",
  "COMPAGNIE",
  "ITINÉRAIRE",
  "PNR",
  "ID DE L'AGENT",
  "NOM DE L'AGENT",
  "PAYANT",
  "MONTANT",
  "PAIEMENT",
  "ECART/COMMISSION",
  "STATUT",
  "OBSERVATIONS",
  "CLOTURE",
] as const;

function quoteSheetRange(sheetName: string, a1Range = "A:Z") {
  const escaped = sheetName.replace(/'/g, "''");
  return `'${escaped}'!${a1Range}`;
}

function formatKinshasaDate(date: Date | null | undefined): string {
  if (!date || Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("fr-FR", {
    timeZone: "Africa/Kinshasa",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(date);
}

function formatMoneyUsd(amount: number): string {
  const fixed = Number(amount.toFixed(2));
  const [intPart, decPart = "00"] = String(Math.abs(fixed)).split(".");
  const withSpaces = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  const sign = fixed < 0 ? "-" : "";
  return `${sign}$${withSpaces},${decPart.padEnd(2, "0").slice(0, 2)}`;
}

function statusLabel(status: PaymentStatus): string {
  if (status === PaymentStatus.PARTIAL) return "PARTIELLEMENT";
  if (status === PaymentStatus.PAID) return "PAYÉ";
  return "NON PAYÉ";
}

async function ensureRecouvrementAppSheet(spreadsheetId: string, accessToken: string) {
  const metaResponse = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}?fields=sheets.properties(sheetId,title)`,
    { headers: { Authorization: `Bearer ${accessToken}` } },
  );
  const meta = await metaResponse.json().catch(() => null) as {
    sheets?: Array<{ properties?: { sheetId?: number; title?: string } }>;
    error?: { message?: string };
  } | null;

  if (!metaResponse.ok) {
    throw new Error(meta?.error?.message ?? `Lecture métadonnées Sheets impossible (${metaResponse.status}).`);
  }

  const exists = (meta?.sheets ?? []).some(
    (sheet) => (sheet.properties?.title ?? "").trim() === RECOUVREMENT_APP_SHEET_NAME,
  );
  if (exists) return;

  const createResponse = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}:batchUpdate`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        requests: [
          {
            addSheet: {
              properties: {
                title: RECOUVREMENT_APP_SHEET_NAME,
              },
            },
          },
        ],
      }),
    },
  );
  const createBody = await createResponse.json().catch(() => null) as { error?: { message?: string } } | null;
  if (!createResponse.ok) {
    throw new Error(createBody?.error?.message ?? `Création feuille ${RECOUVREMENT_APP_SHEET_NAME} impossible.`);
  }
}

async function clearAndWriteSheetValues(options: {
  spreadsheetId: string;
  sheetName: string;
  accessToken: string;
  values: unknown[][];
}) {
  const range = quoteSheetRange(options.sheetName, "A:P");
  const clearResponse = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(options.spreadsheetId)}/values/${encodeURIComponent(range)}:clear`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${options.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({}),
    },
  );
  if (!clearResponse.ok) {
    const body = await clearResponse.json().catch(() => null) as { error?: { message?: string } } | null;
    throw new Error(body?.error?.message ?? `Effacement ${options.sheetName} impossible (${clearResponse.status}).`);
  }

  const updateResponse = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(options.spreadsheetId)}/values/${encodeURIComponent(range)}?valueInputOption=USER_ENTERED`,
    {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${options.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        range,
        majorDimension: "ROWS",
        values: options.values,
      }),
    },
  );
  const updateBody = await updateResponse.json().catch(() => null) as {
    updatedRows?: number;
    error?: { message?: string };
  } | null;
  if (!updateResponse.ok) {
    throw new Error(updateBody?.error?.message ?? `Écriture ${options.sheetName} impossible (${updateResponse.status}).`);
  }

  return { updatedRows: Number(updateBody?.updatedRows ?? options.values.length) };
}

export type RecouvrementAppSyncResult = {
  spreadsheetId: string;
  sheetName: string;
  openCount: number;
  updatedRows: number;
  dryRun: boolean;
};

let recouvrementSyncTimer: ReturnType<typeof setTimeout> | null = null;
let recouvrementSyncInFlight: Promise<void> | null = null;

/**
 * Planifie un rebuild live de RECOUVREMENT_APP (debounce).
 * Fire-and-forget : n'attend pas la fin pour répondre à l'API paiement.
 */
export function scheduleRecouvrementAppSync(options?: { delayMs?: number; reason?: string }) {
  const config = getGoogleSheetsServiceAccountConfig();
  if (!config.configured) return;

  const delayMs = options?.delayMs ?? 1500;
  if (recouvrementSyncTimer) clearTimeout(recouvrementSyncTimer);

  recouvrementSyncTimer = setTimeout(() => {
    recouvrementSyncTimer = null;
    if (recouvrementSyncInFlight) return;

    recouvrementSyncInFlight = syncRecouvrementAppSheet()
      .then((result) => {
        console.info(
          `[RECOUVREMENT_APP] sync OK (${options?.reason ?? "schedule"}): ${result.openCount} ouverts`,
        );
      })
      .catch((error) => {
        console.error(`[RECOUVREMENT_APP] sync failed (${options?.reason ?? "schedule"})`, error);
      })
      .finally(() => {
        recouvrementSyncInFlight = null;
      });
  }, delayMs);
}

/**
 * Pousse vers RECOUVREMENT_APP les billets NON PAYÉ / PARTIEL depuis l'app.
 * Les billets PAYÉ n'apparaissent pas (retirés au prochain sync).
 */
export async function syncRecouvrementAppSheet(options?: {
  dryRun?: boolean;
  spreadsheetId?: string;
}): Promise<RecouvrementAppSyncResult> {
  const config = getGoogleSheetsServiceAccountConfig();
  const spreadsheetId = (options?.spreadsheetId ?? config.spreadsheetId).trim();
  if (!spreadsheetId) {
    throw new Error("GOOGLE_SHEETS_SPREADSHEET_ID manquant.");
  }

  const tickets = await prisma.ticketSale.findMany({
    include: {
      airline: { select: { code: true, name: true } },
      seller: { select: { name: true } },
      payments: {
        select: {
          ...TICKET_PAYMENT_SELECT,
          paidAt: true,
        },
        orderBy: { paidAt: "desc" },
      },
    },
    orderBy: [{ soldAt: "asc" }, { createdAt: "asc" }],
  });

  const openRows = tickets
    .map((ticket) => {
      const balance = buildTicketReceivableBalance(ticket);
      return { ticket, balance };
    })
    .filter(
      ({ balance }) =>
        balance.computedStatus === PaymentStatus.UNPAID
        || balance.computedStatus === PaymentStatus.PARTIAL,
    );

  const values: unknown[][] = [
    [...HEADER],
    ...openRows.map(({ ticket, balance }) => {
      const lastPaidAt = ticket.payments[0]?.paidAt ?? null;
      const gap = Number((balance.paidAmount - balance.totalTicketAmount).toFixed(2));
      return [
        formatKinshasaDate(lastPaidAt),
        formatKinshasaDate(ticket.soldAt),
        formatKinshasaDate(ticket.travelDate),
        ticket.customerName,
        ticket.airline.name || ticket.airline.code,
        ticket.route,
        ticket.ticketNumber,
        "",
        ticket.sellerName ?? ticket.seller?.name ?? "",
        ticket.payerName ?? "",
        formatMoneyUsd(balance.totalTicketAmount),
        formatMoneyUsd(balance.paidAmount),
        gap,
        statusLabel(balance.computedStatus),
        ticket.notes ?? "",
        "FALSE",
      ];
    }),
  ];

  if (options?.dryRun) {
    return {
      spreadsheetId,
      sheetName: RECOUVREMENT_APP_SHEET_NAME,
      openCount: openRows.length,
      updatedRows: values.length,
      dryRun: true,
    };
  }

  const accessToken = await getGoogleSheetsAccessToken();
  await ensureRecouvrementAppSheet(spreadsheetId, accessToken);
  const write = await clearAndWriteSheetValues({
    spreadsheetId,
    sheetName: RECOUVREMENT_APP_SHEET_NAME,
    accessToken,
    values,
  });

  return {
    spreadsheetId,
    sheetName: RECOUVREMENT_APP_SHEET_NAME,
    openCount: openRows.length,
    updatedRows: write.updatedRows,
    dryRun: false,
  };
}
