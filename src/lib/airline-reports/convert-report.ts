import * as XLSX from "xlsx";
import { excelValueToCaaDateString } from "@/lib/airline-reports/caa-date";
import {
  detectReportFileKind,
  isAcceptedReportFilename,
  reportKindLabel,
  type ReportFileKind,
} from "@/lib/airline-reports/report-file-kind";
import { decodeCsvBytes } from "@/lib/airline-reports/decode-csv-text";

export type { ReportFileKind };
export { detectReportFileKind, isAcceptedReportFilename, reportKindLabel };

export type ConvertedReport = {
  kind: ReportFileKind;
  kindLabel: string;
  converted: boolean;
  csvText: string;
  filename: string;
  sourceFilename: string;
  sheetName?: string;
};

const MAX_BYTES = 12 * 1024 * 1024; // 12 MB

function escapeCsvCell(value: unknown): string {
  if (value == null) return "";
  let s: string;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "";
    s = String(value);
  } else if (value instanceof Date) {
    s = excelValueToCaaDateString(value) || "";
  } else {
    s = String(value);
  }
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function sheetToCsv(sheet: XLSX.WorkSheet): string {
  const rows = XLSX.utils.sheet_to_json(sheet, {
    header: 1,
    raw: true,
    defval: "",
    blankrows: false,
  }) as unknown[][];

  if (!rows.length) return "";

  const cleaned = rows.filter((row) =>
    (row || []).some((c) => String(c ?? "").trim() !== "")
  );

  return cleaned
    .map((row) => row.map((cell) => escapeCsvCell(cell)).join(","))
    .join("\n");
}

/** Pick the sheet that looks most like a CAA export. */
function pickBestSheet(wb: XLSX.WorkBook): {
  name: string;
  sheet: XLSX.WorkSheet;
} {
  const names = wb.SheetNames || [];
  if (!names.length) {
    throw new Error("Classeur Excel vide (aucune feuille)");
  }

  let best = names[0];
  let bestScore = -1;

  for (const name of names) {
    const sheet = wb.Sheets[name];
    if (!sheet) continue;
    const preview = XLSX.utils.sheet_to_csv(sheet, { FS: ",", RS: "\n" }).slice(
      0,
      4000
    );
    let score = 0;
    if (/pnr/i.test(preview)) score += 5;
    if (/passenger|passager/i.test(preview)) score += 4;
    if (/net\s*fare/i.test(preview)) score += 4;
    if (/paiement/i.test(preview)) score += 4;
    if (/agent\s*id/i.test(preview)) score += 2;
    if (/ticket/i.test(preview)) score += 1;
    if (score > bestScore) {
      bestScore = score;
      best = name;
    }
  }

  return { name: best, sheet: wb.Sheets[best]! };
}

function excelBufferToCsv(buffer: ArrayBuffer): {
  csvText: string;
  sheetName: string;
} {
  const wb = XLSX.read(buffer, {
    type: "array",
    cellDates: true,
    raw: false,
  });
  const { name, sheet } = pickBestSheet(wb);
  const csvText = sheetToCsv(sheet);
  if (!csvText.trim()) {
    throw new Error("La feuille Excel sélectionnée est vide");
  }
  return { csvText, sheetName: name };
}

function tsvToCsv(text: string): string {
  return text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((line) =>
      line
        .split("\t")
        .map((cell) => escapeCsvCell(cell))
        .join(",")
    )
    .join("\n");
}

/**
 * Detect file type and convert Excel / TSV uploads to CSV text for the CAA parser.
 * Server-side only (uses SheetJS).
 */
export async function convertReportFile(file: File): Promise<ConvertedReport> {
  if (!(file instanceof File) || file.size <= 0) {
    throw new Error("Fichier vide");
  }
  if (file.size > MAX_BYTES) {
    throw new Error("Fichier trop volumineux (max 12 Mo)");
  }

  const sourceFilename = (file.name || "upload").slice(0, 180);
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const kind = detectReportFileKind(sourceFilename, bytes);
  const kindLabel = reportKindLabel(kind);

  if (kind === "unknown") {
    const asText = decodeCsvBytes(bytes);
    if (
      /pnr|passenger|net\s*fare|transactionid|ticket status|statut du billet|date de paiement/i.test(
        asText.slice(0, 4000)
      )
    ) {
      return {
        kind: "csv",
        kindLabel: reportKindLabel("csv"),
        converted: false,
        csvText: asText,
        filename: sourceFilename.replace(/\.[^.]+$/, "") + ".csv",
        sourceFilename,
      };
    }
    throw new Error(
      "Type de fichier non reconnu. Utilisez CSV ou Excel (.xlsx, .xls, .xlsm, .xlsb, .ods)."
    );
  }

  if (kind === "csv") {
    const csvText = decodeCsvBytes(bytes);
    return {
      kind,
      kindLabel,
      converted: false,
      csvText,
      filename: sourceFilename,
      sourceFilename,
    };
  }

  if (kind === "tsv") {
    const text = decodeCsvBytes(bytes);
    return {
      kind,
      kindLabel,
      converted: true,
      csvText: tsvToCsv(text),
      filename: sourceFilename.replace(/\.[^.]+$/, "") + ".csv",
      sourceFilename,
    };
  }

  try {
    const { csvText, sheetName } = excelBufferToCsv(buffer);
    return {
      kind,
      kindLabel,
      converted: true,
      csvText,
      filename: sourceFilename.replace(/\.[^.]+$/, "") + ".csv",
      sourceFilename,
      sheetName,
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Conversion Excel impossible";
    throw new Error(`Échec conversion ${kindLabel} → CSV : ${msg}`);
  }
}

export { MAX_BYTES as MAX_REPORT_UPLOAD_BYTES };
