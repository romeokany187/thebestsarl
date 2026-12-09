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
  recouvrementApp?: {
    spreadsheetId: string;
    sheetName: string;
    openCount: number;
    updatedRows: number;
    dryRun: boolean;
  } | null;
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

function normalizePersonKey(value: string) {
  return value
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]/g, "");
}

function billetterieDedupKey(pnr: string, passengerName: string) {
  return `${String(pnr).trim().toUpperCase()}|${normalizePersonKey(passengerName)}`;
}

function formatBilletterieMoney(amount: number) {
  const fixed = Number(amount).toFixed(2).replace(".", ",");
  return `$${fixed}`;
}

export type BilletterieAppendRow = {
  issueDate: string;
  flightDate: string;
  passengerName: string;
  compagnie: string;
  route: string;
  pnr: string;
  agentId: string;
  amountDue: number;
};

export type AppendTreatedToBilletterieResult = {
  spreadsheetId: string;
  sheetName: string;
  extracted: number;
  appended: number;
  skippedExisting: number;
  dryRun: boolean;
};

/**
 * Ajoute des lignes extraites d'un rapport compagnie dans BILLETTERIE.
 * Ne crée pas de TicketSale : le flux reste Sheets → sync app après complément (payant, émetteur…).
 */
export async function appendTreatedRowsToBilletterie(options: {
  rows: BilletterieAppendRow[];
  dryRun?: boolean;
  spreadsheetId?: string;
  sheetName?: string;
}): Promise<AppendTreatedToBilletterieResult> {
  const config = getGoogleSheetsServiceAccountConfig();
  const spreadsheetId = (options.spreadsheetId ?? config.spreadsheetId).trim();
  const sheetName = (options.sheetName ?? config.sheetName).trim() || "BILLETTERIE";
  if (!spreadsheetId) {
    throw new Error("GOOGLE_SHEETS_SPREADSHEET_ID manquant.");
  }

  const existing = await fetchBilletterieSheetAoa({ spreadsheetId, sheetName });
  const header = (existing.aoa[0] ?? []).map((cell) => String(cell ?? "").trim());
  if (!header.length) {
    throw new Error(`En-tête BILLETTERIE introuvable dans « ${sheetName} ».`);
  }

  const existingKeys = new Set<string>();
  for (const row of existing.aoa.slice(1)) {
    const cells = Array.isArray(row) ? row : [];
    const pnr = String(cells[6] ?? "").trim();
    const name = String(cells[3] ?? "").trim();
    if (!pnr || !name) continue;
    existingKeys.add(billetterieDedupKey(pnr, name));
  }

  const toAppend: BilletterieAppendRow[] = [];
  let skippedExisting = 0;
  for (const row of options.rows) {
    const pnr = String(row.pnr ?? "").trim().toUpperCase();
    const name = String(row.passengerName ?? "").trim();
    if (!pnr || !name || !(row.amountDue > 0)) continue;
    const key = billetterieDedupKey(pnr, name);
    if (existingKeys.has(key)) {
      skippedExisting += 1;
      continue;
    }
    existingKeys.add(key);
    // Colonnes BILLETTERIE : A date paiement, B émission, C vol, D passager, E cie,
    // F itinéraire, G PNR, H id agent, I nom agent, J payant, K montant, L paiement, M écart, N statut
    toAppend.push({
      ...row,
      passengerName: name,
      compagnie: row.compagnie || "CAA",
      pnr,
    });
  }

  if (options.dryRun) {
    return {
      spreadsheetId,
      sheetName,
      extracted: options.rows.length,
      appended: toAppend.length,
      skippedExisting,
      dryRun: true,
    };
  }

  if (toAppend.length === 0) {
    return {
      spreadsheetId,
      sheetName,
      extracted: options.rows.length,
      appended: 0,
      skippedExisting,
      dryRun: false,
    };
  }

  let lastIssueDateRow = 1;
  for (let index = 1; index < existing.aoa.length; index += 1) {
    if (String(existing.aoa[index]?.[1] ?? "").trim()) {
      lastIssueDateRow = index + 1;
    }
  }

  const columns = [
    { column: "B", values: toAppend.map((row) => row.issueDate) },
    { column: "C", values: toAppend.map((row) => row.flightDate) },
    { column: "D", values: toAppend.map((row) => row.passengerName) },
    { column: "E", values: toAppend.map((row) => row.compagnie) },
    { column: "F", values: toAppend.map((row) => row.route) },
    { column: "G", values: toAppend.map((row) => row.pnr) },
    { column: "H", values: toAppend.map((row) => row.agentId) },
    { column: "K", values: toAppend.map((row) => formatBilletterieMoney(row.amountDue)) },
  ];
  const updates = columns.flatMap(({ column, values }) => {
    const ranges: Array<{ range: string; values: string[][] }> = [];
    let startIndex: number | null = null;
    let rangeValues: string[][] = [];

    const finishRange = () => {
      if (startIndex === null) return;
      const firstRow = lastIssueDateRow + startIndex + 1;
      const lastRow = firstRow + rangeValues.length - 1;
      ranges.push({
        range: quoteSheetRange(sheetName, `${column}${firstRow}:${column}${lastRow}`),
        values: rangeValues,
      });
      startIndex = null;
      rangeValues = [];
    };

    values.forEach((value, index) => {
      if (!String(value ?? "").trim()) {
        finishRange();
        return;
      }
      if (startIndex === null) startIndex = index;
      rangeValues.push([value]);
    });
    finishRange();
    return ranges;
  });

  const accessToken = await getGoogleSheetsAccessToken();
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values:batchUpdate`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      valueInputOption: "USER_ENTERED",
      data: updates,
    }),
  });
  const body = await response.json().catch(() => null) as {
    error?: { message?: string };
  } | null;
  if (!response.ok) {
    throw new Error(body?.error?.message ?? `Écriture BILLETTERIE impossible (${response.status}).`);
  }

  return {
    spreadsheetId,
    sheetName,
    extracted: options.rows.length,
    appended: toAppend.length,
    skippedExisting,
    dryRun: false,
  };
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
      recouvrementApp: null,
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
      // Live Sheets : tout prendre — aucune barrière date / doublon PNR.
      autoConfirmDuplicates: true,
      ignoreSoldAtRange: true,
      startDate: "2000-01-01",
      endDate: "2099-12-31",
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

    let recouvrementApp: GoogleSheetsBilletterieSyncResult["recouvrementApp"] = null;
    if (!dryRun) {
      try {
        const { syncRecouvrementAppSheet } = await import("@/lib/google-sheets-recouvrement");
        recouvrementApp = await syncRecouvrementAppSheet({ spreadsheetId });
      } catch (error) {
        console.error("syncRecouvrementAppSheet after billetterie failed", error);
      }
    }

    return {
      source: "GOOGLE_SHEETS" as const,
      spreadsheetId,
      sheetName,
      rowCount: Math.max(0, aoa.length - 1),
      dryRun,
      result,
      recouvrementApp,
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
  sheetName?: string;
}) {
  const secret = options.secret || "VOTRE_SECRET";
  const webhookUrl = options.webhookUrl;
  const sheetName = (options.sheetName || "BILLETTERIE").trim() || "BILLETTERIE";
  return `/**
 * THEBEST SARL — sync live BILLETTERIE → application
 *
 * Installation (une seule fois) :
 * 1. Extensions > Apps Script
 * 2. Remplacer le contenu par ce script > Enregistrer
 * 3. Exécuter installLiveSyncTrigger (autoriser les permissions)
 * 4. Vérifier : Déclencheurs (horloge) = onBilletterieEdit à la modification
 *
 * Important : UrlFetchApp exige un déclencheur *installable*
 * (un simple onEdit Google ne peut pas appeler le webhook).
 * Debounce ~60s pour éviter une sync à chaque frappe.
 */
var WEBHOOK_URL = ${JSON.stringify(webhookUrl)};
var SECRET = ${JSON.stringify(secret)};
var TARGET_SHEET = ${JSON.stringify(sheetName)};
var DEBOUNCE_MS = 60000;

function onBilletterieEdit(e) {
  try {
    if (e && e.range) {
      var editedSheet = e.range.getSheet().getName();
      if (editedSheet !== TARGET_SHEET) return;
    }
    scheduleBilletterieSync_();
  } catch (err) {
    console.error(err);
  }
}

function scheduleBilletterieSync_() {
  var props = PropertiesService.getScriptProperties();
  var now = Date.now();
  var last = Number(props.getProperty("lastSyncAt") || "0");
  props.setProperty("syncPending", "1");

  if (now - last < DEBOUNCE_MS) {
    ensureDelayedSyncTrigger_();
    return;
  }

  props.setProperty("lastSyncAt", String(now));
  props.setProperty("syncPending", "0");
  syncBilletterieToTheBest();
}

function ensureDelayedSyncTrigger_() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === "runPendingBilletterieSync") return;
  }
  ScriptApp.newTrigger("runPendingBilletterieSync").timeBased().after(DEBOUNCE_MS).create();
}

