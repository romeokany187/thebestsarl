/**
 * Traitement / extraction des rapports Excel-CSV compagnies
 * (porté depuis TravelCollect / reportcaa — sans écriture DB).
 */

export {
  convertReportFile,
  MAX_REPORT_UPLOAD_BYTES,
  type ConvertedReport,
} from "@/lib/airline-reports/convert-report";
export {
  detectReportFileKind,
  isAcceptedReportFilename,
  reportKindLabel,
  type ReportFileKind,
} from "@/lib/airline-reports/report-file-kind";
export {
  detectReportSource,
  type ReportSourceKind,
} from "@/lib/airline-reports/detect-report-source";
export {
  treatReportCsv,
  treatedDownloadFilename,
  treatedRowsToSheet,
  TREATED_REPORT_COLUMNS,
  type TreatReportResult,
  type TreatedReportRow,
} from "@/lib/airline-reports/treat-report-csv";
export {
  isEthAirCongoReport,
  splitEthAirCongoReport,
  ethAirCongoPreviewStats,
} from "@/lib/airline-reports/parse-eth-aircongo";
export { parseCaaCsv } from "@/lib/airline-reports/parse-caa";
export {
  extractTreatedRowsForBilletterie,
  extractCombinedTreatedRowsForBilletterie,
  type ExtractedBilletterieBatch,
  type BilletterieTreatedRow,
} from "@/lib/airline-reports/extract-for-billetterie";
