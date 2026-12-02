import {
  getGoogleSheetsAccessToken,
  getGoogleSheetsServiceAccountConfig,
} from "@/lib/google-sheets-auth";
import {
  importBilletterieFromAoa,
  recordTicketWorkbookImportLog,
  type TicketWorkbookImportResult,
} from "@/lib/ticket-excel-import";

export type GoogleSheetsBilletterieSyncResult = {
  source: "GOOGLE_SHEETS";
  spreadsheetId: string;
  sheetName: string;
  rowCount: number;
  dryRun: boolean;
  result: TicketWorkbookImportResult;
};

let syncInFlight: Promise<GoogleSheetsBilletterieSyncResult> | null = null;

function quoteSheetRange(sheetName: string, a1Range = "A:Z") {
  const escaped = sheetName.replace(/'/g, "''");
  return `'${escaped}'!${a1Range}`;
}

function normalizeCell(value: unknown) {
  if (value === null || value === undefined) return null;
  if (typeof value === "number" || typeof value === "boolean") return value;
  const text = String(value).trim();
  return text.length ? text : null;
}

/** Convertit les valeurs Sheets (string) en types utiles (dates / nombres). */
function coerceSheetCell(value: unknown) {
  const normalized = normalizeCell(value);
  if (normalized === null || typeof normalized === "number" || typeof normalized === "boolean") {
    return normalized;
  }

  const asNumber = Number(String(normalized).replace(/\s/g, "").replace(",", "."));
  if (Number.isFinite(asNumber) && /^-?\d+([.,]\d+)?$/.test(String(normalized).trim())) {
    return asNumber;
  }

  // Dates Google Sheets souvent en texte JJ/MM/AAAA
  const fr = String(normalized).match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})$/);
  if (fr) {
    const day = Number.parseInt(fr[1], 10);
    const month = Number.parseInt(fr[2], 10);
    let year = Number.parseInt(fr[3], 10);
    if (year < 100) year += 2000;
    if (day >= 1 && day <= 31 && month >= 1 && month <= 12) {
      return new Date(Date.UTC(year, month - 1, day, 12, 0, 0, 0));
    }
  }

  return normalized;
}

