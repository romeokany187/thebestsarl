"use client";

import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { GoogleSheetsBilletteriePanel } from "@/components/google-sheets-billetterie-panel";

type HistoryEntry = {
  id: string;
  createdAt: string;
  actorName: string;
  actorEmail: string;
  fileName: string | null;
  mode: "PREVIEW" | "IMPORT";
  periodMode: "DAY" | "MONTH" | "YEAR" | "CUSTOM" | null;
  year: number | null;
  month: number | null;
  rangeStart: string | null;
  rangeEnd: string | null;
  sheetName: string | null;
  replaceExistingPeriod: boolean;
  dryRun: boolean;
  createdCount: number;
  failedCount: number;
  totalRows: number;
};

type ImportResult = {
  summary: {
    sheetsProcessed: number;
    totalRows: number;
    skippedEmpty: number;
    skippedOutsideRange: number;
    skippedExisting?: number;
    needsConfirm?: number;
    paymentsSynced?: number;
    created: number;
    updated: number;
    failed: number;
  };
  errors: string[];
  range: { start: string; end: string };
  sheetNames: string[];
  dryRun: boolean;
  replaceExistingPeriod: boolean;
  previewRows: Array<{
    sheet: string;
    line: number;
    sourceTicketNumber: string | null;
    finalTicketNumber: string | null;
    customerName: string | null;
    sellerName: string | null;
    airlineName: string | null;
    route: string | null;
    amount: number | null;
    currency: string | null;
    soldAt: string | null;
    paymentAmount?: number | null;
    paymentDate?: string | null;
    confirmKey?: string | null;
    status: "READY" | "SKIPPED_EMPTY" | "SKIPPED_OUTSIDE_RANGE" | "EXISTS" | "UPDATED" | "NEEDS_CONFIRM" | "PAYMENT_SYNC" | "ERROR";
    message: string | null;
  }>;
  needsConfirmRows?: Array<{
    sheet: string;
    line: number;
    sourceTicketNumber: string | null;
    finalTicketNumber: string | null;
    customerName: string | null;
    amount: number | null;
    currency: string | null;
    paymentAmount?: number | null;
    paymentDate?: string | null;
    confirmKey?: string | null;
    status: "NEEDS_CONFIRM";
    message: string | null;
  }>;
  previewTruncated: boolean;
  historyEntry?: HistoryEntry;
};

type FormState = {
  file: File | null;
  periodMode: "DAY" | "MONTH" | "YEAR" | "CUSTOM";
  year: string;
  month: string;
  date: string;
  startDate: string;
  endDate: string;
  sheetName: string;
  defaultSellerEmail: string;
  dryRun: boolean;
  replaceExistingPeriod: boolean;
};

function currentPeriodDefaults() {
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  return {
    year: String(now.getUTCFullYear()),
    month: String(now.getUTCMonth() + 1),
    date: today,
    startDate: today,
    endDate: today,
  };
}

function periodModeLabel(mode: HistoryEntry["periodMode"]) {
  if (mode === "DAY") return "Jour";
  if (mode === "YEAR") return "Année";
  if (mode === "CUSTOM") return "Plage";
  return "Mois";
}

function getNeedsConfirmRows(result: ImportResult) {
  if (result.needsConfirmRows && result.needsConfirmRows.length > 0) {
    return result.needsConfirmRows.filter((row) => row.confirmKey);
  }
  return result.previewRows.filter((row) => row.status === "NEEDS_CONFIRM" && row.confirmKey);
}

