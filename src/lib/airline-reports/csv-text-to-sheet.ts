import { detectCsvDelimiter, splitCsvLine } from "@/lib/airline-reports/parse-caa";

const PREVIEW_MAX = 5000;

/**
 * Turn uploaded CSV/TSV text into a spreadsheet matrix for SheetPreviewDialog.
 */
export function csvTextToSheet(csvText: string): {
  columns: string[];
  rows: string[][];
  truncated: boolean;
  dataRowCount: number;
} {
  const lines = String(csvText || "")
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0);
  if (!lines.length) {
    return { columns: [], rows: [], truncated: false, dataRowCount: 0 };
  }

  const delimiter = detectCsvDelimiter(lines[0] || "");
  const columns = splitCsvLine(lines[0] || "", delimiter).map((h, i) => {
    const t = h.trim();
    return t || `Col ${i + 1}`;
  });

  const dataLines = lines.slice(1);
  const truncated = dataLines.length > PREVIEW_MAX;
  const slice = truncated ? dataLines.slice(0, PREVIEW_MAX) : dataLines;
  const rows = slice.map((line) => {
    const cells = splitCsvLine(line, delimiter);
    return columns.map((_, i) => (cells[i] != null ? String(cells[i]) : ""));
  });

  return {
    columns,
    rows,
    truncated,
    dataRowCount: dataLines.length,
  };
}
