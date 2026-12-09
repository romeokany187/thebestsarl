import { convertReportFile, MAX_REPORT_UPLOAD_BYTES } from "@/lib/airline-reports/convert-report";
import { isAcceptedReportFilename } from "@/lib/airline-reports/report-file-kind";
import { detectReportSource } from "@/lib/airline-reports/detect-report-source";
import { splitEthAirCongoReport } from "@/lib/airline-reports/parse-eth-aircongo";
import { treatReportCsv, type TreatedReportRow } from "@/lib/airline-reports/treat-report-csv";

export type ExtractedBilletterieBatch = {
  source: "caa" | "eth_aircongo" | "unknown";
  filename: string;
  kindLabel: string;
  rows: Array<TreatedReportRow & { compagnie: string }>;
  skippedFinance: boolean;
  warnings: string[];
};

function withCompagnie(rows: TreatedReportRow[], compagnie: string) {
  return rows.map((row) => ({ ...row, compagnie }));
}

/**
 * Convertit un fichier rapport compagnie en lignes prêtes pour BILLETTERIE.
 * N'écrit ni DB ni Sheets.
 */
export async function extractTreatedRowsForBilletterie(
  file: File,
): Promise<ExtractedBilletterieBatch> {
  if (!isAcceptedReportFilename(file.name)) {
    throw new Error("Format non accepté. Utilisez CSV, TSV, XLSX, XLS ou ODS.");
  }
  if (file.size > MAX_REPORT_UPLOAD_BYTES) {
    throw new Error(
      `Fichier trop volumineux (max ${Math.round(MAX_REPORT_UPLOAD_BYTES / (1024 * 1024))} Mo).`,
    );
  }

  const converted = await convertReportFile(file);
  const source = detectReportSource(converted.csvText);
  const warnings: string[] = [];

  if (source === "finance") {
    return {
      source: "unknown",
      filename: converted.sourceFilename,
      kindLabel: converted.kindLabel,
      rows: [],
      skippedFinance: true,
      warnings: [
        "Fichier financier détecté (colonne PAIEMENT). Utilisez un export ventes billets compagnie.",
      ],
    };
  }

  if (source === "eth_aircongo") {
    const split = splitEthAirCongoReport(converted.csvText);
    warnings.push(...(split.warnings ?? []));
    const air = treatReportCsv(split.airCongoCaaCsv);
    const eth = treatReportCsv(split.ethiopianCaaCsv);
    warnings.push(...air.parse.warnings, ...eth.parse.warnings);
    return {
      source: "eth_aircongo",
      filename: converted.sourceFilename,
      kindLabel: converted.kindLabel,
      rows: [
        ...withCompagnie(air.rows, "AIR CONGO"),
        ...withCompagnie(eth.rows, "ETHIOPIAN"),
      ],
      skippedFinance: false,
      warnings,
    };
  }

  const treated = treatReportCsv(converted.csvText);
  if (treated.parse.missingRequiredColumns) {
    throw new Error(
      "Colonnes obligatoires manquantes (Passenger Name, PNR, Net Fare).",
    );
  }
  warnings.push(...treated.parse.warnings);

  return {
    source: source === "caa" ? "caa" : "unknown",
    filename: converted.sourceFilename,
    kindLabel: converted.kindLabel,
    rows: withCompagnie(treated.rows, "CAA"),
    skippedFinance: false,
    warnings,
  };
}