function normalizeLooseText(value: string) {
  return value
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function detectPeriodHintFromFileName(fileName: string): { month?: number; year?: number } | null {
  const normalized = normalizeLooseText(fileName);

  const monthByName: Array<[RegExp, number]> = [
    [/janv|janvier/, 1],
    [/fev|fevr|fevrier/, 2],
    [/mars/, 3],
    [/avr|avril/, 4],
    [/mai/, 5],
    [/juin/, 6],
    [/juil|juillet/, 7],
    [/aout|août/, 8],
    [/sept|septembre/, 9],
    [/oct|octobre/, 10],
    [/nov|novembre/, 11],
    [/dec|decembre/, 12],
  ];

  let month: number | undefined;
  for (const [pattern, value] of monthByName) {
    if (pattern.test(normalized)) {
      month = value;
      break;
    }
  }

  const yearMatch = normalized.match(/\b(20\d{2})\b/);
  const year = yearMatch ? Number.parseInt(yearMatch[1], 10) : undefined;

  if (!month) {
    const ymd = normalized.match(/\b(20\d{2})[-_\s.\/](\d{1,2})\b/);
    if (ymd) {
      const numericMonth = Number.parseInt(ymd[2], 10);
      if (numericMonth >= 1 && numericMonth <= 12) {
        month = numericMonth;
      }
    }
  }

  if (!month && !year) return null;
  return { month, year };
}

function selectedPeriodSummary(form: FormState) {
  if (form.periodMode === "MONTH") {
    const year = Number.parseInt(form.year, 10);
    const month = Number.parseInt(form.month, 10);
    if (!Number.isFinite(year) || !Number.isFinite(month)) return null;
    return { start: new Date(Date.UTC(year, month - 1, 1)), end: new Date(Date.UTC(year, month, 0, 23, 59, 59, 999)) };
  }

  if (form.periodMode === "YEAR") {
    const year = Number.parseInt(form.year, 10);
    if (!Number.isFinite(year)) return null;
    return { start: new Date(Date.UTC(year, 0, 1)), end: new Date(Date.UTC(year, 11, 31, 23, 59, 59, 999)) };
  }

  if (form.periodMode === "DAY") {
    if (!form.date) return null;
    const date = new Date(`${form.date}T00:00:00.000Z`);
    if (Number.isNaN(date.getTime())) return null;
    return { start: date, end: new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 23, 59, 59, 999)) };
  }

  if (form.periodMode === "CUSTOM") {
    if (!form.startDate || !form.endDate) return null;
    const start = new Date(`${form.startDate}T00:00:00.000Z`);
    const end = new Date(`${form.endDate}T23:59:59.999Z`);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return null;
    return { start, end };
  }

  return null;
}

