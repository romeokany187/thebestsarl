import { CommissionCalculationStatus, CommissionMode, PaymentStatus, Prisma, SaleNature, TravelClass } from "@prisma/client";
import * as XLSX from "xlsx";
import { pickCommissionRule } from "@/lib/commission";
import { resolveTicketCommissionOnSale } from "@/lib/ticket-commission-resolve";
import { getTicketDepositDebitAmount } from "@/lib/ticket-pricing";
import { prisma } from "@/lib/prisma";
import {
  buildAirlineDepositAccountSummaries,
  getAirlineDepositAccountByAirlineCode,
  getAirlineDepositBalance,
  recordAirlineDepositMovement,
} from "@/lib/airline-deposit";
import {
  loadExistingTicketsByPnr,
  allocateIncrementedPnr,
  basePnrKey,
  pickExistingTicketForOccurrence,
  syncTicketPaymentFromBilletterie,
  updateTicketFromBilletterie,
} from "@/lib/ticket-billetterie-sync";
import { kinshasaDateKey } from "@/lib/kinshasa-time";

/** En-têtes date d'émission / vente — jamais le jeton nu « date » (collision DATE DE PAIEMENT / VOL). */
const SOLD_AT_HEADER_ALIASES = [
  "date d emision",
  "date d emission",
  "date emission",
  "date d'emision",
  "date d'emission",
  "datedemision",
  "date vente",
  "sale date",
  "soldAt",
] as const;

type Row = Record<string, unknown>;

export type ImportPeriodMode = "DAY" | "MONTH" | "YEAR" | "CUSTOM";

export type TicketWorkbookImportOptions = {
  fileBuffer: Buffer;
  sheetName?: string;
  dryRun?: boolean;
  /** Sheets live : créer automatiquement les PNR supplémentaires sans UI de confirmation. */
  autoConfirmDuplicates?: boolean;
  /** Sheets live : ne jamais exclure une ligne pour date hors plage. */
  ignoreSoldAtRange?: boolean;
  defaultSellerEmail?: string;
  year: number;
  month?: number;
  periodMode?: ImportPeriodMode;
  date?: string;
  startDate?: string;
  endDate?: string;
  replaceExistingPeriod?: boolean;
  includePreview?: boolean;
  maxPreviewRows?: number;
  /** Clés `feuille:ligne` confirmées pour créer un billet supplémentaire (même PNR déjà en base). */
  confirmDuplicateKeys?: string[];
  /** Synchroniser les paiements Excel → Payment (défaut: true). */
  syncPayments?: boolean;
};

export type TicketWorkbookImportSummary = {
  sheetsProcessed: number;
  totalRows: number;
  skippedEmpty: number;
  skippedOutsideRange: number;
  skippedExisting: number;
  needsConfirm: number;
  paymentsSynced: number;
  created: number;
  updated: number;
  failed: number;
};

export type TicketWorkbookImportResult = {
  summary: TicketWorkbookImportSummary;
  errors: string[];
  range: { start: string; end: string };
  sheetNames: string[];
  previewRows: TicketWorkbookImportPreviewRow[];
  /** Toutes les lignes à confirmer (hors limite de prévisualisation). */
  needsConfirmRows: TicketWorkbookImportPreviewRow[];
  previewTruncated: boolean;
};

export type TicketWorkbookImportPreviewRow = {
  sheet: string;
  line: number;
  sourceTicketNumber: string | null;
  finalTicketNumber: string | null;
  customerName: string | null;
  sellerName: string | null;
  airlineName: string | null;
  route: string | null;
  amount: number | null;
  currency: string | null;
  soldAt: string | null;
  paymentAmount: number | null;
  paymentDate: string | null;
  confirmKey: string | null;
  status:
    | "READY"
    | "SKIPPED_EMPTY"
    | "SKIPPED_OUTSIDE_RANGE"
    | "EXISTS"
    | "UPDATED"
    | "NEEDS_CONFIRM"
    | "PAYMENT_SYNC"
    | "ERROR";
  message: string | null;
};

export type TicketImportHistoryEntry = {
  id: string;
  createdAt: string;
  actorName: string;
  actorEmail: string;
  fileName: string | null;
  mode: "PREVIEW" | "IMPORT";
  periodMode: ImportPeriodMode | null;
  year: number | null;
  month: number | null;
  rangeStart: string | null;
  rangeEnd: string | null;
  sheetName: string | null;
  replaceExistingPeriod: boolean;
  dryRun: boolean;
  createdCount: number;
  failedCount: number;
  totalRows: number;
};

function normalizeHeader(value: string) {
  return value
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]/g, "");
}

function normalizeSheetLabel(value: string) {
  return value
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function monthFromSheetLabel(value: string) {
  const normalized = normalizeSheetLabel(value);
  const entries: Array<{ month: number; tokens: string[] }> = [
    { month: 1, tokens: ["janvier", "janv", "january"] },
    { month: 2, tokens: ["fevrier", "fevr", "fev", "february", "feb"] },
    { month: 3, tokens: ["mars", "march"] },
    { month: 4, tokens: ["avril", "avr", "april", "apr"] },
    { month: 5, tokens: ["mai", "may"] },
    { month: 6, tokens: ["juin", "june", "jun"] },
    { month: 7, tokens: ["juillet", "juil", "july", "jul"] },
    { month: 8, tokens: ["aout", "august", "aug"] },
    { month: 9, tokens: ["septembre", "sept", "september", "sep"] },
    { month: 10, tokens: ["octobre", "oct", "october"] },
    { month: 11, tokens: ["novembre", "nov", "november"] },
    { month: 12, tokens: ["decembre", "dec", "december"] },
  ];

  for (const entry of entries) {
    if (entry.tokens.some((token) => normalized.includes(token))) {
      return entry.month;
    }
  }

  return null;
}

function isLikelyDailySheet(name: string) {
  const clean = name.trim();
  const normalized = normalizeSheetLabel(clean);

  if (/^\d{1,2}\s*[.,\/-]\s*\d{1,2}(?:\s*[.,\/-]\s*\d{2,4})?$/.test(clean)) return true;
  if (/^\d{4}$/.test(clean)) return true;
  if (monthFromSheetLabel(clean) !== null) return true;

  return /(journal|journalier|quotidien|daily|hebdo|hebdomadaire|semaine|weekly|rapport|report|vente|billet)/.test(normalized);
}

function parseSheetDateFromName(sheetName: string, year: number) {
  const clean = sheetName.trim();

  const dotted = clean.match(/^(\d{1,2})\s*[.,\/-]\s*(\d{1,2})(?:\s*[.,\/-]\s*(\d{2,4}))?$/);
  if (dotted) {
    const day = Number.parseInt(dotted[1], 10);
    const month = Number.parseInt(dotted[2], 10);
    const yearRaw = dotted[3] ? Number.parseInt(dotted[3], 10) : year;
    const resolvedYear = yearRaw < 100 ? 2000 + yearRaw : yearRaw;
    if (day >= 1 && day <= 31 && month >= 1 && month <= 12) {
      return new Date(Date.UTC(resolvedYear, month - 1, day, 12, 0, 0, 0));
    }
  }

  const compact = clean.match(/^(\d{2})(\d{2})$/);
  if (compact) {
    const day = Number.parseInt(compact[1], 10);
    const month = Number.parseInt(compact[2], 10);
    if (day >= 1 && day <= 31 && month >= 1 && month <= 12) {
      return new Date(Date.UTC(year, month - 1, day, 12, 0, 0, 0));
    }
  }

  const textualMonth = monthFromSheetLabel(clean);
  if (textualMonth !== null) {
    const dayMatch = normalizeSheetLabel(clean).match(/(?:^|\D)([12]?\d|3[01])(?:er)?(?=\D|$)/);
    const yearMatch = clean.match(/\b(20\d{2})\b/);
    const resolvedDay = dayMatch ? Number.parseInt(dayMatch[1], 10) : 1;
    const resolvedYear = yearMatch ? Number.parseInt(yearMatch[1], 10) : year;
    return new Date(Date.UTC(resolvedYear, textualMonth - 1, resolvedDay, 12, 0, 0, 0));
  }

  const yearOnly = clean.match(/^\d{4}$/);
  if (yearOnly) {
    return new Date(Date.UTC(Number.parseInt(yearOnly[0], 10), 0, 1, 12, 0, 0, 0));
  }

  return null;
}

function cellHasValue(value: unknown) {
  return value !== undefined && value !== null && String(value).trim() !== "";
}

/**
 * Résout une colonne par alias.
 * Exact d'abord ; fuzzy ensuite seulement pour les en-têtes assez longs,
 * via préfixe (évite « paiement » → « DATE DE PAIEMENT », « date » → n'importe quelle date).
 */
function pickValue(row: Row, headers: string[]) {
  const normalizedKeys = new Map<string, unknown>();
  Object.entries(row).forEach(([key, value]) => {
    normalizedKeys.set(normalizeHeader(key), value);
  });

  for (const header of headers) {
    const normalizedHeader = normalizeHeader(header);
    const found = normalizedKeys.get(normalizedHeader);
    if (cellHasValue(found)) return found;
  }

  for (const header of headers) {
    const normalizedHeader = normalizeHeader(header);
    // Jetons trop courts ("date", "nom", "code") : pas de fuzzy.
    if (normalizedHeader.length < 5) continue;

    const candidates: Array<{ key: string; value: unknown }> = [];
    for (const [key, value] of normalizedKeys.entries()) {
      if (!cellHasValue(value) || key.length < normalizedHeader.length) continue;
      // Uniquement key qui commence par l'alias (ex. montantpaye → montantpaye…).
      // Jamais l'inverse : sinon « montant paye » matchait la colonne MONTANT
      // et marquait à tort tous les billets PAYÉ.
      if (key.startsWith(normalizedHeader)) {
        candidates.push({ key, value });
      }
    }
    if (candidates.length > 0) {
      candidates.sort((a, b) => a.key.length - b.key.length);
      return candidates[0].value;
    }
  }

  return null;
}

function asString(value: unknown) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text.length > 0 ? text : null;
}

