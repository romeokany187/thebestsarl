import { NextRequest, NextResponse } from "next/server";
import { requireApiModuleAccess } from "@/lib/rbac";
import { canImportTicketWorkbook } from "@/lib/assignment";
import { getGoogleSheetsServiceAccountConfig } from "@/lib/google-sheets-auth";
import { appendTreatedRowsToBilletterie } from "@/lib/google-sheets-billetterie";
import { extractTreatedRowsForBilletterie } from "@/lib/airline-reports/extract-for-billetterie";

export const runtime = "nodejs";
export const maxDuration = 180;

/**
 * Traite un rapport compagnie et pousse les lignes extraites vers BILLETTERIE.
 * Ne crée pas de ventes dans l'app : complément (payant, émetteur…) dans Sheets,
 * puis sync live BILLETTERIE → ventes comme aujourd'hui.
 */
export async function POST(request: NextRequest) {
  const access = await requireApiModuleAccess("sales", [
    "ADMIN",
    "DIRECTEUR_GENERAL",
    "MANAGER",
    "EMPLOYEE",
    "ACCOUNTANT",
  ]);
  if (access.error) return access.error;

  if (
    !canImportTicketWorkbook(
      access.role,
      access.session.user.canImportTicketWorkbook,
      access.session.user.jobTitle,
      access.customModuleAccess,
    )
  ) {
    return NextResponse.json({ error: "Accès refusé." }, { status: 403 });
  }

  const sheets = getGoogleSheetsServiceAccountConfig();
  if (!sheets.configured) {
    return NextResponse.json(
      { error: "Google Sheets non configuré sur le serveur." },
      { status: 503 },
    );
  }

  try {
    const form = await request.formData();
    const file = form.get("file");
    if (!(file instanceof File)) {
      return NextResponse.json({ error: "Fichier requis." }, { status: 400 });
    }
    const dryRun =
      form.get("dryRun") === "1"
      || form.get("dryRun") === "true"
      || form.get("dryRun") === "on";

    const extracted = await extractTreatedRowsForBilletterie(file);
    if (extracted.skippedFinance) {
      return NextResponse.json(
        { error: extracted.warnings[0] ?? "Fichier financier refusé." },
        { status: 400 },
      );
    }
    if (!extracted.rows.length) {
      return NextResponse.json(
        {
          error: "Aucune ligne active à pousser vers BILLETTERIE.",
          warnings: extracted.warnings,
        },
        { status: 400 },
      );
    }

    const push = await appendTreatedRowsToBilletterie({
      rows: extracted.rows,
      dryRun,
    });

    return NextResponse.json({
      data: {
        ok: true,
        filename: extracted.filename,
        source: extracted.source,
        kindLabel: extracted.kindLabel,
        warnings: extracted.warnings.slice(0, 20),
        ...push,
        nextStep:
          "Complétez NOM DE L'AGENT / PAYANT (et PAIEMENT si besoin) dans BILLETTERIE. Le sync live enverra ensuite les lignes vers Ventes.",
      },
    });
  } catch (error) {
    console.error("POST /api/sales/airline-reports/push-billetterie failed", error);
    return NextResponse.json(
      {
        error: error instanceof Error ? error.message : "Envoi vers BILLETTERIE impossible.",
      },
      { status: 400 },
    );
  }
}
