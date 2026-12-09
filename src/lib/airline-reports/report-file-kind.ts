export type ReportFileKind =
  | "csv"
  | "xlsx"
  | "xls"
  | "xlsm"
  | "xlsb"
  | "ods"
  | "tsv"
  | "unknown";

const KIND_LABELS: Record<ReportFileKind, string> = {
  csv: "CSV",
  xlsx: "Excel (.xlsx)",
  xls: "Excel 97-2003 (.xls)",
  xlsm: "Excel avec macros (.xlsm)",
  xlsb: "Excel binaire (.xlsb)",
  ods: "OpenDocument (.ods)",
  tsv: "TSV (tabulations)",
  unknown: "Inconnu",
};

const EXCEL_EXT = /\.(xlsx|xls|xlsm|xlsb|ods)$/i;
const CSV_EXT = /\.(csv|txt)$/i;
const TSV_EXT = /\.(tsv|tab)$/i;

function extOf(name: string): string {
  const m = name.toLowerCase().match(/\.([a-z0-9]+)$/);
  return m ? m[1] : "";
}

/** Detect report file kind from name + optional magic bytes. */
export function detectReportFileKind(
  filename: string,
  bytes?: Uint8Array | ArrayBuffer | null
): ReportFileKind {
  const name = filename || "";
  const ext = extOf(name);
  const buf =
    bytes instanceof ArrayBuffer
      ? new Uint8Array(bytes)
      : bytes
        ? bytes
        : null;

  if (buf && buf.length >= 4) {
    if (
      buf[0] === 0xd0 &&
      buf[1] === 0xcf &&
      buf[2] === 0x11 &&
      buf[3] === 0xe0
    ) {
      return "xls";
    }
    if (buf[0] === 0x50 && buf[1] === 0x4b) {
      if (ext === "xlsm") return "xlsm";
      if (ext === "xlsb") return "xlsb";
      if (ext === "ods") return "ods";
      return "xlsx";
    }
  }

  if (ext === "xlsx") return "xlsx";
  if (ext === "xls") return "xls";
  if (ext === "xlsm") return "xlsm";
  if (ext === "xlsb") return "xlsb";
  if (ext === "ods") return "ods";
  if (ext === "tsv" || ext === "tab") return "tsv";
  if (ext === "csv" || ext === "txt") return "csv";

  if (buf) {
    const sample = new TextDecoder("utf-8", { fatal: false }).decode(
      buf.slice(0, 2048)
    );
    if (sample.includes("\t") && /pnr|passenger|net\s*fare/i.test(sample)) {
      return "tsv";
    }
    if (/pnr|passenger|net\s*fare/i.test(sample)) {
      return "csv";
    }
  }

  return "unknown";
}

export function reportKindLabel(kind: ReportFileKind): string {
  return KIND_LABELS[kind] || KIND_LABELS.unknown;
}

export function isAcceptedReportFilename(name: string): boolean {
  return EXCEL_EXT.test(name) || CSV_EXT.test(name) || TSV_EXT.test(name);
}