function isHeaderOrSummaryTicketValue(value: string | null) {
  const normalized = normalizeHeader(value ?? "");
  if (!normalized) return true;

  const blockedTokens = [
    "pnr",
    "codebillet",
    "codebilletpnr",
    "ticketnumber",
    "numerobillet",
    "numeroticket",
    "total",
    "soustotal",
    "rapport",
    "report",
    "resume",
    "recap",
    "grandtotal",
  ];

  if (!/\d/.test(normalized) && blockedTokens.some((token) => normalized === token || normalized.includes(token))) {
    return true;
  }

  const compact = value?.trim().toUpperCase() ?? "";
  if (compact.length < 4) return true;

  return false;
}

function findMonthLabelInRow(row: Row) {
  for (const value of Object.values(row)) {
    const text = asString(value);
    if (text && monthFromSheetLabel(text) !== null) {
      return text;
    }
  }
  return null;
}

function distributeWholeUnits(total: number, weights: number[]) {
  if (total <= 0 || weights.length === 0) return weights.map(() => 0);
  const positiveWeights = weights.map((weight) => (weight > 0 ? weight : 0));
  const sum = positiveWeights.reduce((acc, value) => acc + value, 0);
  if (sum <= 0) return positiveWeights.map((_value, index) => (index === 0 ? total : 0));

  const raw = positiveWeights.map((weight) => (weight / sum) * total);
  const base = raw.map((value) => Math.floor(value));
  let remaining = total - base.reduce((acc, value) => acc + value, 0);

  const ranked = raw
    .map((value, index) => ({ index, remainder: value - base[index] }))
    .sort((a, b) => b.remainder - a.remainder);

  for (const item of ranked) {
    if (remaining <= 0) break;
    base[item.index] += 1;
    remaining -= 1;
  }

  return base;
}

function asNumber(value: unknown) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const normalized = String(value)
    .trim()
    .replace(/\s/g, "")
    .replace(/,/g, ".")
    .replace(/[^0-9.-]/g, "");
  const num = Number.parseFloat(normalized);
  return Number.isFinite(num) ? num : null;
}

/**
 * Colonne PAIEMENT feuille BILLETTERIE :
 * - montant numérique (ex. "$225,00") → ce montant
 * - texte "PAYÉ" → total billet
 * - texte "NON PAYÉ" → 0
 * - vide → null (ne pas forcer un wipe)
 */
function parseBilletteriePaidAmount(value: unknown, ticketAmount: number | null): number | null {
  const numeric = asNumber(value);
  if (numeric !== null) return numeric;

  const text = (asString(value) ?? "")
    .trim()
    .toUpperCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ");
  if (!text) return null;

  if (
    text === "PAYE"
    || text === "PAYER"
    || text === "PAID"
    || text === "OUI"
    || text === "YES"
    || text === "1"
    || text.startsWith("PAYE")
  ) {
    return ticketAmount != null && ticketAmount > 0 ? ticketAmount : null;
  }

  if (
    text === "NON PAYE"
    || text === "IMPAYE"
    || text === "UNPAID"
    || text === "NON"
    || text === "NO"
    || text === "-"
  ) {
    return 0;
  }

  return null;
}

function resolveBilletteriePaymentTarget(options: {
  paiementRaw: unknown;
  statutRaw: unknown;
  ticketAmount: number;
}): number | null {
  const fromPaiement = parseBilletteriePaidAmount(options.paiementRaw, options.ticketAmount);
  if (fromPaiement !== null) return fromPaiement;

  const status = parsePaymentStatus(options.statutRaw);
  if (status === PaymentStatus.PAID) return options.ticketAmount;
  if (status === PaymentStatus.UNPAID) return 0;
  return null;
}

function excelSerialToDate(serial: number) {
  const parsed = XLSX.SSF.parse_date_code(serial);
  if (!parsed) return null;
  return new Date(Date.UTC(parsed.y, parsed.m - 1, parsed.d, parsed.H, parsed.M, parsed.S));
}

function asDate(value: unknown) {
  if (!value) return null;
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value;
  if (typeof value === "number") {
    return excelSerialToDate(value);
  }

  const text = String(value).trim();
  if (!text) return null;

  const direct = new Date(text);
  if (!Number.isNaN(direct.getTime())) return direct;

  const slash = text.match(/^(\d{1,2})[\/-](\d{1,2})[\/-](\d{2,4})$/);
  if (slash) {
    const d = Number.parseInt(slash[1], 10);
    const m = Number.parseInt(slash[2], 10);
    const yRaw = Number.parseInt(slash[3], 10);
    const y = yRaw < 100 ? 2000 + yRaw : yRaw;
    return new Date(Date.UTC(y, m - 1, d));
  }

  return null;
}

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value));
}

function parseTravelClass(value: unknown): TravelClass {
  const text = (asString(value) ?? "ECONOMY").toUpperCase();
  if (["ECONOMY", "ECO", "Y"].includes(text)) return TravelClass.ECONOMY;
  if (["PREMIUM_ECONOMY", "PREMIUM", "PREMIUMECONOMY"].includes(text)) return TravelClass.PREMIUM_ECONOMY;
  if (["BUSINESS", "C", "J"].includes(text)) return TravelClass.BUSINESS;
  if (["FIRST", "F"].includes(text)) return TravelClass.FIRST;
  return TravelClass.ECONOMY;
}

function parseSaleNature(value: unknown): SaleNature {
  const text = (asString(value) ?? "CASH")
    .toUpperCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
  if (["CREDIT", "A CREDIT", "CREDI", "CRED"].includes(text)) return SaleNature.CREDIT;
  return SaleNature.CASH;
}

function parsePaymentStatus(value: unknown): PaymentStatus {
  const text = (asString(value) ?? "UNPAID")
    .toUpperCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (["PAID", "PAYE", "PAYER", "PAYE(E)", "PAIE", "1"].includes(text)) return PaymentStatus.PAID;
  if (
    ["PARTIAL", "PARTIEL", "PARTIELLEMENT", "PARTIELLEMENT PAYE", "PARTIALLY PAID"].includes(text)
    || text.includes("PARTIEL")
  ) {
    return PaymentStatus.PARTIAL;
  }
  if (["0", "NON PAYE", "IMPAYE", "UNPAID", "-"].includes(text)) return PaymentStatus.UNPAID;
  return PaymentStatus.UNPAID;
}

function looksLikeRouteValue(value: string | null) {
  const text = (value ?? "").trim().toUpperCase();
  return /[A-Z]{3}\s*[-~/]\s*[A-Z]{3}/.test(text);
}

function looksLikePnrValue(value: string | null) {
  const text = (value ?? "").trim().toUpperCase();
  return /^[A-Z0-9]{5,8}$/.test(text) && !looksLikeRouteValue(text);
}

function parseIsoDate(value: string) {
  const parsed = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!parsed) {
    throw new Error("Date invalide. Format attendu: AAAA-MM-JJ.");
  }

  const year = Number.parseInt(parsed[1], 10);
  const month = Number.parseInt(parsed[2], 10);
  const day = Number.parseInt(parsed[3], 10);
  const date = new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
  if (
    Number.isNaN(date.getTime())
    || date.getUTCFullYear() !== year
    || date.getUTCMonth() !== month - 1
    || date.getUTCDate() !== day
  ) {
    throw new Error("Date invalide. Format attendu: AAAA-MM-JJ.");
  }

  return date;
}

function withUtcDayEnd(date: Date) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 23, 59, 59, 999));
}

function capRangeEnd(end: Date) {
  const now = new Date();
  const todayEnd = withUtcDayEnd(now);
  return end < todayEnd ? end : todayEnd;
}

function finalizeRange(
  periodMode: ImportPeriodMode,
  start: Date,
  end: Date,
  anchorYear: number,
  options?: { ignoreSoldAtRange?: boolean },
) {
  // Sheets live : ne jamais rabattre la fin de période sur « aujourd'hui ».
  const cappedEnd = options?.ignoreSoldAtRange ? end : capRangeEnd(end);
  if (cappedEnd < start) {
    throw new Error("La période cible ne peut pas être entièrement dans le futur.");
  }

  return {
    periodMode,
    start,
    end: cappedEnd,
    anchorYear,
  };
}

function buildRange(
  options: Pick<
    TicketWorkbookImportOptions,
    "periodMode" | "year" | "month" | "date" | "startDate" | "endDate" | "ignoreSoldAtRange"
  >,
) {
  const periodMode = options.periodMode ?? "MONTH";
  const rangeOpts = { ignoreSoldAtRange: options.ignoreSoldAtRange === true };

  if (periodMode === "DAY") {
    if (!options.date) {
      throw new Error("Date requise pour une importation journalière.");
    }

    const start = parseIsoDate(options.date);
    return finalizeRange(periodMode, start, withUtcDayEnd(start), start.getUTCFullYear(), rangeOpts);
  }

  if (periodMode === "YEAR") {
    if (!options.year || options.year < 2000 || options.year > 2100) {
      throw new Error("Année invalide.");
    }

    const start = new Date(Date.UTC(options.year, 0, 1, 0, 0, 0, 0));
    const end = new Date(Date.UTC(options.year, 11, 31, 23, 59, 59, 999));
    return finalizeRange(periodMode, start, end, options.year, rangeOpts);
  }

  if (periodMode === "CUSTOM") {
    if (!options.startDate || !options.endDate) {
      throw new Error("Dates de début et de fin requises pour une plage personnalisée.");
    }

    const start = parseIsoDate(options.startDate);
    const end = withUtcDayEnd(parseIsoDate(options.endDate));
    if (end < start) {
      throw new Error("La date de fin doit être supérieure ou égale à la date de début.");
    }

    return finalizeRange(periodMode, start, end, start.getUTCFullYear(), rangeOpts);
  }

  if (!options.year || options.year < 2000 || options.year > 2100) {
    throw new Error("Année invalide.");
  }

  if (!options.month || options.month < 1 || options.month > 12) {
    throw new Error("Mois invalide.");
  }

  const start = new Date(Date.UTC(options.year, options.month - 1, 1, 0, 0, 0, 0));
  const endOfMonth = new Date(Date.UTC(options.year, options.month, 0, 23, 59, 59, 999));

  return finalizeRange(periodMode, start, endOfMonth, options.year, rangeOpts);
}

function addReplacementDayWindow(
  windowsByDay: Map<string, { start: Date; end: Date }>,
  date: Date,
  range: { start: Date; end: Date },
) {
  const dayStart = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 0, 0, 0, 0));
  const dayEnd = withUtcDayEnd(dayStart);
  if (dayEnd < range.start || dayStart > range.end) {
    return;
  }
  windowsByDay.set(dayStart.toISOString().slice(0, 10), { start: dayStart, end: dayEnd });
}

