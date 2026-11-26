import { NextRequest, NextResponse } from "next/server";
import { requireApiModuleAccess } from "@/lib/rbac";
import { canImportTicketWorkbook } from "@/lib/assignment";
import { rollbackBilletterieImport } from "@/lib/ticket-billetterie-rollback";
import { writeActivityLog } from "@/lib/activity-log";

export const runtime = "nodejs";

export async function POST(request: NextRequest) {
  const access = await requireApiModuleAccess("sales", ["ADMIN", "DIRECTEUR_GENERAL"]);
  if (access.error) {
    return access.error;
  }

  if (!canImportTicketWorkbook(access.role, access.session.user.canImportTicketWorkbook, access.session.user.jobTitle, access.customModuleAccess)) {
    return NextResponse.json({ error: "Accès refusé." }, { status: 403 });
  }

  try {
    const body = await request.json().catch(() => ({}));
    const day = typeof body?.day === "string" && body.day.trim() ? body.day.trim() : new Date().toISOString().slice(0, 10);
    const dryRun = body?.dryRun !== false;

    const result = await rollbackBilletterieImport({ day, dryRun });

    if (!dryRun) {
      await writeActivityLog({
        actorId: access.session.user.id,
        action: "TICKET_IMPORT_BILLETTERIE_ROLLBACK",
        entityType: "TICKET_IMPORT",
        entityId: "GLOBAL",
        summary: result.message,
        payload: {
          day: result.day,
          paymentsRemoved: result.paymentsRemoved,
          ticketsRemoved: result.ticketsRemoved,
          depositMovementsRemoved: result.depositMovementsRemoved,
          ticketNumbers: result.ticketNumbers,
        },
      });
    }

    return NextResponse.json({ data: result });
  } catch (error) {
    console.error("POST /api/tickets/import/rollback-billetterie failed", error);
    return NextResponse.json({
      error: error instanceof Error ? error.message : "Rollback BILLETTERIE impossible.",
    }, { status: 400 });
  }
}