function runPendingBilletterieSync() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === "runPendingBilletterieSync") {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }

  var props = PropertiesService.getScriptProperties();
  if (props.getProperty("syncPending") !== "1") return;
  props.setProperty("syncPending", "0");
  props.setProperty("lastSyncAt", String(Date.now()));
  syncBilletterieToTheBest();
}

function syncBilletterieToTheBest() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return;

  try {
    var response = UrlFetchApp.fetch(WEBHOOK_URL, {
      method: "post",
      contentType: "application/json",
      headers: { "x-thebest-sheets-secret": SECRET },
      payload: JSON.stringify({
        source: "GOOGLE_APPS_SCRIPT",
        dryRun: false,
        reason: "onEdit",
      }),
      muteHttpExceptions: true,
    });
    console.log(response.getResponseCode() + " " + response.getContentText());
  } finally {
    lock.releaseLock();
  }
}

/** À lancer UNE fois depuis l'éditeur Apps Script (▶️). */
function installLiveSyncTrigger() {
  var ss = SpreadsheetApp.getActive();
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    var fn = triggers[i].getHandlerFunction();
    if (fn === "onBilletterieEdit" || fn === "runPendingBilletterieSync" || fn === "onEdit") {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }
  ScriptApp.newTrigger("onBilletterieEdit").forSpreadsheet(ss).onEdit().create();
  // Premier appel pour forcer l'autorisation UrlFetchApp
  syncBilletterieToTheBest();
}

function uninstallLiveSyncTrigger() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    var fn = triggers[i].getHandlerFunction();
    if (fn === "onBilletterieEdit" || fn === "runPendingBilletterieSync" || fn === "onEdit") {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }
}
`;
}