export function TicketImportForm({
  defaultSellerEmail,
  canReplacePeriod,
  initialHistory,
}: {
  defaultSellerEmail: string;
  canReplacePeriod: boolean;
  initialHistory: HistoryEntry[];
}) {
  const router = useRouter();
  const defaults = currentPeriodDefaults();
  const [form, setForm] = useState<FormState>({
    file: null,
    periodMode: "MONTH",
    year: defaults.year,
    month: defaults.month,
    date: defaults.date,
    startDate: defaults.startDate,
    endDate: defaults.endDate,
    sheetName: "",
    defaultSellerEmail: "",
    dryRun: true,
    replaceExistingPeriod: false,
  });
  const [status, setStatus] = useState<string>("Simulation recommandée avant import réel.");
  const [statusType, setStatusType] = useState<"idle" | "loading" | "success" | "error">("idle");
  const [confirmedDuplicateKeys, setConfirmedDuplicateKeys] = useState<string[]>([]);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [history, setHistory] = useState<HistoryEntry[]>(initialHistory);
  const [previewSignature, setPreviewSignature] = useState<string>("");
  const [histFilter, setHistFilter] = useState({ year: "", month: "", email: "" });
  const [histLoading, setHistLoading] = useState(false);
  const [restoreLoading, setRestoreLoading] = useState(false);
  const [rollbackLoading, setRollbackLoading] = useState(false);
  const [restoreDate, setRestoreDate] = useState(defaults.date);

  const currentSignature = useMemo(() => {
    const fileSignature = form.file
      ? `${form.file.name}:${form.file.size}:${form.file.lastModified}`
      : "no-file";
    return [
      fileSignature,
      form.periodMode,
      form.year.trim(),
      form.month.trim(),
      form.date.trim(),
      form.startDate.trim(),
      form.endDate.trim(),
      form.sheetName.trim(),
      form.defaultSellerEmail.trim().toLowerCase(),
    ].join("|");
  }, [form.date, form.defaultSellerEmail, form.endDate, form.file, form.month, form.periodMode, form.sheetName, form.startDate, form.year]);

  const previewValidated = previewSignature.length > 0 && previewSignature === currentSignature;

  const filePeriodWarning = useMemo(() => {
    if (!form.file) return null;

    const hint = detectPeriodHintFromFileName(form.file.name);
    const selected = selectedPeriodSummary(form);
    if (!hint || !selected) return null;

    if (hint.year !== undefined) {
      const yearInRange = hint.year >= selected.start.getUTCFullYear() && hint.year <= selected.end.getUTCFullYear();
      if (!yearInRange) {
        return `Le fichier semble pointer sur l'année ${hint.year}, mais la période sélectionnée est différente.`;
      }
    }

    if (hint.month !== undefined) {
      const startYm = selected.start.getUTCFullYear() * 12 + selected.start.getUTCMonth();
      const endYm = selected.end.getUTCFullYear() * 12 + selected.end.getUTCMonth();
      const referenceYear = hint.year ?? selected.start.getUTCFullYear();
      const hintYm = referenceYear * 12 + (hint.month - 1);
      if (hintYm < startYm || hintYm > endYm) {
        return `Le nom du fichier semble indiquer le mois ${String(hint.month).padStart(2, "0")}${hint.year ? `/${hint.year}` : ""}, mais il n'est pas inclus dans la période choisie.`;
      }
    }

    return null;
  }, [form]);

  function update<K extends keyof FormState>(key: K, value: FormState[K]) {
    setForm((current) => ({ ...current, [key]: value }));
  }

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (!form.file) {
      setStatusType("error");
      setStatus("Choisissez un fichier Excel avant de lancer l'import.");
      return;
    }

    if (!form.dryRun && !previewValidated) {
      setStatusType("error");
      setStatus("Lancez d'abord une simulation avec ce même fichier et ces mêmes paramètres avant l'import final.");
      return;
    }

    setStatusType("loading");
    setStatus(
      form.dryRun
        ? "Simulation en cours… analyse du fichier et des billets (peut prendre plusieurs minutes)."
        : "Import en cours… maj des billets existants, PNR manquants et alignement des paiements sur Excel (patience, ne fermez pas la page).",
    );

    const payload = new FormData();
    payload.append("file", form.file);
    payload.append("periodMode", form.periodMode);
    if (form.year.trim()) {
      payload.append("year", form.year);
    }
    if (form.month.trim()) {
      payload.append("month", form.month);
    }
    if (form.date.trim()) {
      payload.append("date", form.date);
    }
    if (form.startDate.trim()) {
      payload.append("startDate", form.startDate);
    }
    if (form.endDate.trim()) {
      payload.append("endDate", form.endDate);
    }
    payload.append("dryRun", String(form.dryRun));
    if (form.sheetName.trim()) {
      payload.append("sheetName", form.sheetName.trim());
    }
    if (form.defaultSellerEmail.trim()) {
      payload.append("defaultSellerEmail", form.defaultSellerEmail.trim());
    }
    // Remplacement désactivé : l'import n'efface jamais les billets existants.
    payload.append("replaceExistingPeriod", "false");
    payload.append("syncPayments", "true");
    if (confirmedDuplicateKeys.length > 0) {
      payload.append("confirmDuplicateKeys", JSON.stringify(confirmedDuplicateKeys));
    }

    const response = await fetch("/api/tickets/import", {
      method: "POST",
      body: payload,
    });

    const body = await response.json().catch(() => null);
    if (!response.ok) {
      setStatusType("error");
      setStatus(body?.error ?? "Import Excel échoué.");
      return;
    }

    const nextResult = body?.data as ImportResult;
    setResult(nextResult);
    setStatusType("success");
    const needsConfirm = nextResult.summary.needsConfirm ?? 0;
    setStatus(
      nextResult.dryRun
        ? needsConfirm > 0
          ? `Simulation terminée. ${needsConfirm} PNR déjà présents nécessitent une confirmation avant création supplémentaire.`
          : "Simulation terminée. Vérifiez le résumé puis décochez pour importer réellement."
        : `Import terminé. ${nextResult.summary.created} créé(s), ${nextResult.summary.paymentsSynced ?? 0} paiement(s) synchronisé(s).`,
    );

    if (nextResult.dryRun) {
      setPreviewSignature(currentSignature);
      const stillNeeded = getNeedsConfirmRows(nextResult).map((row) => row.confirmKey!);
      setConfirmedDuplicateKeys((current) => current.filter((key) => stillNeeded.includes(key)));
    } else {
      setPreviewSignature("");
      setConfirmedDuplicateKeys([]);
    }

    if (nextResult.historyEntry) {
      setHistory((current) => [nextResult.historyEntry!, ...current.filter((entry) => entry.id !== nextResult.historyEntry!.id)].slice(0, 12));
    }

    if (!nextResult.dryRun) {
      router.refresh();
    }
  }

  function exportPreviewCsv() {
    if (!result?.previewRows.length) return;
    const headers = ["Feuille", "Ligne", "PNR source", "PNR final", "Client", "Vendeur", "Compagnie", "Route", "Montant", "Devise", "Date vente", "Statut", "Détail"];
    const escape = (v: string | number | null | undefined) => {
      if (v === null || v === undefined) return "";
      const s = String(v);
      return s.includes(",") || s.includes('"') || s.includes("\n") ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = [
      headers.join(","),
      ...result.previewRows.map((r) =>
        [r.sheet, r.line, r.sourceTicketNumber, r.finalTicketNumber, r.customerName, r.sellerName, r.airlineName, r.route, r.amount, r.currency, r.soldAt, r.status, r.message]
          .map(escape)
          .join(","),
      ),
    ];
    const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `preview-billets-${result.range.start}-${result.range.end}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  async function fetchHistoryFiltered() {
    setHistLoading(true);
    const params = new URLSearchParams();
    if (histFilter.year.trim()) params.set("year", histFilter.year.trim());
    if (histFilter.month.trim()) params.set("month", histFilter.month.trim());
    if (histFilter.email.trim()) params.set("email", histFilter.email.trim());
    const response = await fetch(`/api/tickets/import?${params.toString()}`);
    const body = await response.json().catch(() => null);
    if (response.ok && Array.isArray(body?.data)) {
      setHistory(body.data as HistoryEntry[]);
    }
    setHistLoading(false);
  }

  async function rollbackBilletterieImport(dryRun: boolean) {
    const effectiveDay = restoreDate.trim() || currentPeriodDefaults().date;
    setRollbackLoading(true);
    setStatusType("loading");
    setStatus(dryRun
      ? `Simulation rollback BILLETTERIE du ${effectiveDay}...`
      : `Annulation import BILLETTERIE du ${effectiveDay}...`);

    const response = await fetch("/api/tickets/import/rollback-billetterie", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ day: effectiveDay, dryRun }),
    });
    const body = await response.json().catch(() => null);
    if (!response.ok) {
      setStatusType("error");
      setStatus(body?.error ?? "Rollback BILLETTERIE impossible.");
      setRollbackLoading(false);
      return;
    }

    const data = body?.data as {
      message?: string;
      paymentsRemoved?: number;
      ticketsRemoved?: number;
      ticketNumbers?: string[];
    } | undefined;
    setStatusType("success");
    setStatus(
      `${data?.message ?? "Rollback terminé."}`
      + (data?.ticketNumbers?.length ? ` PNR: ${data.ticketNumbers.slice(0, 20).join(", ")}${data.ticketNumbers.length > 20 ? "…" : ""}` : ""),
    );
    if (!dryRun) {
      router.refresh();
    }
    setRollbackLoading(false);
  }

  async function restoreFromAudit() {
    const effectiveRestoreDate = restoreDate.trim() || currentPeriodDefaults().date;
    setRestoreLoading(true);
    setStatusType("loading");
    setStatus(`Restauration d'urgence des billets et paiements du ${effectiveRestoreDate} depuis l'historique...`);

    const response = await fetch("/api/tickets/restore-from-audit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ date: effectiveRestoreDate }),
    });

    const body = await response.json().catch(() => null);
    if (!response.ok) {
      setStatusType("error");
      setStatus(body?.error ?? "Restauration impossible depuis l'historique.");
      setRestoreLoading(false);
      return;
    }

    const restored = Number(body?.data?.restored ?? 0);
    const restoredPayments = Number(body?.data?.restoredPayments ?? 0);
    const skipped = Number(body?.data?.skipped ?? 0) + Number(body?.data?.skippedPayments ?? 0);
    setStatusType("success");
    setStatus(
      restored > 0 || restoredPayments > 0
        ? `${restored} billet(s) et ${restoredPayments} paiement(s) du ${effectiveRestoreDate} restauré(s) depuis l'historique.${skipped > 0 ? ` ${skipped} déjà présents ou ignorés.` : ""}`
        : (body?.data?.message ?? `Aucune donnée manquante à restaurer pour le ${effectiveRestoreDate}.`),
    );
    router.refresh();
    setRestoreLoading(false);
  }

  return (
    <div className="grid gap-4">
    <GoogleSheetsBilletteriePanel />
    <form
      onSubmit={onSubmit}
      className="grid gap-3 rounded-xl border border-black/10 bg-white p-4 dark:border-white/10 dark:bg-zinc-900"
    >
      <h3 className="text-sm font-semibold">Import Excel billets (fichier)</h3>

      <input
        type="file"
        accept=".xlsx,.xls,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel"
        onChange={(event) => update("file", event.target.files?.[0] ?? null)}
        className="w-full rounded-md border border-black/15 px-3 py-2 text-sm dark:border-white/20"
      />

      <label className="grid gap-1 text-xs font-semibold uppercase tracking-wide text-black/60 dark:text-white/60">
        Type de période
        <select
          value={form.periodMode}
          onChange={(event) => update("periodMode", event.target.value as FormState["periodMode"])}
          className="rounded-md border border-black/15 px-3 py-2 text-sm font-normal text-black dark:border-white/20 dark:bg-zinc-900 dark:text-white"
        >
          <option value="DAY">Jour</option>
          <option value="MONTH">Mois</option>
          <option value="YEAR">Année</option>
          <option value="CUSTOM">Plage personnalisée</option>
        </select>
      </label>

      {form.periodMode === "MONTH" ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="grid gap-1 text-xs font-semibold uppercase tracking-wide text-black/60 dark:text-white/60">
            Année
            <input
              type="number"
              min="2000"
              max="2100"
              value={form.year}
              onChange={(event) => update("year", event.target.value)}
              className="rounded-md border border-black/15 px-3 py-2 text-sm font-normal text-black dark:border-white/20 dark:bg-zinc-900 dark:text-white"
            />
          </label>
          <label className="grid gap-1 text-xs font-semibold uppercase tracking-wide text-black/60 dark:text-white/60">
            Mois
            <input
              type="number"
              min="1"
              max="12"
              value={form.month}
              onChange={(event) => update("month", event.target.value)}
              className="rounded-md border border-black/15 px-3 py-2 text-sm font-normal text-black dark:border-white/20 dark:bg-zinc-900 dark:text-white"
            />
          </label>
        </div>
      ) : null}

      {form.periodMode === "YEAR" ? (
        <label className="grid gap-1 text-xs font-semibold uppercase tracking-wide text-black/60 dark:text-white/60">
          Année
          <input
            type="number"
            min="2000"
            max="2100"
            value={form.year}
            onChange={(event) => update("year", event.target.value)}
            className="rounded-md border border-black/15 px-3 py-2 text-sm font-normal text-black dark:border-white/20 dark:bg-zinc-900 dark:text-white"
          />
        </label>
      ) : null}

      {form.periodMode === "DAY" ? (
        <label className="grid gap-1 text-xs font-semibold uppercase tracking-wide text-black/60 dark:text-white/60">
          Jour ciblé
          <input
            type="date"
            value={form.date}
            onChange={(event) => update("date", event.target.value)}
            className="rounded-md border border-black/15 px-3 py-2 text-sm font-normal text-black dark:border-white/20 dark:bg-zinc-900 dark:text-white"
          />
        </label>
      ) : null}

      {form.periodMode === "CUSTOM" ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="grid gap-1 text-xs font-semibold uppercase tracking-wide text-black/60 dark:text-white/60">
            Début
            <input
              type="date"
              value={form.startDate}
              onChange={(event) => update("startDate", event.target.value)}
              className="rounded-md border border-black/15 px-3 py-2 text-sm font-normal text-black dark:border-white/20 dark:bg-zinc-900 dark:text-white"
            />
          </label>
          <label className="grid gap-1 text-xs font-semibold uppercase tracking-wide text-black/60 dark:text-white/60">
            Fin
            <input
              type="date"
              value={form.endDate}
              onChange={(event) => update("endDate", event.target.value)}
              className="rounded-md border border-black/15 px-3 py-2 text-sm font-normal text-black dark:border-white/20 dark:bg-zinc-900 dark:text-white"
            />
          </label>
        </div>
      ) : null}

      {filePeriodWarning ? (
        <div className="rounded-md bg-amber-100 px-3 py-2 text-xs text-amber-700 dark:bg-amber-950/40 dark:text-amber-200">
          {filePeriodWarning}
        </div>
      ) : null}

      <input
        type="text"
        value={form.sheetName}
        onChange={(event) => update("sheetName", event.target.value)}
        placeholder="Nom de feuille optionnel"
        className="rounded-md border border-black/15 px-3 py-2 text-sm dark:border-white/20 dark:bg-zinc-900"
      />

      <input
        type="email"
        value={form.defaultSellerEmail}
        onChange={(event) => update("defaultSellerEmail", event.target.value)}
        placeholder="Email vendeur par défaut (optionnel, déjà existant en base)"
        className="rounded-md border border-black/15 px-3 py-2 text-sm dark:border-white/20 dark:bg-zinc-900"
      />

      <label className="flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          checked={form.dryRun}
          onChange={(event) => {
            update("dryRun", event.target.checked);
            if (event.target.checked) {
              setStatus("Simulation recommandée avant import réel.");
            }
          }}
          className="mt-0.5"
        />
        <span>Mode simulation: analyse le fichier et affiche le résultat sans écrire en base.</span>
      </label>

      {!form.dryRun ? (
        <div className={`rounded-md px-3 py-2 text-xs ${previewValidated ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-200" : "bg-amber-100 text-amber-700 dark:bg-amber-950/40 dark:text-amber-200"}`}>
          {previewValidated
            ? "Prévisualisation validée pour ce fichier. Vous pouvez confirmer l'import final."
            : "Import final verrouillé tant qu'une simulation valide n'a pas été effectuée avec ce même fichier et ces mêmes paramètres."}
        </div>
      ) : null}

      <div className="rounded-md bg-emerald-50 px-3 py-2 text-xs text-emerald-900 dark:bg-emerald-950/30 dark:text-emerald-100">
        <p>
          Excel / Sheets = <span className="font-semibold">source de vérité</span> : un billet déjà en système est
          {" "}<span className="font-semibold">mis à jour</span> (client, montant, route, compagnie, etc.).
          Les PNR absents sont <span className="font-semibold">créés</span>. Aucune suppression automatique si une ligne disparaît du fichier.
        </p>
        <p className="mt-1">
          Paiements : la colonne <span className="font-semibold">PAIEMENT</span> (+ date) devient le montant encaissé cible
          (hausse, baisse ou remise à zéro). Les encaissements caisse manuels hors import ne sont pas effacés.
        </p>
      </div>

      {statusType === "loading" ? (
        <div className="flex items-center gap-3 rounded-lg border border-sky-300/60 bg-sky-50 px-4 py-3 text-sm text-sky-950 dark:border-sky-500/40 dark:bg-sky-950/30 dark:text-sky-100">
          <span
            className="inline-block h-6 w-6 shrink-0 animate-spin rounded-full border-2 border-sky-600 border-t-transparent dark:border-sky-300 dark:border-t-transparent"
            aria-hidden
          />
          <span>
            Traitement long en cours — ne fermez pas cet onglet. Le fichier est analysé ligne par ligne
            (mises à jour, nouveaux billets + alignement paiements).
          </span>
        </div>
      ) : null}

      {canReplacePeriod ? (
        <>
          <div className="grid gap-2 sm:grid-cols-[minmax(0,220px)_1fr] sm:items-end">
            <label className="grid gap-1 text-xs font-semibold uppercase tracking-wide text-black/60 dark:text-white/60">
              Date à restaurer
              <input
                type="date"
                value={restoreDate}
                onChange={(event) => setRestoreDate(event.target.value)}
                className="rounded-md border border-black/15 px-3 py-2 text-sm font-normal text-black dark:border-white/20 dark:bg-zinc-900 dark:text-white"
              />
            </label>

            <button
              type="button"
              onClick={restoreFromAudit}
              disabled={statusType === "loading" || restoreLoading || rollbackLoading}
              className="rounded-md border border-amber-500 px-4 py-2 text-sm font-semibold text-amber-700 disabled:cursor-not-allowed disabled:opacity-60 dark:border-amber-400 dark:text-amber-200"
            >
              {restoreLoading ? "Restauration..." : "Restaurer les billets et paiements liés"}
            </button>
          </div>

          <div className="rounded-md border border-red-300/70 bg-red-50 p-3 text-xs text-red-900 dark:border-red-500/40 dark:bg-red-950/30 dark:text-red-100">
            <p className="font-semibold">Annuler un import BILLETTERIE (prod)</p>
            <p className="mt-1">
              Retire les paiements sync Excel et les billets créés par l&apos;import du jour choisi.
              Ne remet pas les billets effacés par une ancienne option « Remplacer… » (sauvegarde Hostinger).
            </p>
            <div className="mt-2 flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => void rollbackBilletterieImport(true)}
                disabled={statusType === "loading" || restoreLoading || rollbackLoading}
                className="rounded-md border border-red-300 px-3 py-1.5 font-semibold disabled:opacity-60"
              >
                {rollbackLoading ? "…" : "Simuler rollback BILLETTERIE"}
              </button>
              <button
                type="button"
                onClick={() => {
                  const ok = window.confirm(
                    `Confirmer l'annulation de l'import BILLETTERIE du ${restoreDate || currentPeriodDefaults().date} ? Cette action retire paiements sync et billets créés par import.`,
                  );
                  if (ok) void rollbackBilletterieImport(false);
                }}
                disabled={statusType === "loading" || restoreLoading || rollbackLoading}
                className="rounded-md bg-red-700 px-3 py-1.5 font-semibold text-white disabled:opacity-60"
              >
                Exécuter rollback BILLETTERIE
              </button>
            </div>
          </div>
        </>
      ) : null}

      <button
        type="submit"
        disabled={statusType === "loading" || restoreLoading || !form.file || (!form.dryRun && !previewValidated)}
        className="rounded-md bg-black px-4 py-2 text-sm font-semibold text-white disabled:cursor-not-allowed disabled:opacity-60 dark:bg-white dark:text-black"
      >
        {statusType === "loading" ? (
          <span className="inline-flex items-center gap-2">
            <span className="inline-block h-4 w-4 animate-spin rounded-full border-2 border-white border-t-transparent dark:border-black dark:border-t-transparent" />
            Traitement en cours…
          </span>
        ) : form.dryRun ? "Lancer la simulation" : "Importer le fichier"}
      </button>

      <div className={`rounded-md px-3 py-2 text-sm ${statusType === "error" ? "bg-red-100 text-red-700 dark:bg-red-950/40 dark:text-red-200" : statusType === "success" ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-200" : "bg-black/5 text-black/70 dark:bg-white/10 dark:text-white/70"}`}>
        {status}
      </div>

      {result ? (
        <div className="grid gap-3 rounded-lg border border-black/10 p-3 text-sm dark:border-white/10">
          <p>
            Période traitée: {result.range.start} → {result.range.end}
          </p>
          <div className="grid gap-2 sm:grid-cols-2">
            <p>Feuilles traitées: {result.summary.sheetsProcessed}</p>
            <p>Lignes lues: {result.summary.totalRows}</p>
            <p>Créées: {result.summary.created}</p>
            <p>Échecs: {result.summary.failed}</p>
            <p>Déjà en système: {result.summary.skippedExisting ?? 0}</p>
            <p>Paiements sync: {result.summary.paymentsSynced ?? 0}</p>
            <p>À confirmer (PNR double): {result.summary.needsConfirm ?? 0}</p>
            <p>Ignorées hors période: {result.summary.skippedOutsideRange}</p>
          </div>
          {(result.summary.needsConfirm ?? 0) > 0 ? (
            <div className="rounded-md border border-amber-300/60 bg-amber-50 p-3 text-xs text-amber-950 dark:border-amber-500/40 dark:bg-amber-950/30 dark:text-amber-100">
              <p className="font-semibold">PNR déjà présents — confirmez les billets supplémentaires à créer</p>
              <p className="mt-1">Cochez les lignes concernées, puis relancez la simulation puis l&apos;import.</p>
              <div className="mt-2 max-h-64 space-y-2 overflow-auto">
                {getNeedsConfirmRows(result).map((row) => {
                  const key = row.confirmKey!;
                  const checked = confirmedDuplicateKeys.includes(key);
                  return (
                    <label key={key} className="flex items-start gap-2 rounded border border-amber-200/70 bg-white/70 px-2 py-1.5 dark:border-amber-700/40 dark:bg-black/20">
                      <input
                        type="checkbox"
                        className="mt-0.5"
                        checked={checked}
                        onChange={(event) => {
                          setConfirmedDuplicateKeys((current) => (
                            event.target.checked
                              ? [...current, key]
                              : current.filter((value) => value !== key)
                          ));
                        }}
                      />
                      <span>
                        <span className="font-semibold">{row.finalTicketNumber ?? row.sourceTicketNumber}</span>
                        {" — "}
                        {row.customerName ?? "?"}
                        {" — "}
                        {row.amount?.toFixed(2) ?? "?"} {row.currency ?? "USD"}
                        {row.sheet ? (
                          <span className="text-black/50 dark:text-white/50"> ({row.sheet} L{row.line})</span>
                        ) : null}
                        <span className="block text-black/55 dark:text-white/55">{row.message}</span>
                      </span>
                    </label>
                  );
                })}
              </div>
              <button
                type="button"
                className="mt-2 rounded-md border border-amber-400/70 px-2 py-1 font-semibold hover:bg-amber-100 dark:hover:bg-amber-900/40"
                onClick={() => {
                  setConfirmedDuplicateKeys(getNeedsConfirmRows(result).map((row) => row.confirmKey!));
                }}
              >
                Tout confirmer
              </button>
            </div>
          ) : null}
          {result.previewRows.length > 0 ? (
            <div className="grid gap-2">
              <div className="flex items-center justify-between gap-2">
                <p className="font-semibold">Prévisualisation détaillée</p>
                <button
                  type="button"
                  onClick={exportPreviewCsv}
                  className="rounded-md border border-black/15 px-3 py-1 text-xs font-medium hover:bg-black/5 dark:border-white/20 dark:hover:bg-white/10"
                >
                  Télécharger CSV
                </button>
              </div>
              <div className="max-h-80 overflow-auto rounded-md border border-black/10 dark:border-white/10">
                <table className="min-w-full text-xs">
                  <thead className="bg-black/5 dark:bg-white/10">
                    <tr>
                      <th className="px-2 py-2 text-left">Feuille</th>
                      <th className="px-2 py-2 text-left">Ligne</th>
                      <th className="px-2 py-2 text-left">PNR</th>
                      <th className="px-2 py-2 text-left">Client</th>
                      <th className="px-2 py-2 text-left">Compagnie</th>
                      <th className="px-2 py-2 text-left">Montant</th>
                      <th className="px-2 py-2 text-left">Paiement</th>
                      <th className="px-2 py-2 text-left">Statut</th>
                      <th className="px-2 py-2 text-left">Détail</th>
                    </tr>
                  </thead>
                  <tbody>
                    {result.previewRows.map((row) => (
                      <tr key={`${row.sheet}-${row.line}-${row.sourceTicketNumber ?? "vide"}`} className="border-t border-black/5 dark:border-white/10">
                        <td className="px-2 py-1.5">{row.sheet}</td>
                        <td className="px-2 py-1.5">{row.line}</td>
                        <td className="px-2 py-1.5">{row.finalTicketNumber ?? row.sourceTicketNumber ?? "—"}</td>
                        <td className="px-2 py-1.5">{row.customerName ?? "—"}</td>
                        <td className="px-2 py-1.5">{row.airlineName ?? "—"}</td>
                        <td className="px-2 py-1.5">{row.amount !== null ? `${row.amount.toFixed(2)} ${row.currency ?? "USD"}` : "—"}</td>
                        <td className="px-2 py-1.5">
                          {row.paymentAmount != null && row.paymentAmount > 0
                            ? `${row.paymentAmount.toFixed(2)}${row.paymentDate ? ` (${row.paymentDate})` : ""}`
                            : "—"}
                        </td>
                        <td className="px-2 py-1.5">{row.status}</td>
                        <td className="px-2 py-1.5">{row.message ?? "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          ) : null}
          {result.errors.length > 0 ? (
            <div className="grid gap-1 rounded-md bg-black/5 p-3 text-xs dark:bg-white/10">
              <p className="font-semibold">Premières erreurs</p>
              {result.errors.slice(0, 8).map((entry) => (
                <p key={entry}>{entry}</p>
              ))}
              {result.errors.length > 8 ? <p>... {result.errors.length - 8} erreurs supplémentaires</p> : null}
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="grid gap-2 rounded-lg border border-black/10 p-3 text-sm dark:border-white/10">
        <div>
          <h4 className="font-semibold">Historique des imports</h4>
        </div>
        <div className="grid gap-2 sm:grid-cols-4">
          <input
            type="number"
            min="2000"
            max="2100"
            value={histFilter.year}
            onChange={(e) => setHistFilter((f) => ({ ...f, year: e.target.value }))}
            placeholder="Année"
            className="rounded-md border border-black/15 px-2 py-1.5 text-xs dark:border-white/20 dark:bg-zinc-900"
          />
          <input
            type="number"
            min="1"
            max="12"
            value={histFilter.month}
            onChange={(e) => setHistFilter((f) => ({ ...f, month: e.target.value }))}
            placeholder="Mois"
            className="rounded-md border border-black/15 px-2 py-1.5 text-xs dark:border-white/20 dark:bg-zinc-900"
          />
          <input
            type="email"
            value={histFilter.email}
            onChange={(e) => setHistFilter((f) => ({ ...f, email: e.target.value }))}
            placeholder="Email auteur"
            className="rounded-md border border-black/15 px-2 py-1.5 text-xs dark:border-white/20 dark:bg-zinc-900"
          />
          <button
            type="button"
            onClick={fetchHistoryFiltered}
            disabled={histLoading}
            className="rounded-md bg-black/10 px-3 py-1.5 text-xs font-medium hover:bg-black/20 disabled:opacity-50 dark:bg-white/10 dark:hover:bg-white/20"
          >
            {histLoading ? "..." : "Filtrer"}
          </button>
        </div>
        {history.length === 0 ? null : (
          <div className="max-h-64 overflow-auto rounded-md border border-black/10 dark:border-white/10">
            <table className="min-w-full text-xs">
              <thead className="bg-black/5 dark:bg-white/10">
                <tr>
                  <th className="px-2 py-2 text-left">Date</th>
                  <th className="px-2 py-2 text-left">Auteur</th>
                  <th className="px-2 py-2 text-left">Mode</th>
                  <th className="px-2 py-2 text-left">Fichier</th>
                  <th className="px-2 py-2 text-left">Période</th>
                  <th className="px-2 py-2 text-left">Créées</th>
                  <th className="px-2 py-2 text-left">Échecs</th>
                  <th className="px-2 py-2 text-left">Total</th>
                </tr>
              </thead>
              <tbody>
                {history.map((entry) => (
                  <tr key={entry.id} className="border-t border-black/5 dark:border-white/10">
                    <td className="px-2 py-1.5">{new Date(entry.createdAt).toLocaleString("fr-FR")}</td>
                    <td className="px-2 py-1.5">{entry.actorName}</td>
                    <td className="px-2 py-1.5">{entry.mode}</td>
                    <td className="px-2 py-1.5">{entry.fileName ?? "—"}</td>
                    <td className="px-2 py-1.5">{entry.rangeStart && entry.rangeEnd ? `${periodModeLabel(entry.periodMode)} • ${entry.rangeStart} → ${entry.rangeEnd}` : "—"}</td>
                    <td className="px-2 py-1.5">{entry.createdCount}</td>
                    <td className="px-2 py-1.5">{entry.failedCount}</td>
                    <td className="px-2 py-1.5">{entry.totalRows}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </form>
    </div>
  );
}