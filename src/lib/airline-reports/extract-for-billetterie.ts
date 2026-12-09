import { convertReportFile, MAX_REPORT_UPLOAD_BYTES } from "@/lib/airline-reports/convert-report";
import { isAcceptedReportFilename } from "@/lib/airline-reports/report-file-kind";
import { detectReportSource } from "@/lib/airline-reports/detect-report-source";
import { splitEthAirCongoReport } from "@/lib/airline-reports/parse-eth-aircongo";
import { treatReportCsv, type TreatedReportRow } from "@/lib/airline-reports/treat-report-csv";

export type BilletterieTreatedRow = TreatedReportRow & { compagnie: string };

export type ExtractedBilletterieBatch = {
  source: "caa" | "eth_aircongo" | "combined" | "unknown";
  filename: string;
  kindLabel: string;
  rows: BilletterieTreatedRow[];
  skippedFinance: boolean;
  warnings: string[];
  counts: {
    caa: number;
    airCongo: number;
    ethiopian: number;
  };
};

function withCompagnie(rows: TreatedReportRow[], compagnie: string): BilletterieTreatedRow[] {
  return rows.map((row) => ({ ...row, compagnie }));
}

async function validateAndConvert(file: File, label: string) {
  if (!isAcceptedReportFilename(file.name)) {
    throw new Error(`${label} : format non accepté (CSV, TSV, XLSX, XLS ou ODS).`);
  }
  if (file.size > MAX_REPORT_UPLOAD_BYTES) {
    throw new Error(
      `${label} trop volumineux (max ${Math.round(MAX_REPORT_UPLOAD_BYTES / (1024 * 1024))} Mo).`,
    );
  }
  return convertReportFile(file);
}

/**
 * Convertit un fichier rapport compagnie en lignes prêtes pour BILLETTERIE.
 * N'écrit ni DB ni Sheets.
 */
export async function extractTreatedRowsForBilletterie(
  file: File,
): Promise<ExtractedBilletterieBatch> {
  const converted = await validateAndConvert(file, "Fichier");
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
      counts: { caa: 0, airCongo: 0, ethiopian: 0 },
    };
  }

  if (source === "eth_aircongo") {
    const split = splitEthAirCongoReport(converted.csvText);
    warnings.push(...(split.warnings ?? []));
    const air = treatReportCsv(split.airCongoCaaCsv);
    const eth = treatReportCsv(split.ethiopianCaaCsv);
    warnings.push(...air.parse.warnings, ...eth.parse.warnings);
    const airRows = withCompagnie(air.rows, "AIR CONGO");
    const ethRows = withCompagnie(eth.rows, "ETHIOPIAN");
    return {
      source: "eth_aircongo",
      filename: converted.sourceFilename,
      kindLabel: converted.kindLabel,
      rows: [...airRows, ...ethRows],
      skippedFinance: false,
      warnings,
      counts: {
        caa: 0,
        airCongo: airRows.length,
        ethiopian: ethRows.length,
      },
    };
  }

  const treated = treatReportCsv(converted.csvText);
  if (treated.parse.missingRequiredColumns) {
    throw new Error(
      "Colonnes obligatoires manquantes (Passenger Name, PNR, Net Fare).",
    );
  }
  warnings.push(...treated.parse.warnings);
  const rows = withCompagnie(treated.rows, "CAA");

  return {
    source: source === "caa" ? "caa" : "unknown",
    filename: converted.sourceFilename,
    kindLabel: converted.kindLabel,
    rows,
    skippedFinance: false,
    warnings,
    counts: { caa: rows.length, airCongo: 0, ethiopian: 0 },
  };
}

/**
 * Fusion CAA + export combiné Air Congo / Ethiopian → lignes BILLETTERIE.
 * Même logique que reportcaa (les deux fichiers obligatoires).
 */
export async function extractCombinedTreatedRowsForBilletterie(input: {
  caaFile: File;
  ethFile: File;
}): Promise<ExtractedBilletterieBatch> {
  const warnings: string[] = [];
  const rows: BilletterieTreatedRow[] = [];
  let caaCount = 0;
  let airCongoCount = 0;
  let ethiopianCount = 0;

  const caaConverted = await validateAndConvert(input.caaFile, "Rapport CAA");
  const ethConverted = await validateAndConvert(
    input.ethFile,
    "Rapport Air Congo / Ethiopian",
  );

  const caaSource = detectReportSource(caaConverted.csvText);
  if (caaSource === "finance") {
    return {
      source: "unknown",
      filename: `${caaConverted.sourceFilename} + ${ethConverted.sourceFilename}`,
      kindLabel: "CAA + ETH/Air Congo",
      rows: [],
      skippedFinance: true,
      warnings: [
        "Le fichier CAA ressemble à un registre financier. Utilisez l’export ventes billets.",
      ],
      counts: { caa: 0, airCongo: 0, ethiopian: 0 },
    };
  }
  if (caaSource === "eth_aircongo") {
    throw new Error(
      "Le premier fichier doit être le rapport CAA (pas Air Congo / Ethiopian).",
    );
  }

  const caaTreated = treatReportCsv(caaConverted.csvText);
  if (caaTreated.parse.missingRequiredColumns) {
    throw new Error(
      "CAA : colonnes obligatoires manquantes (Passenger Name, PNR, Net Fare).",
    );
  }
  warnings.push(...caaTreated.parse.warnings);
  const caaRows = withCompagnie(caaTreated.rows, "CAA");
  rows.push(...caaRows);
  caaCount = caaRows.length;

  const ethSource = detectReportSource(ethConverted.csvText);
  if (ethSource === "finance") {
    throw new Error(
      "Le second fichier ressemble à un registre financier. Utilisez l’export combiné Air Congo + Ethiopian.",
    );
  }
  if (ethSource !== "eth_aircongo") {
    throw new Error(
      "Le second fichier doit être l’export combiné Air Congo + Ethiopian.",
    );
  }

  const split = splitEthAirCongoReport(ethConverted.csvText);
  warnings.push(...(split.warnings ?? []));
  const air = treatReportCsv(split.airCongoCaaCsv);
  const eth = treatReportCsv(split.ethiopianCaaCsv);
  warnings.push(...air.parse.warnings, ...eth.parse.warnings);
  const airRows = withCompagnie(air.rows, "AIR CONGO");
  const ethRows = withCompagnie(eth.rows, "ETHIOPIAN");
  rows.push(...airRows, ...ethRows);
  airCongoCount = airRows.length;
  ethiopianCount = ethRows.length;

  rows.sort((a, b) => {
    const byIssue = a.issueDate.localeCompare(b.issueDate);
    if (byIssue !== 0) return byIssue;
    const byPnr = a.pnr.localeCompare(b.pnr);
    if (byPnr !== 0) return byPnr;
    return a.passengerName.localeCompare(b.passengerName);
  });

  return {
    source: "combined",
    filename: `${caaConverted.sourceFilename} + ${ethConverted.sourceFilename}`,
    kindLabel: "CAA + ETH/Air Congo",
    rows,
    skippedFinance: false,
    warnings,
    counts: {
      caa: caaCount,
      airCongo: airCongoCount,
      ethiopian: ethiopianCount,
    },
  };
}
