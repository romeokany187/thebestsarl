import { AppShell } from "@/components/app-shell";
import { TicketForm } from "@/components/ticket-form";
import { TicketImportForm } from "@/components/ticket-import-form";
import { TicketRowActions } from "@/components/ticket-row-actions";
import { prisma } from "@/lib/prisma";
import { requirePageModuleAccess } from "@/lib/rbac";
import { ensureAirlineCatalog } from "@/lib/airline-catalog";
import { buildAirlineDepositAccountSummaries } from "@/lib/airline-deposit";
import { canImportTicketWorkbook, canManageTicketRecord, canSellTickets } from "@/lib/assignment";
import { listTicketWorkbookImportHistory } from "@/lib/ticket-excel-import";
import { getTicketCommissionAmount, getTicketTotalAmount } from "@/lib/ticket-pricing";
import { SalesHubTabs, type SalesHubView } from "@/components/sales-hub-tabs";
import { TicketsStatsPanel } from "@/components/tickets-stats-panel";
import { MbujimayiReconcileWorkspace } from "@/components/mbujimayi-reconcile-workspace";
import { AirlineReportsTreatWorkspace } from "@/components/airline-reports-treat-workspace";

export const dynamic = "force-dynamic";

type SearchParams = {
  startDate?: string;
  endDate?: string;
  q?: string;
  view?: string;
  edit?: string;
};

function rangeFromSearch(params: SearchParams) {
  const now = new Date();
  const defaultDay = now.toISOString().slice(0, 10);
  const startRaw = params.startDate ?? defaultDay;
  const endRaw = params.endDate ?? startRaw;

  const start = new Date(`${startRaw}T00:00:00.000Z`);
  const endInclusive = new Date(`${endRaw}T00:00:00.000Z`);
  const endExclusive = new Date(endInclusive);
  endExclusive.setUTCDate(endExclusive.getUTCDate() + 1);

  return {
    start,
    endExclusive,
    startRaw,
    endRaw,
  };
}

function salesAgencyLabelFromTeam(teamName: string | null | undefined) {
  if (!teamName) return "Autres";
  const normalized = teamName
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");

  if (normalized.includes("kin")) return "Kinshasa";
  if (normalized.includes("lushi") || normalized.includes("lubumbashi") || normalized.includes("lubum")) return "Lubumbashi";
  if (normalized.includes("mbuji")) return "Mbuji-Mayi";
  return "Autres";
}

function normalizeAirlineSelectionLabel(value: string) {
  return value
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]/g, "");
}

function canonicalAirlineSelectionKey(airline: { code: string; name: string }) {
  const code = airline.code.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  const baseCode = code.replace(/\d+$/g, "");
  const name = normalizeAirlineSelectionLabel(airline.name);

  if (name.includes("airfast") || code === "AI1" || baseCode === "FST") return "FST";
  if (name.includes("aircong") || name.includes("aircingo") || baseCode === "AIR" || (baseCode === "AI" && !name.includes("airfast"))) return "ACG";
  if (name.includes("ethi") || ["ET", "ETH", "ETI"].includes(baseCode)) return "ET";
  if (name.includes("kenya") || ["KQ", "KE", "KEN"].includes(baseCode)) return "KQ";
  if (name === "caa" || ["CAA", "CA"].includes(baseCode)) return "CAA";
  if (name.includes("montgabaon") || name.includes("montgabon") || ["MGB", "MG"].includes(baseCode)) return "MGB";
  if (name.includes("dakota") || ["DKT", "DAK", "DK"].includes(baseCode)) return "DKT";
  if (name.includes("asky") || baseCode === "KP") return "KP";
  if (name.includes("airfrance") || baseCode === "AF") return "AF";
  if (name.includes("brussels") || baseCode === "SN") return "SN";
  if (name.includes("rwand")) return "WB";
  if (name.includes("uganda")) return "UR";
  if (name.includes("tanzania")) return "TC";

  return `${baseCode || code}:${name}`;
}

function airlineSelectionScore(airline: { code: string; name: string; commissionRules: Array<unknown> }) {
  const code = airline.code.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  let score = 0;
  if (/^[A-Z]{2,3}$/.test(code)) score += 100;
  if (airline.commissionRules.length > 0) score += 20;
  score -= airline.name.length / 1000;
  return score;
}

