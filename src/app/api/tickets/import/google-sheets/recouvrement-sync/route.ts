import { NextRequest, NextResponse } from "next/server";
import { requireApiModuleAccess } from "@/lib/rbac";
import { canImportTicketWorkbook } from "@/lib/assignment";
import { getGoogleSheetsServiceAccountConfig } from "@/lib/google-sheets-auth";
import { syncRecouvrementAppSheet } from "@/lib/google-sheets-recouvrement";

export const runtime = "nodejs";
export const maxDuration = 300;

export async function POST(request: NextRequest) {
  const access = await requireApiModuleAccess("sales", ["ADMIN", "DIRECTEUR_GENERAL"]);
  if (access.error) return access.error;

  if (!canImportTicketWorkbook(access.role, access.session.user.canImportTicketWorkbook, access.session.user.jobTitle, access.customModuleAccess)) {
    return NextResponse.json({ error: "Accès refusé." }, { status: 403 });
  }

  const config = getGoogleSheetsServiceAccountConfig();
  if (!config.configured) {
    return NextResponse.json({ error: "Google Sheets non configuré sur le serveur." }, { status: 503 });
  }

  try {
    const body = await request.json().catch(() => ({}));
    const dryRun = body?.dryRun === true;
    const sync = await syncRecouvrementAppSheet({ dryRun });
    return NextResponse.json({ data: sync });
  } catch (error) {
    console.error("POST /api/tickets/import/google-sheets/recouvrement-sync failed", error);
    return NextResponse.json({
      error: error instanceof Error ? error.message : "Sync RECOUVREMENT_APP impossible.",
    }, { status: 400 });
  }
}
