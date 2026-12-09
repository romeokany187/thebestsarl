import { NextRequest, NextResponse } from "next/server";
import { requireApiModuleAccess } from "@/lib/rbac";
import { canImportTicketWorkbook } from "@/lib/assignment";
import {
  convertReportFile,
  detectReportSource,
  ethAirCongoPreviewStats,
  isAcceptedReportFilename,
  MAX_REPORT_UPLOAD_BYTES,
  splitEthAirCongoReport,
  treatReportCsv,
  treatedDownloadFilename,
  treatedRowsToSheet,
} from "@/lib/airline-reports";

export const runtime = "nodejs";
export const maxDuration = 120;

/**
 * Traite un export ventes billets compagnie (CAA / ETH / Air Congo).
 * - preview=1 → JSON (aperçu)
 * - sinon → CSV traité (téléchargement)
 * N'écrit rien en base.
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

  try {
    const form = await request.formData();
    const file = form.get("file");
    if (!(file instanceof File)) {
      return NextResponse.json({ error: "Fichier requis." }, { status: 400 });
    }
    if (!isAcceptedReportFilename(file.name)) {
      return NextResponse.json(
        { error: "Format non accepté. Utilisez CSV, TSV, XLSX, XLS ou ODS." },
        { status: 400 },
      );
    }
    if (file.size > MAX_REPORT_UPLOAD_BYTES) {
      return NextResponse.json(
        { error: `Fichier trop volumineux (max ${Math.round(MAX_REPORT_UPLOAD_BYTES / (1024 * 1024))} Mo).` },
        { status: 400 },
      );
    }

    const converted = await convertReportFile(file);
    const source = detectReportSource(converted.csvText);

    if (source === "finance") {
      return NextResponse.json(
        {
          error:
            "Ce fichier ressemble à un registre financier (PAIEMENT), pas à un export ventes billets compagnie.",
        },
        { status: 400 },
      );
    }

    const previewOnly =
      form.get("preview") === "1"
      || form.get("preview") === "true"
      || form.get("preview") === "on";

    if (source === "eth_aircongo") {
      const split = splitEthAirCongoReport(converted.csvText);
      const stats = ethAirCongoPreviewStats(split);
      if (previewOnly) {
        return NextResponse.json({
          data: {
            preview: true,
            source,
            kind: converted.kind,
            kindLabel: converted.kindLabel,
            filename: converted.sourceFilename,
            ethAirCongo: stats,
            message:
              "Rapport Air Congo / Ethiopian détecté. Aperçu du découpage ; le CSV traité plat (style CAA) sera étendu ensuite. Pour l’instant utilisez un export CAA pour le téléchargement traité.",
          },
        });
      }
      return NextResponse.json(
        {
          error:
            "Téléchargement traité disponible pour les exports CAA pour le moment. Air Congo / Ethiopian : aperçu (preview=1) uniquement dans cette première version.",
        },
        { status: 400 },
      );
    }

    if (source !== "caa" && source !== "unknown") {
      return NextResponse.json(
        { error: `Source de rapport non prise en charge: ${source}.` },
        { status: 400 },
      );
    }

    const treated = treatReportCsv(converted.csvText);
    if (treated.parse.missingRequiredColumns) {
      return NextResponse.json(
        {
          error:
            "Colonnes obligatoires manquantes (Passenger Name, PNR, Net Fare). Vérifiez qu’il s’agit d’un export ventes billets CAA.",
        },
        { status: 400 },
      );
    }
    if (!treated.rows.length && !treated.parse.passengers.length) {
      return NextResponse.json(
        { error: "Aucune ligne exploitable dans ce fichier." },
        { status: 400 },
      );
    }

    if (previewOnly) {
      const sheet = treatedRowsToSheet(treated.rows);
      return NextResponse.json({
        data: {
          preview: true,
          source: source === "unknown" ? "caa" : source,
          kind: converted.kind,
          kindLabel: converted.kindLabel,
          filename: converted.sourceFilename,
          rawRowCount: treated.parse.rawRowCount,
          passengerCount: treated.parse.passengers.length,
          activeCount: treated.rows.length,
          voidedRemoved: treated.voidedRemoved,
          totalAmountDue: treated.totalAmountDue,
          warnings: treated.parse.warnings ?? [],
          sheet,
        },
      });
    }

    const downloadName = treatedDownloadFilename(converted.sourceFilename);
    return new NextResponse(treated.csv, {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${downloadName}"`,
        "X-TheBest-Active-Count": String(treated.rows.length),
        "X-TheBest-Total-Amount-Due": String(treated.totalAmountDue),
      },
    });
  } catch (error) {
    console.error("POST /api/sales/airline-reports/treat failed", error);
    return NextResponse.json(
      {
        error: error instanceof Error ? error.message : "Traitement du rapport impossible.",
      },
      { status: 400 },
    );
  }
}