export default async function SalesPage({
  searchParams,
}: {
  searchParams?: Promise<SearchParams>;
}) {
  const resolvedSearchParams = (await searchParams) ?? {};
  const dateRange = rangeFromSearch(resolvedSearchParams);
  const searchQuery = resolvedSearchParams.q?.trim() ?? "";
  const { session, role, customModuleAccess } = await requirePageModuleAccess("sales", ["ADMIN", "DIRECTEUR_GENERAL", "MANAGER", "EMPLOYEE", "ACCOUNTANT"]);
  const currentJobTitle = session.user.jobTitle ?? "AGENT_TERRAIN";
  const canCreateTicketEarly = canSellTickets(currentJobTitle, customModuleAccess);
  const editTicketId = resolvedSearchParams.edit?.trim() ?? "";
  const requestedView = resolvedSearchParams.view?.trim().toLowerCase();
  const activeView: SalesHubView = editTicketId && canCreateTicketEarly
    ? "sell"
    : requestedView === "stats"
    ? "stats"
    : requestedView === "mbujimayi"
      ? "mbujimayi"
      : requestedView === "airline-reports"
        ? "airline-reports"
        : requestedView === "list"
          ? "list"
          : requestedView === "sell" && canCreateTicketEarly
            ? "sell"
            : canCreateTicketEarly
              ? "sell"
              : "list";

  if (activeView === "stats") {
    return (
      <AppShell role={role}>
        <section className="mb-2">
          <h1 className="text-2xl font-semibold">Billets & ventes</h1>
        </section>
        <SalesHubTabs
          active="stats"
          showSellTab={canCreateTicketEarly}
          searchParams={{
            startDate: resolvedSearchParams.startDate,
            endDate: resolvedSearchParams.endDate,
            q: resolvedSearchParams.q,
          }}
        />
        <TicketsStatsPanel searchParams={Promise.resolve(resolvedSearchParams)} />
      </AppShell>
    );
  }

  if (activeView === "airline-reports") {
    return (
      <AppShell role={role}>
        <section className="mb-2">
          <h1 className="text-2xl font-semibold">Billets & ventes</h1>
        </section>
        <SalesHubTabs
          active="airline-reports"
          showSellTab={canCreateTicketEarly}
          searchParams={{
            startDate: resolvedSearchParams.startDate,
            endDate: resolvedSearchParams.endDate,
            q: resolvedSearchParams.q,
          }}
        />
        <AirlineReportsTreatWorkspace />
      </AppShell>
    );
  }

  if (activeView === "mbujimayi") {
    return (
      <AppShell role={role}>
        <section className="mb-2">
          <h1 className="text-2xl font-semibold">Billets & ventes</h1>
        </section>
        <SalesHubTabs
          active="mbujimayi"
          showSellTab={canCreateTicketEarly}
          searchParams={{
            startDate: resolvedSearchParams.startDate,
            endDate: resolvedSearchParams.endDate,
            q: resolvedSearchParams.q,
          }}
        />
        <MbujimayiReconcileWorkspace />
      </AppShell>
    );
  }
  const roleTicketFilter = {};
  const canCreateTicket = canSellTickets(currentJobTitle, customModuleAccess);
  const canManageTickets = canManageTicketRecord(role, currentJobTitle, customModuleAccess);
  const canImportTickets = canImportTicketWorkbook(role, session.user.canImportTicketWorkbook, currentJobTitle, customModuleAccess);
  const canReplaceImportedPeriod = canImportTicketWorkbook(role, session.user.canImportTicketWorkbook, currentJobTitle, customModuleAccess);
  const canUseSalesAdminDateControls = canManageTicketRecord(role, currentJobTitle, customModuleAccess);

  await ensureAirlineCatalog(prisma);

  const [users, airlines, teams, tickets, importHistory, depositAccounts, ticketToEdit] = await Promise.all([
    prisma.user.findMany({
      where: { role: { in: ["EMPLOYEE", "MANAGER", "ADMIN", "ACCOUNTANT"] } },
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    }),
    prisma.airline.findMany({
      include: { commissionRules: { where: { isActive: true } } },
      orderBy: { name: "asc" },
    }),
    prisma.team.findMany({
      select: { id: true, name: true, kind: true },
      orderBy: { name: "asc" },
    }),
    prisma.ticketSale.findMany({
      where: {
        soldAt: {
          gte: dateRange.start,
          lt: dateRange.endExclusive,
        },
        ...(searchQuery
          ? {
              OR: [
                { ticketNumber: { contains: searchQuery } },
                { route: { contains: searchQuery } },
                { payerName: { contains: searchQuery } },
                { customerName: { contains: searchQuery } },
                { sellerName: { contains: searchQuery } },
                { airline: { code: { contains: searchQuery } } },
                { airline: { name: { contains: searchQuery } } },
                { seller: { name: { contains: searchQuery } } },
              ],
            }
          : {}),
      },
          include: { airline: true, seller: { select: { name: true, team: { select: { name: true } } } }, payments: true, },

      orderBy: { soldAt: "desc" },
      take: 200,
    }),
    canImportTickets ? listTicketWorkbookImportHistory() : Promise.resolve([]),
    buildAirlineDepositAccountSummaries(
      prisma as unknown as { airlineDepositMovement: { findMany: (args: unknown) => Promise<unknown[]> } },
    ),
    editTicketId && canCreateTicket
      ? prisma.ticketSale.findUnique({
          where: { id: editTicketId },
          select: {
            id: true,
            ticketNumber: true,
            airlineId: true,
            sellerId: true,
            customerName: true,
            route: true,
            travelClass: true,
            travelDate: true,
            amount: true,
            baseFareAmount: true,
            currency: true,
            saleNature: true,
            agencyMarkupPercent: true,
            agencyMarkupAmount: true,
            paymentStatus: true,
            payerName: true,
            notes: true,
          },
        })
      : Promise.resolve(null),
  ]);

  const commissionOf = (ticket: { id: string; airline: { code: string }; amount: number; commissionAmount: number | null; commissionRateUsed: number; agencyMarkupAmount?: number | null; commissionCalculationStatus?: string | null; baseFareAmount?: number | null; commissionBaseAmount?: number | null; commissionModeApplied?: string | null }) => (
    getTicketCommissionAmount(ticket)
  );

  const agencyOrder = ["Kinshasa", "Lubumbashi", "Mbuji-Mayi", "Autres"];
  const agencySalesMap = new Map<string, { tickets: number; totalUsd: number; totalCdf: number; sellers: Map<string, { tickets: number; totalUsd: number; totalCdf: number }> }>();

  for (const ticket of tickets) {
    const agency = salesAgencyLabelFromTeam(ticket.seller?.team?.name);
    const seller = ticket.sellerName ?? ticket.seller?.name ?? "Émetteur inconnu";
    const commissionAmount = commissionOf(ticket);
    const totalTicketAmount = getTicketTotalAmount(ticket, commissionAmount);

    const currentAgency = agencySalesMap.get(agency) ?? {
      tickets: 0,
      totalUsd: 0,
      totalCdf: 0,
      sellers: new Map<string, { tickets: number; totalUsd: number; totalCdf: number }>(),
    };

    currentAgency.tickets += 1;
    if (ticket.currency === "CDF") {
      currentAgency.totalCdf += totalTicketAmount;
    } else {
      currentAgency.totalUsd += totalTicketAmount;
    }

    const currentSeller = currentAgency.sellers.get(seller) ?? { tickets: 0, totalUsd: 0, totalCdf: 0 };
    currentSeller.tickets += 1;
    if (ticket.currency === "CDF") {
      currentSeller.totalCdf += totalTicketAmount;
    } else {
      currentSeller.totalUsd += totalTicketAmount;
    }
    currentAgency.sellers.set(seller, currentSeller);
    agencySalesMap.set(agency, currentAgency);
  }

  const agencySalesRows = Array.from(agencySalesMap.entries())
    .map(([agency, stats]) => ({
      agency,
      tickets: stats.tickets,
      totalUsd: stats.totalUsd,
      totalCdf: stats.totalCdf,
      sellers: Array.from(stats.sellers.entries())
        .map(([seller, sellerStats]) => ({
          seller,
          ...sellerStats,
        }))
        .sort((a, b) => b.tickets - a.tickets || b.totalUsd - a.totalUsd || b.totalCdf - a.totalCdf),
    }))
    .sort((a, b) => {
      const aIndex = agencyOrder.indexOf(a.agency);
      const bIndex = agencyOrder.indexOf(b.agency);
      if (aIndex !== -1 && bIndex !== -1) return aIndex - bIndex;
      if (aIndex !== -1) return -1;
      if (bIndex !== -1) return 1;
      return a.agency.localeCompare(b.agency, "fr", { sensitivity: "base" });
    });

  const sellerSalesRows = agencySalesRows.flatMap((agency) =>
    agency.sellers.map((seller) => ({
      agency: agency.agency,
      seller: seller.seller,
      tickets: seller.tickets,
      totalUsd: seller.totalUsd,
      totalCdf: seller.totalCdf,
    })),
  );

  const selectableAirlines = Array.from(
    airlines.reduce((map, airline) => {
      const key = canonicalAirlineSelectionKey(airline);
      const current = map.get(key);
      if (!current || airlineSelectionScore(airline) > airlineSelectionScore(current)) {
        map.set(key, airline);
      }
      return map;
    }, new Map<string, (typeof airlines)[number]>()),
  )
    .map(([, airline]) => airline)
    .sort((a, b) => a.name.localeCompare(b.name, "fr", { sensitivity: "base" }));

  const airlinesForForm = ticketToEdit && !selectableAirlines.some((airline) => airline.id === ticketToEdit.airlineId)
    ? [
        ...selectableAirlines,
        ...airlines.filter((airline) => airline.id === ticketToEdit.airlineId),
      ]
    : selectableAirlines;

  const showSellSection = activeView === "sell";
  const showListSection = activeView === "list";

  return (
    <AppShell role={role}>
      <section className="mb-2">
        <h1 className="text-2xl font-semibold">Billets & ventes</h1>
      </section>

      <SalesHubTabs
        active={activeView}
        showSellTab={canCreateTicket}
        searchParams={{
          startDate: resolvedSearchParams.startDate,
          endDate: resolvedSearchParams.endDate,
          q: resolvedSearchParams.q,
        }}
      />

      {showListSection ? (
      <section className="mb-6 rounded-xl border border-black/10 bg-white p-4 dark:border-white/10 dark:bg-zinc-900">
        <form method="GET" className="grid gap-3 sm:grid-cols-[1fr,1fr,2fr,auto] sm:items-end">
          <input type="hidden" name="view" value="list" />
          <div>
            <label className="mb-1 block text-xs font-semibold uppercase tracking-wide text-black/60 dark:text-white/60">Du</label>
            <input
              type="date"
              name="startDate"
              defaultValue={dateRange.startRaw}
              className="w-full rounded-md border border-black/15 bg-white px-3 py-2 text-sm dark:border-white/15 dark:bg-zinc-900"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-semibold uppercase tracking-wide text-black/60 dark:text-white/60">Au</label>
            <input
              type="date"
              name="endDate"
              defaultValue={dateRange.endRaw}
              className="w-full rounded-md border border-black/15 bg-white px-3 py-2 text-sm dark:border-white/15 dark:bg-zinc-900"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-semibold uppercase tracking-wide text-black/60 dark:text-white/60">Recherche (nom, itinéraire, PNR, compagnie…)</label>
            <input
              type="text"
              name="q"
              defaultValue={searchQuery}
              placeholder="Ex: FIH-LBM, KENYA, DUPONT…"
              className="w-full rounded-md border border-black/15 bg-white px-3 py-2 text-sm dark:border-white/15 dark:bg-zinc-900"
            />
          </div>
          <button type="submit" className="rounded-md bg-black px-4 py-2 text-sm font-semibold text-white dark:bg-white dark:text-black">Rechercher</button>
        </form>
      </section>
      ) : null}

      {showListSection ? (
      <section className="mb-6 grid gap-4 xl:grid-cols-2">
        <div className="overflow-hidden rounded-xl border border-black/10 bg-white dark:border-white/10 dark:bg-zinc-900">
          <div className="border-b border-black/10 px-4 py-3 dark:border-white/10">
            <h2 className="text-sm font-semibold">Synthèse ventes par agence</h2>
          </div>
          <div className="overflow-x-auto">
            <table className="min-w-full text-sm">
              <thead className="bg-black/5 dark:bg-white/10">
                <tr>
                  <th className="px-4 py-3 text-left font-semibold">Agence</th>
                  <th className="px-4 py-3 text-left font-semibold">Billets</th>
                  <th className="px-4 py-3 text-left font-semibold">Montant USD</th>
                  <th className="px-4 py-3 text-left font-semibold">Montant CDF</th>
                </tr>
              </thead>
              <tbody>
                {agencySalesRows.map((row) => (
                  <tr key={row.agency} className="border-t border-black/5 dark:border-white/10">
                    <td className="px-4 py-3 font-medium">{row.agency}</td>
                    <td className="px-4 py-3">{row.tickets}</td>
                    <td className="px-4 py-3">{row.totalUsd.toFixed(2)} USD</td>
                    <td className="px-4 py-3">{row.totalCdf.toFixed(2)} CDF</td>
                  </tr>
                ))}
                {agencySalesRows.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="px-4 py-6" />
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
        </div>

        <div className="overflow-hidden rounded-xl border border-black/10 bg-white dark:border-white/10 dark:bg-zinc-900">
          <div className="border-b border-black/10 px-4 py-3 dark:border-white/10">
            <h2 className="text-sm font-semibold">Qui a vendu quoi</h2>
          </div>
          <div className="overflow-x-auto">
            <table className="min-w-full text-sm">
              <thead className="bg-black/5 dark:bg-white/10">
                <tr>
                  <th className="px-4 py-3 text-left font-semibold">Agence</th>
                  <th className="px-4 py-3 text-left font-semibold">Émetteur</th>
                  <th className="px-4 py-3 text-left font-semibold">Billets</th>
                  <th className="px-4 py-3 text-left font-semibold">Montant USD</th>
                  <th className="px-4 py-3 text-left font-semibold">Montant CDF</th>
                </tr>
              </thead>
              <tbody>
                {sellerSalesRows.map((row) => (
                  <tr key={`${row.agency}:${row.seller}`} className="border-t border-black/5 dark:border-white/10">
                    <td className="px-4 py-3">{row.agency}</td>
                    <td className="px-4 py-3 font-medium">{row.seller}</td>
                    <td className="px-4 py-3">{row.tickets}</td>
                    <td className="px-4 py-3">{row.totalUsd.toFixed(2)} USD</td>
                    <td className="px-4 py-3">{row.totalCdf.toFixed(2)} CDF</td>
                  </tr>
                ))}
                {sellerSalesRows.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="px-4 py-6" />
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
        </div>
      </section>
      ) : null}

      <div className={`grid gap-6 ${showSellSection && showListSection ? "lg:grid-cols-[400px,1fr]" : ""}`}>
        {showSellSection && canCreateTicket ? (
          <div className="grid gap-6">
            {editTicketId && !ticketToEdit ? (
              <p className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300">
                Ce billet est introuvable. Le formulaire reste disponible pour une nouvelle vente.
              </p>
            ) : null}
            <TicketForm
              key={ticketToEdit?.id ?? "new"}
              users={users}
              airlines={airlinesForForm.map((airline) => ({
                id: airline.id,
                name: airline.name,
                code: airline.code,
              }))}
              initialTicket={ticketToEdit ? {
                id: ticketToEdit.id,
                ticketNumber: ticketToEdit.ticketNumber,
                airlineId: ticketToEdit.airlineId,
                sellerId: ticketToEdit.sellerId,
                customerName: ticketToEdit.customerName,
                route: ticketToEdit.route,
                travelClass: ticketToEdit.travelClass,
                travelDate: ticketToEdit.travelDate.toISOString().slice(0, 10),
                amount: ticketToEdit.amount,
                baseFareAmount: ticketToEdit.baseFareAmount,
                currency: ticketToEdit.currency,
                saleNature: ticketToEdit.saleNature,
                agencyMarkupPercent: ticketToEdit.agencyMarkupPercent,
                agencyMarkupAmount: ticketToEdit.agencyMarkupAmount,
                paymentStatus: ticketToEdit.paymentStatus,
                payerName: ticketToEdit.payerName,
                notes: ticketToEdit.notes,
              } : null}
              teams={teams.map((team) => ({
                id: team.id,
                name: team.name,
                kind: team.kind,
              }))}
              depositAccounts={depositAccounts.map((account) => ({
                key: account.key,
                label: account.label,
                airlineCodes: account.airlineCodes,
                balance: account.balance,
              }))}
              allowAdminEncodingDate={canUseSalesAdminDateControls}
            />
            {canImportTickets ? (
              <TicketImportForm
                defaultSellerEmail={session.user.email ?? ""}
                canReplacePeriod={canReplaceImportedPeriod}
                initialHistory={importHistory}
              />
            ) : null}
          </div>
        ) : null}

        {showListSection ? (
        <div className="overflow-hidden rounded-xl border border-black/10 bg-white dark:border-white/10 dark:bg-zinc-900">
          <div className="tickets-scroll h-[70vh] w-full overflow-scroll overscroll-contain">
          <table className="min-w-300 text-sm">
            <thead className="bg-black/5 dark:bg-white/10">
              <tr>
                <th className="px-3 py-2 text-left">Émetteur</th>
                <th className="px-3 py-2 text-left">Compagnie</th>
                <th className="px-3 py-2 text-left">Code billet (PNR)</th>
                <th className="px-3 py-2 text-left">Itinéraire</th>
                <th className="px-3 py-2 text-left">Prix billet</th>
                <th className="px-3 py-2 text-left">BaseFare</th>
                <th className="px-3 py-2 text-left">Commission</th>
                <th className="px-3 py-2 text-left">Montant total</th>
                <th className="px-3 py-2 text-left">Payant</th>
                {canManageTickets ? <th className="px-3 py-2 text-left">Actions</th> : null}
              </tr>
            </thead>
            <tbody>
              {tickets.map((ticket) => {
                const commissionAmount = commissionOf(ticket);
                const totalTicketAmount = getTicketTotalAmount(ticket, commissionAmount);

                return (
                  <tr key={ticket.id} className="border-t border-black/5 dark:border-white/10">
                    <td className="px-3 py-2">{ticket.sellerName ?? ticket.seller?.name ?? "—"}</td>
                    <td className="px-3 py-2">{ticket.airline.code}</td>
                    <td className="px-3 py-2">{ticket.ticketNumber}</td>
                    <td className="px-3 py-2">{ticket.route}</td>
                    <td className="px-3 py-2">{ticket.amount.toFixed(2)} {ticket.currency}</td>
                    <td className="px-3 py-2">
                      {ticket.baseFareAmount != null && ticket.baseFareAmount > 0
                        ? `${ticket.baseFareAmount.toFixed(2)} ${ticket.currency}`
                        : "—"}
                    </td>
                    <td className="px-3 py-2 font-medium">{commissionAmount.toFixed(2)} {ticket.currency}</td>
                    <td className="px-3 py-2">{totalTicketAmount.toFixed(2)} {ticket.currency}</td>
                    <td className="px-3 py-2">{ticket.payerName ?? "-"}</td>
                    {canManageTickets ? (
                      <td className="px-3 py-2">
                        <TicketRowActions
                          ticket={{
                            id: ticket.id,
                            ticketNumber: ticket.ticketNumber,
                            airlineId: ticket.airlineId,
                            sellerId: ticket.sellerId,
                            customerName: ticket.customerName,
                            route: ticket.route,
                            travelClass: ticket.travelClass,
                            travelDate: new Date(ticket.travelDate).toISOString().slice(0, 10),
                            amount: ticket.amount,
                            baseFareAmount: ticket.baseFareAmount,
                            currency: ticket.currency,
                            saleNature: ticket.saleNature,
                            agencyMarkupPercent: ticket.agencyMarkupPercent,
                            agencyMarkupAmount: ticket.agencyMarkupAmount,
                            paymentStatus: ticket.paymentStatus,
                            payerName: ticket.payerName,
                            notes: ticket.notes,
                            suppressItineraryAction: true,
                          }}
                        />
                      </td>
                    ) : null}
                  </tr>
                );
              })}
            </tbody>
          </table>
          </div>
        </div>
        ) : null}
      </div>
    </AppShell>
  );
}
