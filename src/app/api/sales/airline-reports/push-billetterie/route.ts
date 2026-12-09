import { NextRequest, NextResponse } from "next/server";
import { requireApiModuleAccess } from "@/lib/rbac";
import { canImportTicketWorkbook } from "@/lib/assignment";
import { getGoogleSheetsServiceAccountConfig } from "@/lib/google-sheets-auth";
import { appendTreatedRowsToBilletterie } from "@/lib/google-sheets-billetterie";
import {
  extractCombinedTreatedRowsForBilletterie,
  extractTreatedRowsForBilletterie,
  type ExtractedBilletterieBatch,
} from "@/lib/airline-reports/extract-for-billetterie";
import { treatedRowsToSheet } from "@/lib/airline-reports/treat-report-csv";

export const runtime = "nodejs";
export const maxDuration = 180;

/**
 * Traite CAA + Air Congo/Ethiopian et synchronise vers BILLETTERIE.
 * - preview=1 → aperçu JSON (dry-run, pas d'écriture Sheets)
 * - sinon → append BILLETTERIE (sans créer de ventes)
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
    const caaFile = form.get("caaFile");
    const ethFile = form.get("ethFile");
    const singleFile = form.get("file");
    const previewOnly =
      form.get("preview") === "1"
      || form.get("preview") === "true"
      || form.get("preview") === "on";
    const dryRun =
      previewOnly
      || form.get("dryRun") === "1"
      || form.get("dryRun") === "true"
      || form.get("dryRun") === "on";

    let extracted: ExtractedBilletterieBatch;

    if (caaFile instanceof File && ethFile instanceof File) {
      extracted = await extractCombinedTreatedRowsForBilletterie({
        caaFile,
        ethFile,
      });
    } else if (singleFile instanceof File) {
      extracted = await extractTreatedRowsForBilletterie(singleFile);
    } else {
      return NextResponse.json(
        {
          error:
            "Deux fichiers requis : rapport CAA et export combiné Air Congo + Ethiopian.",
        },
        { status: 400 },
      );
    }

    if (extracted.skippedFinance) {
      return NextResponse.json(
        { error: extracted.warnings[0] ?? "Fichier financier refusé." },
        { status: 400 },
      );
    }
    if (!extracted.rows.length) {
      return NextResponse.json(
        {
          error: "Aucune ligne active à synchroniser vers BILLETTERIE.",
          warnings: extracted.warnings,
        },
        { status: 400 },
      );
    }

    if (previewOnly) {
      const sheet = treatedRowsToSheet(
        extracted.rows.map(({ compagnie: _c, ...row }) => row),
      );
      // Enrich aperçu with compagnie column for clarity
      const columns = ["Compagnie", ...sheet.columns];
      const rows = extracted.rows.slice(0, sheet.rows.length).map((row, index) => [
        row.compagnie,
        ...(sheet.rows[index] ?? []),
      ]);
      return NextResponse.json({
        data: {
          preview: true,
          ok: true,
          filename: extracted.filename,
          source: extracted.source,
          kindLabel: extracted.kindLabel,
          warnings: extracted.warnings.slice(0, 20),
          counts: extracted.counts,
          extracted: extracted.rows.length,
          sheet: {
            columns,
            rows,
            truncated: sheet.truncated || extracted.rows.length > sheet.rows.length,
          },
          nextStep:
            "Cliquez Traiter pour synchroniser automatiquement vers BILLETTERIE.",
        },
      });
    }

    const push = await appendTreatedRowsToBilletterie({
      rows: extracted.rows,
      dryRun,
    });

    return NextResponse.json({
      data: {
        ok: true,
        preview: false,
        filename: extracted.filename,
        source: extracted.source,
        kindLabel: extracted.kindLabel,
        warnings: extracted.warnings.slice(0, 20),
        counts: extracted.counts,
        ...push,
        nextStep:
          "Complétez NOM DE L'AGENT / PAYANT (et PAIEMENT si besoin) dans BILLETTERIE. Le sync live enverra ensuite les lignes vers Ventes.",
      },
    });
  } catch (error) {
    console.error("POST /api/sales/airline-reports/push-billetterie failed", error);
    return NextResponse.json(
      {
        error: error instanceof Error ? error.message : "Synchronisation BILLETTERIE impossible.",
      },
      { status: 400 },
    );
  }
}