/** Dates de vente/émission lues dans les lignes (fichier type BILLETTERIE, une feuille multi-dates). */
function collectSoldDatesFromDetailedSheet(sheet: XLSX.WorkSheet): Date[] {
  const rows = toRowsFromMatrix(sheet);
  const dates: Date[] = [];
  for (const row of rows) {
    const soldAtRaw = pickValue(row, [...SOLD_AT_HEADER_ALIASES]);
    const travelDateRaw = pickValue(row, ["travelDate", "date voyage", "departure date", "date depart", "date de vol"]);
    const soldAt = asDate(soldAtRaw) ?? asDate(travelDateRaw);
    if (soldAt) dates.push(soldAt);
  }
  return dates;
}

function buildDetectedReplacementWindows(
  workbook: XLSX.WorkBook,
  sheetNames: string[],
  range: { start: Date; end: Date; anchorYear: number },
) {
  const windowsByDay = new Map<string, { start: Date; end: Date }>();

  for (const sheetName of sheetNames) {
    const sheet = workbook.Sheets[sheetName];
    if (!sheet || !sheetContainsDetailedTicketHeader(sheet)) {
      continue;
    }

    const sheetDate = parseSheetDateFromName(sheetName, range.anchorYear);
    if (sheetDate) {
      addReplacementDayWindow(windowsByDay, sheetDate, range);
      continue;
    }

    // Feuille non journalière (ex. BILLETTERIE) : dates prises dans les lignes.
    for (const rowDate of collectSoldDatesFromDetailedSheet(sheet)) {
      addReplacementDayWindow(windowsByDay, rowDate, range);
    }
  }

  return Array.from(windowsByDay.values()).sort((a, b) => a.start.getTime() - b.start.getTime());
}

function normalizePersonKey(value: string) {
  return value
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ");
}

function isAirFastLike(airline: { code: string; name: string }) {
  const code = airline.code.trim().toUpperCase();
  const name = normalizeHeader(airline.name);
  return code === "FST" || name.includes("airfast") || name.includes("airfastcongo");
}

function makeAirlineCode(name: string, usedCodes: Set<string>) {
  const base = name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^A-Za-z]/g, "")
    .toUpperCase()
    .slice(0, 3) || "AIR";

  let code = base;
  let i = 1;
  while (usedCodes.has(code)) {
    code = `${base.slice(0, 2)}${i}`.slice(0, 3);
    i += 1;
  }
  usedCodes.add(code);
  return code;
}

const airlineAliases = [
  { canonicalCode: "ACG", canonicalName: "Air Congo", codeAliases: ["ACG", "AIR"], nameAliases: ["aircongo", "aircongosa", "aircingo", "airconggo", "aircinggo"] },
  { canonicalCode: "CAA", canonicalName: "CAA", codeAliases: ["CAA"], nameAliases: ["caa"] },
  { canonicalCode: "FST", canonicalName: "Air Fast", codeAliases: ["FST"], nameAliases: ["airfast", "airfastcongo"] },
  { canonicalCode: "ET", canonicalName: "Ethiopian Airlines", codeAliases: ["ET", "ETH", "ETI"], nameAliases: ["ethiopian", "ethiopianairlines", "ethipian"] },
  { canonicalCode: "KQ", canonicalName: "Kenya Airways", codeAliases: ["KQ", "KEN"], nameAliases: ["kenya", "kenyaairways", "kenyta"] },
  { canonicalCode: "MGB", canonicalName: "Mont Gabaon", codeAliases: ["MGB", "MG"], nameAliases: ["montgabaon", "montgabon"] },
  { canonicalCode: "WB", canonicalName: "RwandAir", codeAliases: ["WB"], nameAliases: ["rwandair", "rwandaair"] },
  { canonicalCode: "UR", canonicalName: "Uganda Airlines", codeAliases: ["UR", "UGA"], nameAliases: ["ugandaair", "ugandaairlines", "ugandair"] },
  { canonicalCode: "TC", canonicalName: "Air Tanzania", codeAliases: ["TC", "TAN"], nameAliases: ["airtanzania", "tanzania", "tanzanie"] },
  { canonicalCode: "DKT", canonicalName: "Dakota", codeAliases: ["DKT", "DAK"], nameAliases: ["dakota"] },
] as const;

