/** Comparaison / normalisation des numéros de billet (extrait TravelCollect). */

export function normalizeTicketNoKey(raw: string | null | undefined): string {
  return String(raw || "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, "")
    .replace(/[^0-9A-Z/]/g, "");
}

/** Expand ticket forms for lookup (spaces / coupon suffix). */
export function expandTicketVariants(raw: string | null | undefined): string[] {
  const norm = normalizeTicketNoKey(raw);
  if (!norm) return [];
  const out = new Set<string>([norm]);
  const trimmed = String(raw || "").trim();
  if (trimmed) out.add(trimmed);
  const m = norm.match(/^(\d{3})(\d+)(\/\d+)?$/);
  if (m) {
    out.add(`${m[1]} ${m[2]}${m[3] || ""}`);
  }
  const noCoupon = norm.replace(/\/\d+$/, "");
  if (noCoupon && noCoupon !== norm) {
    out.add(noCoupon);
    const m2 = noCoupon.match(/^(\d{3})(\d+)$/);
    if (m2) out.add(`${m2[1]} ${m2[2]}`);
  }
  return [...out];
}

export function ticketsNormEqual(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  const na = normalizeTicketNoKey(a);
  const nb = normalizeTicketNoKey(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  return na.replace(/\/\d+$/, "") === nb.replace(/\/\d+$/, "");
}
