/** Codes compagnies supportés pour les rapports d'agence (TravelCollect). */
export const CARRIERS = ["CAA", "AIR_CONGO", "ETHIOPIAN"] as const;
export type CarrierCode = (typeof CARRIERS)[number];