function normalizeAirlineCode(value: string | null | undefined) {
  const cleaned = (value ?? "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!cleaned) return null;
  const alias = airlineAliases.find((candidate) => candidate.codeAliases.includes(cleaned as never));
  return alias?.canonicalCode ?? cleaned;
}

function normalizeLookupKey(value: string) {
  return value
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function compactLookupKey(value: string) {
  return normalizeLookupKey(value).replace(/\s+/g, "");
}

function scoreApproximateLookup(input: string, candidate: string) {
  if (!input || !candidate) return 0;
  if (input === candidate) return 100;

  const compactInput = compactLookupKey(input);
  const compactCandidate = compactLookupKey(candidate);
  if (compactInput && compactCandidate && compactInput === compactCandidate) return 96;
  if (compactInput && compactCandidate && (compactCandidate.includes(compactInput) || compactInput.includes(compactCandidate))) return 84;

  const inputTokens = Array.from(new Set(normalizeLookupKey(input).split(" ").filter(Boolean)));
  const candidateTokens = Array.from(new Set(normalizeLookupKey(candidate).split(" ").filter(Boolean)));
  if (inputTokens.length === 0 || candidateTokens.length === 0) return 0;

  const shared = inputTokens.filter((token) => candidateTokens.includes(token)).length;
  const maxLen = Math.max(inputTokens.length, candidateTokens.length);
  if (shared === 0) return 0;

  return Math.round((shared / maxLen) * 80);
}

function findClosestMapValue<T>(raw: string | null | undefined, entries: Iterable<[string, T]>, minScore = 70) {
  const source = raw?.trim();
  if (!source) return null;

  let bestScore = 0;
  let bestValue: T | null = null;
  let ambiguous = false;

  for (const [key, value] of entries) {
    const score = scoreApproximateLookup(source, key);
    if (score > bestScore) {
      bestScore = score;
      bestValue = value;
      ambiguous = false;
    } else if (score === bestScore && score >= minScore && bestValue !== value) {
      ambiguous = true;
    }
  }

  if (!bestValue || bestScore < minScore || ambiguous) {
    return null;
  }

  return bestValue;
}

function resolveAirlineIdentity(codeRaw: string | null | undefined, nameRaw: string | null | undefined) {
  const normalizedName = compactLookupKey(nameRaw ?? "");
  const normalizedCode = normalizeAirlineCode(codeRaw);
  const alias = airlineAliases.find((candidate) => {
    if (normalizedCode && candidate.codeAliases.includes(normalizedCode as never)) {
      return true;
    }
    return normalizedName
      ? candidate.nameAliases.some((entry) => normalizedName.includes(entry) || entry.includes(normalizedName))
      : false;
  });

  const canonicalCode = alias?.canonicalCode ?? normalizedCode;
  const canonicalName = alias?.canonicalName ?? (nameRaw?.trim().replace(/\s+/g, " ") || "");
  const lookupKeys = new Set<string>([
    normalizeLookupKey(canonicalName),
    compactLookupKey(canonicalName),
    normalizeLookupKey(nameRaw ?? ""),
    compactLookupKey(nameRaw ?? ""),
    canonicalCode?.toLowerCase() ?? "",
  ]);

  alias?.nameAliases.forEach((entry) => lookupKeys.add(entry));

  return {
    canonicalCode,
    canonicalName,
    lookupKeys: Array.from(lookupKeys).filter(Boolean),
  };
}

function registerAirlineLookups<T extends { code: string; name: string }>(
  airlineByCode: Map<string, T>,
  airlineByName: Map<string, T>,
  airline: T,
) {
  const normalizedCode = normalizeAirlineCode(airline.code);
  if (normalizedCode) {
    airlineByCode.set(normalizedCode, airline);
  }
  const rawCode = airline.code.trim().toUpperCase();
  if (rawCode) {
    airlineByCode.set(rawCode, airline);
  }

  const identity = resolveAirlineIdentity(airline.code, airline.name);
  identity.lookupKeys.forEach((key) => {
    airlineByName.set(key, airline);
  });
}

function addLookupCandidate(candidates: Set<string>, value: string) {
  const normalized = normalizeLookupKey(value);
  if (normalized) {
    candidates.add(normalized);
  }
}

function buildTeamLookupCandidates(teamName: string) {
  const candidates = new Set<string>();
  addLookupCandidate(candidates, teamName);
  addLookupCandidate(candidates, teamName.replace(/^agence\s+de\s+/i, ""));
  addLookupCandidate(candidates, teamName.replace(/^equipe\s*[-:]?\s*/i, ""));

  const compact = compactLookupKey(teamName);
  if (compact.includes("kinshasa")) addLookupCandidate(candidates, "Kinshasa");
  if (compact.includes("lubumbashi")) addLookupCandidate(candidates, "Lubumbashi");
  if (compact.includes("mbujimayi") || compact.includes("mbujimai")) addLookupCandidate(candidates, "Mbujimayi");
  if (compact.includes("hkservice")) addLookupCandidate(candidates, "HKSERVICE");

  return Array.from(candidates);
}

function resolveImportedPayerName(
  value: string | null,
  lookups: {
    usersByKey: Map<string, string>;
    teamsByKey: Map<string, string>;
    userKeys: string[];
    teamKeys: string[];
  },
) {
  const raw = value?.trim();
  if (!raw) return null;

  const normalized = normalizeLookupKey(raw);
  const compact = compactLookupKey(raw);
  const stripped = normalizeLookupKey(raw.replace(/^(agent|employe|employe e|employe\(e\)|equipe|team|agence|client)\s*[-:]?\s*/i, ""));
  const lookupKeys = Array.from(new Set([normalized, compact, stripped, compactLookupKey(stripped)]).values()).filter(Boolean);
  const genericPayerValues = new Set(["client", "clients", "cash", "comptant", "passager", "passagers"]);

  if (genericPayerValues.has(normalized) || genericPayerValues.has(compact)) {
    return null;
  }

  for (const key of lookupKeys) {
    const matchedTeam = lookups.teamsByKey.get(key);
    if (matchedTeam) {
      return `Équipe - ${matchedTeam}`;
    }
    const matchedUser = lookups.usersByKey.get(key);
    if (matchedUser) {
      return `Agent - ${matchedUser}`;
    }
  }

  return raw;
}

function sheetContainsDetailedTicketHeader(sheet: XLSX.WorkSheet) {
  const matrix = XLSX.utils.sheet_to_json<Array<unknown>>(sheet, { header: 1, raw: true, defval: null });
  for (let i = 0; i < Math.min(matrix.length, 250); i += 1) {
    const row = matrix[i] ?? [];
    const normalized = row.map((cell) => normalizeHeader(String(cell ?? "")));
    const hasTicketHeader = normalized.some((value) => value.includes("pnr") || value.includes("codebillet") || value.includes("numerobillet") || value.includes("ticketnumber"));
    const hasSellerHeader = normalized.some((value) => value.includes("emeteur") || value.includes("emetteur") || value.includes("vendeur") || value.includes("agent") || value.includes("commercial"));
    const hasAmountHeader = normalized.some((value) => value.includes("montant") || value.includes("prix") || value.includes("amount"));

    if (hasTicketHeader && hasSellerHeader && hasAmountHeader) {
      return true;
    }
  }

  return false;
}

function toRowsFromMatrix(sheet: XLSX.WorkSheet): Row[] {
  const matrix = XLSX.utils.sheet_to_json<Array<unknown>>(sheet, { header: 1, raw: true, defval: null });
  if (!matrix.length) return [];

  let headerRowIndex = -1;
  let headerMode: "detail" | "summary" | null = null;
  for (let i = 0; i < Math.min(matrix.length, 250); i += 1) {
    const row = matrix[i] ?? [];
    const normalized = row.map((cell) => normalizeHeader(String(cell ?? "")));
    const hasTicketHeader = normalized.some((value) => value.includes("pnr") || value.includes("codebillet") || value.includes("numerobillet") || value.includes("ticketnumber"));
    const hasSellerHeader = normalized.some((value) => value.includes("emeteur") || value.includes("emetteur") || value.includes("vendeur") || value.includes("agent") || value.includes("commercial"));
    const hasAmountHeader = normalized.some((value) => value.includes("montant") || value.includes("prix") || value.includes("amount"));
    const hasSummaryTicketHeader = normalized.some((value) => value.includes("billets") || value.includes("ticket"));
    const hasSummaryTotalHeader = normalized.some((value) => value.includes("totaux") || value === "total" || value.includes("commission"));
    const hasSummaryMonthHeader = normalized.some((value) => value === "mois" || value === "month" || monthFromSheetLabel(value) !== null);

    if (hasTicketHeader && hasSellerHeader && hasAmountHeader) {
      headerRowIndex = i;
      headerMode = "detail";
      break;
    }

    if (hasSummaryTicketHeader && hasSummaryTotalHeader && hasSummaryMonthHeader) {
      headerRowIndex = i;
      headerMode = "summary";
      break;
    }
  }

  if (headerRowIndex === -1) {
    return XLSX.utils.sheet_to_json<Row>(sheet, { defval: null, raw: true });
  }

  const headerRow = matrix[headerRowIndex] ?? [];
  const headers = headerRow.map((cell, index) => {
    const rawHeader = asString(cell) ?? `col_${index}`;
    const normalized = normalizeHeader(rawHeader);

    if (headerMode === "summary") {
      if (index === 0 && (normalized === "n" || normalized === "no" || normalized === "numero")) return "orderNumber";
      if (normalized.includes("billets")) return "ticketCount";
      if (normalized.includes("tota")) return "totalAmount";
      if (normalized.includes("commiss")) return "commissionAmount";
      if (normalized === "mois" || normalized === "month" || monthFromSheetLabel(rawHeader) !== null) return "monthLabel";
    }

    return rawHeader;
  });

  const out: Row[] = [];
  for (let i = headerRowIndex + 1; i < matrix.length; i += 1) {
    const row = matrix[i] ?? [];
    const obj: Row = {};
    let hasAny = false;

    headers.forEach((header, index) => {
      const value = row[index] ?? null;
      obj[header] = value;
      if (!hasAny && asString(value)) {
        hasAny = true;
      }
    });

    if (hasAny) {
      out.push(obj);
    }
  }

  return out;
}

function pushPreviewRow(
  list: TicketWorkbookImportPreviewRow[],
  row: Omit<TicketWorkbookImportPreviewRow, "paymentAmount" | "paymentDate" | "confirmKey"> & Partial<Pick<TicketWorkbookImportPreviewRow, "paymentAmount" | "paymentDate" | "confirmKey">>,
  maxPreviewRows: number,
  options?: { force?: boolean },
) {
  if (!options?.force && list.length >= maxPreviewRows) {
    return false;
  }
  list.push({
    paymentAmount: row.paymentAmount ?? null,
    paymentDate: row.paymentDate ?? null,
    confirmKey: row.confirmKey ?? null,
    ...row,
  });
  return true;
}

function asHistoryEntry(log: {
  id: string;
  createdAt: Date;
  actor: { name: string; email: string };
  payload: Prisma.JsonValue;
}): TicketImportHistoryEntry {
  const payload = (log.payload && typeof log.payload === "object" && !Array.isArray(log.payload) ? log.payload : {}) as Record<string, unknown>;
  const summary = (payload.summary && typeof payload.summary === "object" && !Array.isArray(payload.summary)
    ? payload.summary
    : {}) as Record<string, unknown>;

  return {
    id: log.id,
    createdAt: log.createdAt.toISOString(),
    actorName: log.actor.name,
    actorEmail: log.actor.email,
    fileName: typeof payload.fileName === "string" ? payload.fileName : null,
    mode: payload.mode === "IMPORT" ? "IMPORT" : "PREVIEW",
    periodMode: payload.periodMode === "DAY" || payload.periodMode === "YEAR" || payload.periodMode === "CUSTOM" || payload.periodMode === "MONTH"
      ? payload.periodMode
      : null,
    year: typeof payload.year === "number" ? payload.year : null,
    month: typeof payload.month === "number" ? payload.month : null,
    rangeStart: typeof payload.rangeStart === "string" ? payload.rangeStart : null,
    rangeEnd: typeof payload.rangeEnd === "string" ? payload.rangeEnd : null,
    sheetName: typeof payload.sheetName === "string" ? payload.sheetName : null,
    replaceExistingPeriod: Boolean(payload.replaceExistingPeriod ?? payload.replaceMonth),
    dryRun: Boolean(payload.dryRun),
    createdCount: typeof summary.created === "number" ? summary.created : 0,
    failedCount: typeof summary.failed === "number" ? summary.failed : 0,
    totalRows: typeof summary.totalRows === "number" ? summary.totalRows : 0,
  };
}

export async function recordTicketWorkbookImportLog(input: {
  actorId: string;
  actorName: string;
  fileName: string | null;
  periodMode: ImportPeriodMode;
  year: number;
  month?: number;
  rangeStart: string;
  rangeEnd: string;
  sheetName?: string;
  dryRun: boolean;
  replaceExistingPeriod: boolean;
  result: TicketWorkbookImportResult;
}) {
  const created = await prisma.auditLog.create({
    data: {
      actorId: input.actorId,
      action: input.dryRun ? "TICKET_IMPORT_PREVIEW" : "TICKET_IMPORT_EXECUTED",
      entityType: "TICKET_IMPORT",
      entityId: "GLOBAL",
      payload: {
        summary: `${input.dryRun ? "Prévisualisation" : "Import"} Excel billets ${input.fileName ?? "sans nom"} sur ${input.rangeStart} -> ${input.rangeEnd}.`,
        actorName: input.actorName,
        fileName: input.fileName,
        periodMode: input.periodMode,
        year: input.year,
        month: input.month ?? null,
        rangeStart: input.rangeStart,
        rangeEnd: input.rangeEnd,
        sheetName: input.sheetName ?? null,
        dryRun: input.dryRun,
        replaceExistingPeriod: input.replaceExistingPeriod,
        mode: input.dryRun ? "PREVIEW" : "IMPORT",
        resultSummary: input.result.summary,
        range: input.result.range,
      } as Prisma.InputJsonValue,
    },
    select: {
      id: true,
      createdAt: true,
      payload: true,
      actor: { select: { name: true, email: true } },
    },
  });

  return asHistoryEntry(created);
}

export async function listTicketWorkbookImportHistory(
  limit = 20,
  filters?: { year?: number; month?: number; actorEmail?: string },
) {
  let actorId: string | undefined;
  if (filters?.actorEmail) {
    const actorEmail = filters.actorEmail.trim().toLowerCase();
    const actor = await prisma.user.findFirst({
      where: { email: { equals: actorEmail } },
      select: { id: true },
    });
    if (!actor) return [];
    actorId = actor.id;
  }

  const logs = await prisma.auditLog.findMany({
    where: {
      action: { in: ["TICKET_IMPORT_PREVIEW", "TICKET_IMPORT_EXECUTED"] },
      entityType: "TICKET_IMPORT",
      ...(actorId ? { actorId } : {}),
    },
    orderBy: { createdAt: "desc" },
    take: limit,
    select: {
      id: true,
      createdAt: true,
      payload: true,
      actor: { select: { name: true, email: true } },
    },
  });

  const entries = logs.map(asHistoryEntry);

  if (filters?.year !== undefined || filters?.month !== undefined) {
    return entries.filter((entry) => {
      if (filters.year !== undefined && entry.year !== filters.year) return false;
      if (filters.month !== undefined && entry.month !== filters.month) return false;
      return true;
    });
  }

  return entries;
}

/** Construit un classeur .xlsx minimal avec une feuille BILLETTERIE (réutilisé par Google Sheets). */
export function buildBilletterieWorkbookBuffer(aoa: unknown[][]): Buffer {
  if (!aoa.length) {
    throw new Error("Aucune donnée à importer depuis la feuille.");
  }
  const workbook = XLSX.utils.book_new();
  const sheet = XLSX.utils.aoa_to_sheet(aoa);
  XLSX.utils.book_append_sheet(workbook, sheet, "BILLETTERIE");
  return Buffer.from(XLSX.write(workbook, { type: "buffer", bookType: "xlsx" }));
}

/** Import BILLETTERIE depuis un tableau (en-têtes + lignes), mêmes règles que l'Excel uploadé. */
export async function importBilletterieFromAoa(options: {
  aoa: unknown[][];
  dryRun?: boolean;
  defaultSellerEmail?: string;
  confirmDuplicateKeys?: string[];
  autoConfirmDuplicates?: boolean;
  /** Défaut true pour Sheets : aucune barrière de date. */
  ignoreSoldAtRange?: boolean;
  syncPayments?: boolean;
  includePreview?: boolean;
  maxPreviewRows?: number;
  /** Début de période (défaut ouvert). */
  startDate?: string;
  endDate?: string;
}): Promise<TicketWorkbookImportResult> {
  // Plage ouverte : un billet du 9 novembre saisi aujourd'hui doit entrer.
  const endDate = options.endDate ?? "2099-12-31";
  const startDate = options.startDate ?? "2000-01-01";
  const year = Number.parseInt(kinshasaDateKey().slice(0, 4), 10) || new Date().getUTCFullYear();

  return importTicketWorkbookFromBuffer({
    fileBuffer: buildBilletterieWorkbookBuffer(options.aoa),
    sheetName: "BILLETTERIE",
    dryRun: options.dryRun ?? false,
    defaultSellerEmail: options.defaultSellerEmail,
    periodMode: "CUSTOM",
    year,
    startDate,
    endDate,
    replaceExistingPeriod: false,
    syncPayments: options.syncPayments !== false,
    confirmDuplicateKeys: options.confirmDuplicateKeys ?? [],
    autoConfirmDuplicates: options.autoConfirmDuplicates ?? false,
    ignoreSoldAtRange: options.ignoreSoldAtRange ?? true,
    includePreview: options.includePreview ?? options.dryRun ?? false,
    maxPreviewRows: options.maxPreviewRows ?? 200,
  });
}

export async function importTicketWorkbookFromBuffer(options: TicketWorkbookImportOptions): Promise<TicketWorkbookImportResult> {
  const dryRun = options.dryRun ?? false;
  const includePreview = options.includePreview ?? dryRun;
  const maxPreviewRows = options.maxPreviewRows ?? 120;
  const range = buildRange(options);
  const workbook = XLSX.read(options.fileBuffer, { type: "buffer", cellDates: true });
  const billetterieSheet = workbook.SheetNames.find((name) => normalizeHeader(name) === "billetterie");
  const ignoredAutoSheets = new Set(["recouvrement", "remboursements", "donnes", "donnees", "virtuel", "billetage"]);
  const sheetNames = options.sheetName
    ? [options.sheetName]
    : billetterieSheet
      ? [billetterieSheet]
      : workbook.SheetNames.filter((name) => {
          const normalized = normalizeHeader(name);
          return name.trim().length > 0 && !ignoredAutoSheets.has(normalized);
        });
  const isBilletterieStyleImport = Boolean(
    billetterieSheet
    && sheetNames.some((name) => normalizeHeader(name) === "billetterie"),
  );
  // Import = complément uniquement : on n'efface jamais les billets déjà en système.
  const replaceExistingPeriod = false;
  const importBatchId = `BILLETTERIE-${new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14)}`;
  const hasDetailedTicketSheets = workbook.SheetNames.some((name) => {
    const sheet = workbook.Sheets[name];
    return sheet ? sheetContainsDetailedTicketHeader(sheet) : false;
  });
  const replacementWindows = buildDetectedReplacementWindows(workbook, sheetNames, range);
  const replacementDateKeys = new Set(replacementWindows.map((window) => window.start.toISOString().slice(0, 10)));

  if (!sheetNames.length) {
    throw new Error("Aucune feuille exploitable détectée dans ce fichier Excel.");
  }

  if (replaceExistingPeriod && replacementWindows.length === 0) {
    throw new Error("Aucune date de vente/émission détectée dans la période choisie (ni feuille journalière, ni dates dans les lignes). Le remplacement ciblé a été annulé pour protéger les données existantes.");
  }

  const [users, teams, airlines] = await Promise.all([
    prisma.user.findMany({ select: { id: true, email: true, name: true } }),
    prisma.team.findMany({ select: { id: true, name: true } }),
    prisma.airline.findMany({
      select: {
        id: true,
        code: true,
        name: true,
        commissionRules: {
          where: { isActive: true },
          select: {
            id: true,
            routePattern: true,
            travelClass: true,
            commissionMode: true,
            systemRatePercent: true,
            markupRatePercent: true,
            defaultBaseFareRatio: true,
            ratePercent: true,
            depositStockTargetAmount: true,
            depositStockConsumedAmount: true,
            batchCommissionAmount: true,
            startsAt: true,
            endsAt: true,
            isActive: true,
          },
        },
      },
    }),
  ]);

  const userByEmail = new Map(users.map((user) => [user.email.trim().toLowerCase(), user]));
  const userByName = new Map(users.map((user) => [normalizePersonKey(user.name), user]));
  const explicitDefaultSellerEmail = options.defaultSellerEmail?.trim().toLowerCase();

  if (explicitDefaultSellerEmail && !userByEmail.has(explicitDefaultSellerEmail)) {
    throw new Error(`L'émetteur par défaut ${explicitDefaultSellerEmail} n'existe pas dans la base. Corrigez le fichier ou laissez ce champ vide.`);
  }
  const usersByPayerKey = new Map<string, string>();
  users.forEach((user) => {
    addLookupCandidate(new Set<string>([normalizeLookupKey(user.name)]), user.name);
    const keys = new Set<string>([
      normalizeLookupKey(user.name),
      compactLookupKey(user.name),
      normalizeLookupKey(`Agent ${user.name}`),
      compactLookupKey(`Agent ${user.name}`),
    ]);
    keys.forEach((key) => {
      if (key) usersByPayerKey.set(key, user.name);
    });
  });
  const teamsByPayerKey = new Map<string, string>();
  teams.forEach((team) => {
    buildTeamLookupCandidates(team.name).forEach((candidate) => {
      const normalizedCandidate = normalizeLookupKey(candidate);
      const compactCandidate = compactLookupKey(candidate);
      if (normalizedCandidate) teamsByPayerKey.set(normalizedCandidate, team.name);
      if (compactCandidate) teamsByPayerKey.set(compactCandidate, team.name);
    });
  });
  const airlineByCode = new Map<string, (typeof airlines)[number]>();
  const airlineByName = new Map<string, (typeof airlines)[number]>();
  airlines.forEach((airline) => {
    registerAirlineLookups(airlineByCode, airlineByName, airline);
  });
  const usedAirlineCodes = new Set(airlines.map((airline) => airline.code.trim().toUpperCase()));

  const syncPayments = options.syncPayments !== false;
  const confirmDuplicateKeys = new Set(
    (options.confirmDuplicateKeys ?? []).map((key) => key.trim()).filter(Boolean),
  );

  const summary: TicketWorkbookImportSummary = {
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
  };

  const errors: string[] = [];
  const pnrSequence = new Map<string, number>();
  const pnrFingerprints = new Map<string, Set<string>>();
  const filePnrOccurrence = new Map<string, number>();
  const usedExistingTicketIds = new Set<string>();
  const reservedIncrementedPnrs = new Set<string>();
  const needsConfirmPreviewReserved = new Set<string>();
  const previewRows: TicketWorkbookImportPreviewRow[] = [];
  const needsConfirmRows: TicketWorkbookImportPreviewRow[] = [];
  let previewTruncated = false;

  let existingPeriodTickets: Array<{
    id: string;
    soldAt: Date;
    amount: number;
    agencyMarkupAmount: number;
    commissionAmount: number;
    commissionModeApplied: CommissionMode;
    commissionCalculationStatus: CommissionCalculationStatus;
    commissionBaseAmount: number;
    baseFareAmount: number | null;
    ticketNumber: string;
    airlineId: string;
    airline: {
      code: string;
      name: string;
    };
  }> = [];

  if (replaceExistingPeriod && replacementWindows.length > 0) {
    existingPeriodTickets = await prisma.ticketSale.findMany({
      where: {
        OR: replacementWindows.map((window) => ({
          soldAt: { gte: window.start, lte: window.end },
        })),
      },
      select: {
        id: true,
        soldAt: true,
        amount: true,
        agencyMarkupAmount: true,
        commissionAmount: true,
        commissionModeApplied: true,
        commissionCalculationStatus: true,
        commissionBaseAmount: true,
        baseFareAmount: true,
        ticketNumber: true,
        airlineId: true,
        airline: {
          select: {
            code: true,
            name: true,
          },
        },
      },
    });

    const ticketIds = existingPeriodTickets.map((ticket) => ticket.id);

    if (!dryRun && ticketIds.length > 0) {
      const depositBalanceBeforeReplace = new Map<string, number>();
      const accountKeys = new Set(
        existingPeriodTickets
          .map((ticket) => getAirlineDepositAccountByAirlineCode(ticket.airline.code)?.key)
          .filter((key): key is string => Boolean(key)),
      );
      for (const accountKey of accountKeys) {
        depositBalanceBeforeReplace.set(accountKey, await getAirlineDepositBalance(prisma, accountKey));
      }

      const REPLACE_CHUNK_SIZE = 40;
      for (let offset = 0; offset < existingPeriodTickets.length; offset += REPLACE_CHUNK_SIZE) {
        const chunk = existingPeriodTickets.slice(offset, offset + REPLACE_CHUNK_SIZE);
        const chunkIds = chunk.map((ticket) => ticket.id);

        await prisma.$transaction(async (tx) => {
          for (const ticket of chunk) {
            const depositAccount = getAirlineDepositAccountByAirlineCode(ticket.airline.code);
            if (!depositAccount) {
              continue;
            }

            const depositCreditAmount = getTicketDepositDebitAmount({
              ...ticket,
              airline: { code: ticket.airline.code },
            });

            if (depositCreditAmount > 0) {
              const knownBalance = depositBalanceBeforeReplace.get(depositAccount.key) ?? 0;
              await recordAirlineDepositMovement(tx, {
                accountKey: depositAccount.key,
                movementType: "CREDIT",
                amount: depositCreditAmount,
                reference: `REMIMPORT ${ticket.ticketNumber}`,
                description: `Restitution suite remplacement import - ${ticket.airline.name}`,
                airlineId: ticket.airlineId,
                ticketSaleId: ticket.id,
                ticketSoldAt: ticket.soldAt,
                skipEligibleTicketSync: true,
                knownBalanceBefore: knownBalance,
              });
              depositBalanceBeforeReplace.set(depositAccount.key, knownBalance + depositCreditAmount);
            }
          }

          await tx.payment.deleteMany({ where: { ticketId: { in: chunkIds } } });
          await tx.ticketSale.deleteMany({ where: { id: { in: chunkIds } } });
        }, { timeout: 120_000, maxWait: 20_000 });
      }
    }
  }

  const [ticketCounts, existingByPnr, consumedByAirline, depositAccountSummaries] = await Promise.all([
    prisma.ticketSale.groupBy({ by: ["airlineId"], _count: { _all: true } }),
    loadExistingTicketsByPnr(),
    prisma.ticketSale.groupBy({ by: ["airlineId"], _sum: { amount: true } }),
    buildAirlineDepositAccountSummaries(prisma),
  ]);
  const initialPnrCounts = new Map<string, number>(
    Array.from(existingByPnr.entries()).map(([key, list]) => [key, list.length]),
  );

  const ticketCountByAirlineId = new Map(ticketCounts.map((entry) => [entry.airlineId, entry._count._all]));
  const consumedAmountByAirlineId = new Map(consumedByAirline.map((entry) => [entry.airlineId, entry._sum.amount ?? 0]));
  const depositBalanceByAccountKey = new Map(depositAccountSummaries.map((account) => [account.key, account.balance]));

  if (replaceExistingPeriod && dryRun && existingPeriodTickets.length > 0) {
    const replacedCountByAirlineId = new Map<string, number>();
    const replacedAmountByAirlineId = new Map<string, number>();
    const restoredDepositByAccountKey = new Map<string, number>();

    for (const ticket of existingPeriodTickets) {
      replacedCountByAirlineId.set(ticket.airlineId, (replacedCountByAirlineId.get(ticket.airlineId) ?? 0) + 1);
      replacedAmountByAirlineId.set(ticket.airlineId, (replacedAmountByAirlineId.get(ticket.airlineId) ?? 0) + ticket.amount);

      const depositAccount = getAirlineDepositAccountByAirlineCode(ticket.airline.code);
      if (!depositAccount) {
        continue;
      }

      const depositCreditAmount = getTicketDepositDebitAmount({
        ...ticket,
        airline: { code: ticket.airline.code },
      });

      if (depositCreditAmount > 0) {
        restoredDepositByAccountKey.set(
          depositAccount.key,
          (restoredDepositByAccountKey.get(depositAccount.key) ?? 0) + depositCreditAmount,
        );
      }
    }

    replacedCountByAirlineId.forEach((count, airlineId) => {
      ticketCountByAirlineId.set(airlineId, Math.max(0, (ticketCountByAirlineId.get(airlineId) ?? 0) - count));
    });

    replacedAmountByAirlineId.forEach((amount, airlineId) => {
      consumedAmountByAirlineId.set(airlineId, Math.max(0, (consumedAmountByAirlineId.get(airlineId) ?? 0) - amount));
    });

    restoredDepositByAccountKey.forEach((amount, accountKey) => {
      depositBalanceByAccountKey.set(accountKey, (depositBalanceByAccountKey.get(accountKey) ?? 0) + amount);
    });
  }

  async function resolveSeller(input: { sellerEmail: string | null; sellerName: string | null }) {
    const sellerEmail = input.sellerEmail?.trim().toLowerCase() ?? null;
    const sellerName = input.sellerName?.trim() ?? null;

    if (!sellerEmail && !sellerName) {
      const fallbackEmail = options.defaultSellerEmail?.trim().toLowerCase();
      if (fallbackEmail && userByEmail.has(fallbackEmail)) {
        return userByEmail.get(fallbackEmail)!;
      }
      return { id: null, email: null, name: null };
    }

    if (sellerEmail && userByEmail.has(sellerEmail)) {
      return userByEmail.get(sellerEmail)!;
    }

    if (sellerName) {
      const key = normalizePersonKey(sellerName);
      if (userByName.has(key)) {
        return userByName.get(key)!;
      }
    }

    return { id: null, email: sellerEmail, name: sellerName ?? sellerEmail };
  }

  for (const sheetName of sheetNames) {
    const sheet = workbook.Sheets[sheetName];
    if (!sheet) continue;

    const rows = toRowsFromMatrix(sheet);
    const sheetDate = parseSheetDateFromName(sheetName, range.anchorYear);
    summary.sheetsProcessed += 1;

    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      summary.totalRows += 1;
      const line = index + 2;

      const ticketNumber = asString(pickValue(row, ["ticketNumber", "ticket_number", "pnr", "code billet", "code billet (pnr)", "numero billet", "num billet", "n° billet", "ticket code", "ticket", "PNR"]));
      const customerNamePreview = asString(pickValue(row, ["customerName", "customer", "passenger", "nom client", "client", "nom passager", "nom du passager", "beneficiare", "beneficiaire"]));
      const sellerNamePreview = asString(pickValue(row, ["sellerName", "commercial", "vendeur", "agent", "nom de l agent", "nom de l'agent", "emeteur", "emetteur", "emeteur/bureau", "emetteur/bureau"]));
      const routePreview = asString(pickValue(row, ["route", "itineraire", "trajet", "from-to", "itineriaire", "itinerare"]));
      const amountPreview = asNumber(pickValue(row, ["amount", "prix", "montant", "ticket amount"]));
      const excelPaymentAmountPreview = asNumber(pickValue(row, ["paiement", "montant paiement", "montant paye", "payment amount", "paid amount"]));
      const excelPaymentDatePreview = asDate(pickValue(row, ["date de paiement", "date paiement", "payment date", "paid at", "paidAt"]));
      const summaryMonthLabel = asString(pickValue(row, ["monthLabel", "mois", "month"])) ?? findMonthLabelInRow(row);
      const summaryMonthNumber = summaryMonthLabel ? monthFromSheetLabel(summaryMonthLabel) : null;
      const summaryTicketCount = asNumber(pickValue(row, ["ticketCount", "billets", "tickets", "nombre billets", "nb billets"]));
      const summaryTotalAmount = asNumber(pickValue(row, ["totalAmount", "totaux", "total", "montant total"]));
      const summaryCommissionAmount = asNumber(pickValue(row, ["commissionAmount", "commission", "commission totale", "commission total"]));
      const isSummaryRow = summaryMonthNumber !== null && summaryTicketCount !== null && summaryTicketCount > 0 && summaryTotalAmount !== null && summaryTotalAmount > 0;

      if (isSummaryRow) {
        const summaryDate = summaryMonthNumber !== null
          ? new Date(Date.UTC(range.anchorYear, summaryMonthNumber - 1, 1, 12, 0, 0, 0))
          : null;
        const message = hasDetailedTicketSheets
          ? "Ligne de synthèse détectée et ignorée: l'import travaille uniquement billet par billet."
          : "Fichier de synthèse globale détecté. Import refusé pour cette ligne: fournissez un fichier détaillé ligne par ligne, sans création automatique.";

        if (hasDetailedTicketSheets) {
          summary.skippedEmpty += 1;
        } else {
          summary.failed += 1;
          errors.push(`[${sheetName}] Ligne ${line}: ${message}`);
        }

        if (includePreview) {
          const stored = pushPreviewRow(previewRows, {
            sheet: sheetName,
            line,
            sourceTicketNumber: ticketNumber,
            finalTicketNumber: null,
            customerName: customerNamePreview,
            sellerName: sellerNamePreview,
            airlineName: asString(pickValue(row, ["airlineName", "compagnie", "airline"])),
            route: routePreview,
            amount: summaryTotalAmount,
            currency: "USD",
            soldAt: summaryDate?.toISOString().slice(0, 10) ?? null,
            status: hasDetailedTicketSheets ? "SKIPPED_EMPTY" : "ERROR",
            message,
          }, maxPreviewRows);
          if (!stored) previewTruncated = true;
        }

        continue;
      }

      if (isHeaderOrSummaryTicketValue(ticketNumber) || (!customerNamePreview && !sellerNamePreview && !routePreview && !amountPreview)) {
        summary.skippedEmpty += 1;
        if (includePreview) {
          const stored = pushPreviewRow(previewRows, {
            sheet: sheetName,
            line,
            sourceTicketNumber: ticketNumber,
            finalTicketNumber: null,
            customerName: customerNamePreview,
            sellerName: sellerNamePreview,
            airlineName: asString(pickValue(row, ["airlineName", "compagnie", "airline"])),
            route: routePreview,
            amount: amountPreview,
            currency: asString(pickValue(row, ["currency", "devise"])) ?? "USD",
            soldAt: sheetDate?.toISOString().slice(0, 10) ?? null,
            status: "SKIPPED_EMPTY",
            message: "Ticket vide ou ligne d'en-tête.",
          }, maxPreviewRows);
          if (!stored) previewTruncated = true;
        }
        continue;
      }

      try {
        const soldAtRaw = pickValue(row, [...SOLD_AT_HEADER_ALIASES]);
        const travelDateRaw = pickValue(row, ["travelDate", "date voyage", "departure date", "date depart", "date de vol"]);
        const soldAt = sheetDate ?? asDate(soldAtRaw) ?? asDate(travelDateRaw) ?? new Date();
        const travelDate = asDate(travelDateRaw) ?? soldAt;
        const excelPaymentAt = asDate(pickValue(row, ["date de paiement", "date paiement", "payment date", "paid at", "paidAt"])) ?? excelPaymentDatePreview;
        // Montant PAIEMENT résolu plus bas (après amount), car "PAYÉ" texte = total billet.

        if (!soldAt || !travelDate) {
          throw new Error("Date de vente ou de voyage invalide.");
        }

        if (!options.ignoreSoldAtRange && (soldAt < range.start || soldAt > range.end)) {
          summary.skippedOutsideRange += 1;
          if (includePreview) {
            const stored = pushPreviewRow(previewRows, {
              sheet: sheetName,
              line,
              sourceTicketNumber: ticketNumber,
              finalTicketNumber: ticketNumber,
              customerName: asString(pickValue(row, ["customerName", "customer", "passenger", "nom client", "client", "nom passager", "nom du passager", "beneficiare", "beneficiaire"])),
              sellerName: asString(pickValue(row, ["sellerName", "commercial", "vendeur", "agent", "nom de l agent", "emeteur", "emetteur", "emeteur/bureau", "emetteur/bureau"])),
              airlineName: asString(pickValue(row, ["airlineName", "compagnie", "airline"])),
              route: asString(pickValue(row, ["route", "itineraire", "trajet", "from-to", "itineriaire", "itinerare"])),
              amount: asNumber(pickValue(row, ["amount", "prix", "montant", "ticket amount"])),
              currency: (asString(pickValue(row, ["currency", "devise"])) ?? "USD").toUpperCase(),
              soldAt: soldAt.toISOString().slice(0, 10),
              paymentAmount: excelPaymentAmountPreview,
              paymentDate: excelPaymentAt?.toISOString().slice(0, 10) ?? null,
              status: "SKIPPED_OUTSIDE_RANGE",
              message: "Date hors période cible.",
            }, maxPreviewRows);
            if (!stored) previewTruncated = true;
          }
          continue;
        }

        const customerName = asString(pickValue(row, ["customerName", "customer", "passenger", "nom client", "client", "nom passager", "nom du passager", "beneficiare", "beneficiaire"]));
        if (!customerName) {
          throw new Error("Nom du client/passager manquant sur la ligne.");
        }

        let route = asString(pickValue(row, ["route", "itineraire", "trajet", "from-to", "itineriaire", "itinerare"]));
        if (!route) {
          throw new Error("Itinéraire manquant sur la ligne.");
        }

        const amount = asNumber(pickValue(row, ["amount", "prix", "montant", "ticket amount"]));
        if (!amount || amount <= 0) {
          throw new Error("Montant billet invalide.");
        }

        // « paiement » exact en premier — ne jamais laisser « montant paye » retomber sur MONTANT.
        const paiementRaw = pickValue(row, ["paiement", "montant paiement", "montantpaye", "payment amount", "paid amount", "montant paye"]);
        const statutPaiementRaw = pickValue(row, ["paymentStatus", "statut paiement", "statut", "etat paiement"]);
        const excelPaymentAmount = resolveBilletteriePaymentTarget({
          paiementRaw,
          statutRaw: statutPaiementRaw,
          ticketAmount: amount,
        });

        let resolvedTicketNumber = ticketNumber ?? "";
        if (looksLikeRouteValue(resolvedTicketNumber) && looksLikePnrValue(route)) {
          const swapped = route;
          route = resolvedTicketNumber;
          resolvedTicketNumber = swapped;
        }

        if (!resolvedTicketNumber.trim()) {
          throw new Error("Numéro/PNR du billet manquant sur la ligne.");
        }

        const currency = (asString(pickValue(row, ["currency", "devise"])) ?? "USD").toUpperCase();
        const baseFareAmount = asNumber(pickValue(row, ["baseFareAmount", "base fare", "basefare", "tarif de base"]));
        const agencyMarkupAmount = asNumber(pickValue(row, ["agencyMarkupAmount", "majoration", "markup", "majoration agence"])) ?? 0;
        const commissionAmountFromFile = asNumber(pickValue(row, [
          "commissionAmount", "commission", "commission brute", "com", "comission", "commission mensuelle", "commission hebdo", "ecart/commission", "ecart commission",
        ])) ?? 0;
        const commissionRateFromFile = asNumber(pickValue(row, ["commissionRateUsed", "commissionRate", "taux commission"])) ?? null;
        const sellerEmail = asString(pickValue(row, ["sellerEmail", "commercialEmail", "agentEmail", "email vendeur", "email agent"]));
        const sellerName = asString(pickValue(row, ["sellerName", "commercial", "vendeur", "agent", "nom de l agent", "nom de l'agent", "emeteur", "emetteur", "emetteur/emitteur", "emitteur", "emeteur/bureau", "emetteur/bureau"]));
        const seller = await resolveSeller({ sellerEmail, sellerName });

        const pnrKey = basePnrKey(resolvedTicketNumber);
        const occurrence = (filePnrOccurrence.get(pnrKey) ?? 0) + 1;
        filePnrOccurrence.set(pnrKey, occurrence);
        const existingForPnr = existingByPnr.get(pnrKey) ?? [];
        const matchedExisting = pickExistingTicketForOccurrence(existingForPnr, usedExistingTicketIds, {
          customerName,
          amount,
          soldAt,
        });

        // PNR déjà en système → on mettra à jour (champs + paiement) après résolution compagnie.
        if (matchedExisting) {
          usedExistingTicketIds.add(matchedExisting.id);
        }

        // Occurrence fichier > billets système : confirmation si la personne a déjà un billet en base.
        const confirmKey = `${sheetName}:${line}`;
        const initialCount = initialPnrCounts.get(pnrKey) ?? 0;
        const isExtraBeyondSystem = !matchedExisting && occurrence > initialCount;
        const willIncrementPnr = isExtraBeyondSystem && (initialCount > 0 || occurrence > 1);
        const proposedExtraPnr = willIncrementPnr
          ? allocateIncrementedPnr(
            pnrKey,
            existingForPnr,
            new Set([...reservedIncrementedPnrs, ...needsConfirmPreviewReserved]),
          )
          : pnrKey;

        const autoConfirmDuplicates = options.autoConfirmDuplicates === true;
        if (
          !matchedExisting
          && isExtraBeyondSystem
          && initialCount > 0
          && !confirmDuplicateKeys.has(confirmKey)
          && !autoConfirmDuplicates
        ) {
          // Numérotation preview seule (ne bloque pas les créations confirmées du même run).
          needsConfirmPreviewReserved.add(proposedExtraPnr);
          summary.needsConfirm += 1;
          const confirmPreview = {
            sheet: sheetName,
            line,
            sourceTicketNumber: ticketNumber,
            finalTicketNumber: proposedExtraPnr,
            customerName,
            sellerName: seller.name ?? sellerName,
            airlineName: asString(pickValue(row, ["airlineName", "compagnie", "airline"])),
            route,
            amount,
            currency,
            soldAt: soldAt.toISOString().slice(0, 10),
            paymentAmount: excelPaymentAmount,
            paymentDate: excelPaymentAt?.toISOString().slice(0, 10) ?? null,
            confirmKey,
            status: "NEEDS_CONFIRM" as const,
            message: `PNR ${pnrKey} déjà présent (${initialCount} en système, occurrence n°${occurrence} dans le fichier). Confirmez pour enregistrer un billet supplémentaire sous ${proposedExtraPnr}.`,
          };
          // Toujours exposer les lignes à confirmer (hors plafond de prévisualisation).
          needsConfirmRows.push(confirmPreview);
          if (includePreview) {
            pushPreviewRow(previewRows, confirmPreview, maxPreviewRows, { force: true });
          }
          continue;
        }

        const airlineCodeRaw = asString(pickValue(row, ["airlineCode", "compagnieCode", "code compagnie", "code"]));
        const airlineNameRaw = asString(pickValue(row, ["airlineName", "compagnie", "airline"]));
        if (!airlineCodeRaw && !airlineNameRaw) {
          throw new Error("Compagnie manquante sur la ligne.");
        }
        const airlineIdentity = resolveAirlineIdentity(airlineCodeRaw, airlineNameRaw);

        let airline = airlineIdentity.canonicalCode ? airlineByCode.get(airlineIdentity.canonicalCode) : null;
        if (!airline) {
          for (const lookupKey of airlineIdentity.lookupKeys) {
            airline = airlineByName.get(lookupKey) ?? null;
            if (airline) break;
          }
        }

        if (!airline) {
          airline = findClosestMapValue(`${airlineCodeRaw ?? ""} ${airlineNameRaw}`.trim(), airlineByName.entries(), 68)
            ?? findClosestMapValue(airlineNameRaw, airlineByName.entries(), 68)
            ?? findClosestMapValue(airlineCodeRaw, airlineByCode.entries(), 80);
        }

        if (!airline) {
          throw new Error(`Compagnie introuvable dans la base: ${airlineNameRaw}${airlineCodeRaw ? ` (${airlineCodeRaw})` : ""}. L'import ne crée pas de nouvelle compagnie automatiquement.`);
        }

        const fingerprint = [
          normalizeLookupKey(customerName),
          normalizeLookupKey(route),
          amount.toFixed(2),
          airline.id,
          soldAt.toISOString().slice(0, 10),
        ].join("|");
        const knownFingerprints = pnrFingerprints.get(pnrKey) ?? new Set<string>();
        if (knownFingerprints.has(fingerprint)) {
          throw new Error(`Doublon détecté dans le fichier importé pour le PNR ${pnrKey}.`);
        }
        knownFingerprints.add(fingerprint);
        pnrFingerprints.set(pnrKey, knownFingerprints);

        const normalizedTicketNumber = willIncrementPnr
          ? allocateIncrementedPnr(pnrKey, existingForPnr, reservedIncrementedPnrs)
          : pnrKey;
        pnrSequence.set(pnrKey, (pnrSequence.get(pnrKey) ?? 0) + 1);

        const travelClass = parseTravelClass(pickValue(row, ["travelClass", "classe", "class"]));
        const activeRule = pickCommissionRule(airline.commissionRules, route, travelClass) ?? null;
        const afterDepositRule = activeRule?.commissionMode === CommissionMode.AFTER_DEPOSIT ? activeRule : null;
        const isAirFast = isAirFastLike(airline);
        const depositAccount = getAirlineDepositAccountByAirlineCode(airline.code);

        if (depositAccount) {
          const availableDepositBalance = depositBalanceByAccountKey.get(depositAccount.key) ?? 0;
          depositBalanceByAccountKey.set(depositAccount.key, availableDepositBalance);
        }

        // Import Excel : BaseFare non obligatoire (même ACG / ET) — on encode le billet tel quel.
        // Les compteurs dépôt / AirFast ne bougent que pour les créations (pas les mises à jour).
        const consumedBefore = afterDepositRule ? (consumedAmountByAirlineId.get(airline.id) ?? 0) : 0;
        const nextAirfastTicketNumber = isAirFast
          ? (matchedExisting ? (ticketCountByAirlineId.get(airline.id) ?? 0) : (ticketCountByAirlineId.get(airline.id) ?? 0) + 1)
          : 0;
        if (!matchedExisting && isAirFast) {
          ticketCountByAirlineId.set(airline.id, nextAirfastTicketNumber);
        }
        if (!matchedExisting && afterDepositRule) {
          consumedAmountByAirlineId.set(airline.id, consumedBefore + amount);
        }

        const resolvedCommission = resolveTicketCommissionOnSale({
          airlineCode: airline.code,
          ticketAmount: amount,
          baseFareAmount,
          agencyMarkupAmount,
          rule: activeRule,
          consumedBeforeForAfterDeposit: consumedBefore,
          airFastSaleOrder: nextAirfastTicketNumber,
          commissionAmountFromFile: activeRule ? null : commissionAmountFromFile,
          commissionRateFromFile: commissionRateFromFile,
        });

        const payerName = resolveImportedPayerName(asString(pickValue(row, ["payerName", "payant", "nom payeur"])), {
          usersByKey: usersByPayerKey,
          teamsByKey: teamsByPayerKey,
          userKeys: Array.from(usersByPayerKey.keys()),
          teamKeys: Array.from(teamsByPayerKey.keys()),
        });
        const saleNature = parseSaleNature(pickValue(row, ["saleNature", "nature vente", "nature"]));
        const paymentStatusFromFile = (() => {
          const fromStatut = parsePaymentStatus(statutPaiementRaw);
          if (excelPaymentAmount != null && excelPaymentAmount > 0) {
            if (excelPaymentAmount + 0.01 >= amount) return PaymentStatus.PAID;
            return PaymentStatus.PARTIAL;
          }
          if (excelPaymentAmount === 0) return PaymentStatus.UNPAID;
          return fromStatut;
        })();

        const data: Prisma.TicketSaleUncheckedCreateInput = {
          ticketNumber: normalizedTicketNumber,
          customerName,
          route,
          travelClass,
          travelDate,
          soldAt,
          amount,
          baseFareAmount: resolvedCommission.baseFareAmount,
          currency,
          airlineId: airline.id,
          ...(seller.id ? { sellerId: seller.id } : {}),
          sellerName: seller.name ?? undefined,
          saleNature,
          paymentStatus: paymentStatusFromFile,
          payerName,
          agencyMarkupPercent: 0,
          agencyMarkupAmount,
          commissionBaseAmount: resolvedCommission.commissionBaseAmount,
          commissionCalculationStatus: resolvedCommission.commissionCalculationStatus,
          commissionRateUsed: resolvedCommission.commissionRateUsed,
          commissionAmount: resolvedCommission.commissionAmount,
          commissionModeApplied: resolvedCommission.commissionModeApplied,
          notes: [
            isBilletterieStyleImport ? `IMPORT_BILLETTERIE:${importBatchId}` : null,
            asString(pickValue(row, ["notes", "observation", "commentaire"])),
          ].filter(Boolean).join(" | ") || null,
        };

        // Excel = source de vérité : billet déjà présent → maj fiche + alignement paiement.
        if (matchedExisting) {
          const updateResult = await updateTicketFromBilletterie({
            ticketId: matchedExisting.id,
            dryRun,
            data: {
              customerName,
              route,
              travelClass,
              travelDate,
              soldAt,
              amount,
              baseFareAmount: resolvedCommission.baseFareAmount,
              currency,
              airlineId: airline.id,
              ...(seller.id ? { sellerId: seller.id } : { sellerId: null }),
              sellerName: seller.name ?? sellerName ?? null,
              saleNature,
              payerName,
              agencyMarkupAmount,
              commissionBaseAmount: resolvedCommission.commissionBaseAmount,
              commissionCalculationStatus: resolvedCommission.commissionCalculationStatus,
              commissionRateUsed: resolvedCommission.commissionRateUsed,
              commissionAmount: resolvedCommission.commissionAmount,
              commissionModeApplied: resolvedCommission.commissionModeApplied,
            },
          });

          let paymentMessage: string | null = null;
          let paymentSynced = false;
          let status: TicketWorkbookImportPreviewRow["status"] = updateResult.action === "UPDATED" ? "UPDATED" : "EXISTS";

          if (syncPayments && excelPaymentAmount !== null) {
            const sync = await syncTicketPaymentFromBilletterie({
              ticketId: matchedExisting.id,
              ticketNumber: matchedExisting.ticketNumber,
              excelPaidAmount: excelPaymentAmount,
              excelPaidAt: excelPaymentAt,
              dryRun,
            });
            if (sync.action === "SYNC") {
              summary.paymentsSynced += 1;
              paymentSynced = true;
              status = "PAYMENT_SYNC";
              paymentMessage = sync.message;
            } else if (sync.action === "SKIPPED_NO_RATE") {
              paymentMessage = sync.message;
            } else {
              paymentMessage = sync.message;
            }
          }

          if (updateResult.action === "UPDATED" || paymentSynced) {
            summary.updated += 1;
          } else {
            summary.skippedExisting += 1;
          }

          if (includePreview) {
            const stored = pushPreviewRow(previewRows, {
              sheet: sheetName,
              line,
              sourceTicketNumber: ticketNumber,
              finalTicketNumber: matchedExisting.ticketNumber,
              customerName,
              sellerName: seller.name ?? sellerName,
              airlineName: airline.name,
              route,
              amount,
              currency,
              soldAt: soldAt.toISOString().slice(0, 10),
              paymentAmount: excelPaymentAmount,
              paymentDate: excelPaymentAt?.toISOString().slice(0, 10) ?? null,
              status,
              message: [updateResult.message, paymentMessage].filter(Boolean).join(" "),
            }, maxPreviewRows);
            if (!stored) previewTruncated = true;
          }
          continue;
        }

        const depositDebitAmount = depositAccount
          ? getTicketDepositDebitAmount({
            amount,
            agencyMarkupAmount,
            commissionAmount: resolvedCommission.commissionAmount,
            commissionModeApplied: resolvedCommission.commissionModeApplied,
            commissionCalculationStatus: resolvedCommission.commissionCalculationStatus,
            commissionBaseAmount: resolvedCommission.commissionBaseAmount,
            baseFareAmount: resolvedCommission.baseFareAmount,
            airline: { code: airline.code },
          })
          : 0;

        let createdTicketId: string | null = null;
        let paymentSyncMessage: string | null = null;

        if (dryRun) {
          if (depositAccount) {
            depositBalanceByAccountKey.set(depositAccount.key, (depositBalanceByAccountKey.get(depositAccount.key) ?? 0) - depositDebitAmount);
          }
          summary.created += 1;
          if (syncPayments && excelPaymentAmount !== null) {
            summary.paymentsSynced += 1;
            paymentSyncMessage = `Paiement Excel cible: ${excelPaymentAmount.toFixed(2)} USD${excelPaymentAt ? ` le ${excelPaymentAt.toISOString().slice(0, 10)}` : ""}.`;
          }
        } else {
          await prisma.$transaction(async (tx) => {
            const createdTicket = await tx.ticketSale.create({ data });
            createdTicketId = createdTicket.id;

            if (depositAccount && depositDebitAmount > 0) {
              const knownBalance = depositBalanceByAccountKey.get(depositAccount.key) ?? 0;
              await recordAirlineDepositMovement(tx, {
                accountKey: depositAccount.key,
                movementType: "DEBIT",
                amount: depositDebitAmount,
                reference: `PNR ${normalizedTicketNumber}`,
                description: `Débit automatique import billet ${normalizedTicketNumber} - ${airline.name}`,
                airlineId: airline.id,
                ticketSaleId: createdTicket.id,
                ticketSoldAt: soldAt,
                createdAt: soldAt,
                skipEligibleTicketSync: true,
                knownBalanceBefore: knownBalance,
              });
              depositBalanceByAccountKey.set(depositAccount.key, knownBalance - depositDebitAmount);
            }
          }, { timeout: 60_000, maxWait: 20_000 });
          summary.created += 1;

          if (createdTicketId && syncPayments && excelPaymentAmount !== null) {
            const sync = await syncTicketPaymentFromBilletterie({
              ticketId: createdTicketId,
              ticketNumber: normalizedTicketNumber,
              excelPaidAmount: excelPaymentAmount,
              excelPaidAt: excelPaymentAt,
              dryRun: false,
            });
            if (sync.action === "SYNC") {
              summary.paymentsSynced += 1;
              paymentSyncMessage = sync.message;
            } else if (sync.action === "SKIPPED_NO_RATE") {
              paymentSyncMessage = sync.message;
            }
          }
        }

        if (includePreview) {
          const stored = pushPreviewRow(previewRows, {
            sheet: sheetName,
            line,
            sourceTicketNumber: ticketNumber,
            finalTicketNumber: normalizedTicketNumber,
            customerName,
            sellerName: seller.name ?? sellerName,
            airlineName: airline.name,
            route,
            amount,
            currency,
            soldAt: soldAt.toISOString().slice(0, 10),
            paymentAmount: excelPaymentAmount,
            paymentDate: excelPaymentAt?.toISOString().slice(0, 10) ?? null,
            confirmKey: existingForPnr.length > 0 ? confirmKey : null,
            status: paymentSyncMessage?.startsWith("Paiement") ? "PAYMENT_SYNC" : "READY",
            message: [
              dryRun ? "Prêt à importer." : "Importé.",
              willIncrementPnr ? `(billet supplémentaire: ${pnrKey} → ${normalizedTicketNumber})` : null,
              paymentSyncMessage,
            ].filter(Boolean).join(" "),
          }, maxPreviewRows);
          if (!stored) previewTruncated = true;
        }
      } catch (error) {
        summary.failed += 1;
        const message = error instanceof Error ? error.message : String(error);
        errors.push(`[${sheetName}] Ligne ${line} (${ticketNumber}): ${message}`);
        if (includePreview) {
          const stored = pushPreviewRow(previewRows, {
            sheet: sheetName,
            line,
            sourceTicketNumber: ticketNumber,
            finalTicketNumber: ticketNumber,
            customerName: asString(pickValue(row, ["customerName", "customer", "passenger", "nom client", "client", "nom passager", "beneficiare", "beneficiaire"])),
            sellerName: asString(pickValue(row, ["sellerName", "commercial", "vendeur", "agent", "emeteur", "emetteur"])),
            airlineName: asString(pickValue(row, ["airlineName", "compagnie", "airline"])),
            route: asString(pickValue(row, ["route", "itineraire", "trajet", "from-to", "itineriaire", "itinerare"])),
            amount: asNumber(pickValue(row, ["amount", "prix", "montant", "ticket amount"])),
            currency: (asString(pickValue(row, ["currency", "devise"])) ?? "USD").toUpperCase(),
            soldAt: null,
            status: "ERROR",
            message,
          }, maxPreviewRows);
          if (!stored) previewTruncated = true;
        }
      }
    }
  }

  return {
    summary,
    errors,
    range: {
      start: range.start.toISOString().slice(0, 10),
      end: range.end.toISOString().slice(0, 10),
    },
    sheetNames,
    previewRows,
    needsConfirmRows,
    previewTruncated,
  };
}