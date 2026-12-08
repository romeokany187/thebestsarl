import { NextRequest, NextResponse } from "next/server";
import { requireApiModuleAccess } from "@/lib/rbac";
import { canImportTicketWorkbook } from "@/lib/assignment";
import { getGoogleSheetsServiceAccountConfig } from "@/lib/google-sheets-auth";
import {
  buildGoogleSheetsAppsScript,
  syncBilletterieFromGoogleSheets,
} from "@/lib/google-sheets-billetterie";

export const runtime = "nodejs";
export const maxDuration = 800;

export async function GET() {
  const access = await requireApiModuleAccess("sales", ["ADMIN", "DIRECTEUR_GENERAL"]);
  if (access.error) return access.error;

  if (!canImportTicketWorkbook(access.role, access.session.user.canImportTicketWorkbook, access.session.user.jobTitle, access.customModuleAccess)) {
    return NextResponse.json({ error: "Accès refusé." }, { status: 403 });
  }

  const config = getGoogleSheetsServiceAccountConfig();
  const baseUrl = (process.env.NEXTAUTH_URL ?? "").replace(/\/$/, "");
  const webhookUrl = `${baseUrl}/api/tickets/import/google-sheets/webhook`;

  return NextResponse.json({
    data: {
      configured: config.configured,
      spreadsheetId: config.spreadsheetId || null,
      sheetName: config.sheetName,
      clientEmail: config.clientEmail || null,
      webhookConfigured: Boolean(config.webhookSecret),
      webhookUrl,
      appsScript: buildGoogleSheetsAppsScript({
        webhookUrl,
        secret: config.webhookSecret || "DEFINIR_GOOGLE_SHEETS_WEBHOOK_SECRET",
        sheetName: config.sheetName,
      }),
      setup: [
        "Créer un compte de service Google Cloud (API Google Sheets activée).",
        "Partager la feuille Google avec l'email du compte de service (lecteur).",
        "Renseigner GOOGLE_SHEETS_CLIENT_EMAIL, GOOGLE_SHEETS_PRIVATE_KEY, GOOGLE_SHEETS_SPREADSHEET_ID, GOOGLE_SHEETS_WEBHOOK_SECRET (prod).",
        "Extensions > Apps Script : coller le script, enregistrer, exécuter installLiveSyncTrigger (autoriser).",
        "Les edits sur l'onglet BILLETTERIE synchronisent automatiquement (debounce ~60s).",
      ],
    },
  });
}

export async function POST(request: NextRequest) {
  const access = await requireApiModuleAccess("sales", ["ADMIN", "DIRECTEUR_GENERAL"]);
  if (access.error) return access.error;

  if (!canImportTicketWorkbook(access.role, access.session.user.canImportTicketWorkbook, access.session.user.jobTitle, access.customModuleAccess)) {
    return NextResponse.json({ error: "Accès refusé." }, { status: 403 });
  }

  try {
    const body = await request.json().catch(() => ({}));
    const dryRun = body?.dryRun === true;

    const sync = await syncBilletterieFromGoogleSheets({
      dryRun,
      actorId: access.session.user.id,
      actorName: access.session.user.name ?? access.session.user.email ?? "Admin",
    });

    return NextResponse.json({
      data: {
        ...sync,
        summary: sync.result.summary,
        range: sync.result.range,
        needsConfirm: sync.result.needsConfirmRows?.length ?? sync.result.summary.needsConfirm,
        recouvrementApp: sync.recouvrementApp ?? null,
      },
    });
  } catch (error) {
    console.error("POST /api/tickets/import/google-sheets/sync failed", error);
    return NextResponse.json({
      error: error instanceof Error ? error.message : "Sync Google Sheets impossible.",
    }, { status: 400 });
  }
}
