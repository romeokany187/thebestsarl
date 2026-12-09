/**
 * Decode uploaded CSV bytes. ETH/Air Congo exports are often Windows-1252.
 */

export function decodeCsvBytes(bytes: Uint8Array): string {
  const utf8 = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  const head = utf8.slice(0, 800);
  const looksBroken =
    head.includes("\uFFFD") ||
    /Temps cr.|Nom de.|Num.ro de coupon|D.tail fiscal/i.test(head);

  if (!looksBroken && /PNR|Passenger Name|DATE DE PAIEMENT/i.test(head)) {
    return utf8.replace(/^\uFEFF/, "");
  }

  try {
    const cp1252 = new TextDecoder("windows-1252").decode(bytes);
    const cpHead = cp1252.slice(0, 800);
    if (
      /Statut du billet|TransactionID|Passenger Name|DATE DE PAIEMENT/i.test(
        cpHead
      )
    ) {
      return cp1252.replace(/^\uFEFF/, "");
    }
  } catch {
    /* keep utf-8 */
  }

  return utf8.replace(/^\uFEFF/, "");
}