export async function fetchBilletterieSheetAoa(options?: {
  spreadsheetId?: string;
  sheetName?: string;
}): Promise<{ spreadsheetId: string; sheetName: string; aoa: unknown[][] }> {
  const config = getGoogleSheetsServiceAccountConfig();
  const spreadsheetId = (options?.spreadsheetId ?? config.spreadsheetId).trim();
  const sheetName = (options?.sheetName ?? config.sheetName).trim() || "BILLETTERIE";
  if (!spreadsheetId) {
    throw new Error("GOOGLE_SHEETS_SPREADSHEET_ID manquant.");
  }

  const accessToken = await getGoogleSheetsAccessToken();
  const range = quoteSheetRange(sheetName, "A:Z");
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}?valueRenderOption=FORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING`;

  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const body = await response.json().catch(() => null) as {
    values?: unknown[][];
    error?: { message?: string };
  } | null;

  if (!response.ok) {
    throw new Error(body?.error?.message ?? `Lecture Google Sheets impossible (${response.status}).`);
  }

  const values = body?.values ?? [];
  if (!values.length) {
    throw new Error(`Feuille « ${sheetName} » vide ou introuvable.`);
  }

  const aoa = values.map((row) => {
    const cells = Array.isArray(row) ? row : [];
    return cells.map((cell) => coerceSheetCell(cell));
  });

  return { spreadsheetId, sheetName, aoa };
}

export async function syncBilletterieFromGoogleSheets(options?: {
  dryRun?: boolean;
  spreadsheetId?: string;
  sheetName?: string;
  actorId?: string;
  actorName?: string;
  force?: boolean;
}): Promise<GoogleSheetsBilletterieSyncResult & { skippedBecauseBusy?: boolean }> {
  if (syncInFlight && !options?.force) {
    const config = getGoogleSheetsServiceAccountConfig();
    return {
      source: "GOOGLE_SHEETS",
      spreadsheetId: options?.spreadsheetId ?? config.spreadsheetId,
      sheetName: options?.sheetName ?? config.sheetName,
      rowCount: 0,
      dryRun: options?.dryRun ?? false,
      skippedBecauseBusy: true,
      result: {
        summary: {
          sheetsProcessed: 0,
          totalRows: 0,
          skippedEmpty: 0,
          skippedOutsideRange: 0,
          skippedExisting: 0,
          needsConfirm: 0,
          paymentsSynced: 0,
          created: 0,
          updated: 0,
          failed: 0,
        },
        errors: [],
        range: { start: "", end: "" },
        sheetNames: [],
        previewRows: [],
        needsConfirmRows: [],
        previewTruncated: false,
      },
    };
  }

  const run = (async () => {
    const { spreadsheetId, sheetName, aoa } = await fetchBilletterieSheetAoa({
      spreadsheetId: options?.spreadsheetId,
      sheetName: options?.sheetName,
    });

    const dryRun = options?.dryRun ?? false;
    const result = await importBilletterieFromAoa({
      aoa,
      dryRun,
      syncPayments: true,
      includePreview: dryRun,
      maxPreviewRows: 120,
    });

    if (options?.actorId) {
      try {
        await recordTicketWorkbookImportLog({
          actorId: options.actorId,
          actorName: options.actorName ?? "Google Sheets",
          fileName: `google-sheets://${spreadsheetId}/${sheetName}`,
          periodMode: "CUSTOM",
          year: new Date().getUTCFullYear(),
          rangeStart: result.range.start,
          rangeEnd: result.range.end,
          sheetName,
          dryRun,
          replaceExistingPeriod: false,
          result,
        });
      } catch (error) {
        console.error("recordTicketWorkbookImportLog (google sheets) failed", error);
      }
    }

    return {
      source: "GOOGLE_SHEETS" as const,
      spreadsheetId,
      sheetName,
      rowCount: Math.max(0, aoa.length - 1),
      dryRun,
      result,
    };
  })();

  syncInFlight = run.finally(() => {
    syncInFlight = null;
  }) as Promise<GoogleSheetsBilletterieSyncResult>;

  return syncInFlight;
}

export function buildGoogleSheetsAppsScript(options: {
  webhookUrl: string;
  secret: string;
}) {
  const secret = options.secret || "VOTRE_SECRET";
  const webhookUrl = options.webhookUrl;
  return `/**
 * THEBEST SARL — sync live BILLETTERIE → application
 * 1. Extensions > Apps Script
 * 2. Coller ce script
 * 3. Remplacer WEBHOOK_URL / SECRET si besoin
 * 4. Déclencheur : Édition > À la modification (onEdit)
 *
 * Astuce : onEdit déclenche une sync complète (mêmes règles que l'import Excel).
 * Un verrou côté serveur évite les syncs en parallèle.
 */
var WEBHOOK_URL = ${JSON.stringify(webhookUrl)};
var SECRET = ${JSON.stringify(secret)};

function onEdit(e) {
  try {
    syncBilletterieToTheBest();
  } catch (err) {
    console.error(err);
  }
}

function syncBilletterieToTheBest() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return;

  try {
    var response = UrlFetchApp.fetch(WEBHOOK_URL, {
      method: 'post',
      contentType: 'application/json',
      headers: { 'x-thebest-sheets-secret': SECRET },
      payload: JSON.stringify({
        source: 'GOOGLE_APPS_SCRIPT',
        dryRun: false,
        reason: 'onEdit'
      }),
      muteHttpExceptions: true
    });
    console.log(response.getResponseCode() + ' ' + response.getContentText());
  } finally {
    lock.releaseLock();
  }
}
`;
}
