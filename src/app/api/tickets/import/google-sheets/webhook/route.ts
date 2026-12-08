import { NextRequest, NextResponse } from "next/server";
import { getGoogleSheetsServiceAccountConfig } from "@/lib/google-sheets-auth";
import { syncBilletterieFromGoogleSheets } from "@/lib/google-sheets-billetterie";
import { prisma } from "@/lib/prisma";

export const runtime = "nodejs";
export const maxDuration = 800;

function extractSecret(request: NextRequest) {
  return (
    request.headers.get("x-thebest-sheets-secret")
    ?? request.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim()
    ?? ""
  ).trim();
}

export async function POST(request: NextRequest) {
  const config = getGoogleSheetsServiceAccountConfig();
  if (!config.webhookSecret) {
    return NextResponse.json({ error: "GOOGLE_SHEETS_WEBHOOK_SECRET non configuré." }, { status: 503 });
  }

  const provided = extractSecret(request);
  if (!provided || provided !== config.webhookSecret) {
    return NextResponse.json({ error: "Secret webhook invalide." }, { status: 401 });
  }

  if (!config.configured) {
    return NextResponse.json({ error: "Google Sheets non configuré sur le serveur." }, { status: 503 });
  }

  try {
    const body = await request.json().catch(() => ({}));
    const dryRun = body?.dryRun === true;

    // Acteur technique pour l'historique d'import
    const adminEmail = (process.env.ADMIN_EMAIL ?? "").trim().toLowerCase();
    const actor = adminEmail
      ? await prisma.user.findFirst({ where: { email: adminEmail }, select: { id: true, name: true, email: true } })
      : null;

    const sync = await syncBilletterieFromGoogleSheets({
      dryRun,
      actorId: actor?.id,
      actorName: actor?.name ?? actor?.email ?? "Google Sheets webhook",
    });

    return NextResponse.json({
      data: {
        ok: true,
        skippedBecauseBusy: Boolean(sync.skippedBecauseBusy),
        spreadsheetId: sync.spreadsheetId,
        sheetName: sync.sheetName,
        rowCount: sync.rowCount,
        summary: sync.result.summary,
        range: sync.result.range,
        needsConfirm: sync.result.summary.needsConfirm,
        errors: (sync.result.errors ?? []).slice(0, 25),
        recouvrementApp: sync.recouvrementApp ?? null,
      },
    });
  } catch (error) {
    console.error("POST /api/tickets/import/google-sheets/webhook failed", error);
    return NextResponse.json({
      error: error instanceof Error ? error.message : "Webhook Google Sheets en échec.",
    }, { status: 400 });
  }
}
