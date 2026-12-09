import { isEthAirCongoReport } from "@/lib/airline-reports/parse-eth-aircongo";

/** Distinguish CAA ticket exports, ETH/Air Congo exports, and finance registers. */

export type ReportSourceKind = "caa" | "eth_aircongo" | "finance" | "unknown";

export function detectReportSource(csvText: string): ReportSourceKind {
  const header = (csvText || "")
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .slice(0, 4)
    .join(" ")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");

  // CAA-shaped exports win first — never route them through the ETH&AIRCONGO split.
  const caa =
    /net\s*fare/.test(header) ||
    /date of issue/.test(header) ||
    (/passenger name/.test(header) && /ticket#/.test(header));
  const finance =
    /paiement/.test(header) ||
    /date de paiement/.test(header) ||
    (/nom (du )?passager/.test(header) &&
      /pnr/.test(header) &&
      /montant/.test(header));

  if (finance && !/net\s*fare/.test(header)) return "finance";
  if (caa && !/paiement/.test(header)) return "caa";

  // Combined Air Congo + Ethiopian agency export only.
  if (isEthAirCongoReport(csvText)) return "eth_aircongo";

  if (finance) return "finance";
  if (caa) return "caa";
  return "unknown";
}
