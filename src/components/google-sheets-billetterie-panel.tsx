"use client";

import { useCallback, useEffect, useState } from "react";

type SheetsConfig = {
  configured: boolean;
  spreadsheetId: string | null;
  sheetName: string;
  clientEmail: string | null;
  webhookConfigured: boolean;
  webhookUrl: string;
  appsScript: string;
  setup: string[];
};

export function GoogleSheetsBilletteriePanel() {
  const [config, setConfig] = useState<SheetsConfig | null>(null);
  const [loading, setLoading] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [pushingRecouvrement, setPushingRecouvrement] = useState(false);
  const [status, setStatus] = useState<string>("");
  const [statusType, setStatusType] = useState<"idle" | "loading" | "success" | "error">("idle");
  const [showScript, setShowScript] = useState(false);

  const loadConfig = useCallback(async () => {
    setLoading(true);
    const response = await fetch("/api/tickets/import/google-sheets/sync");
    const body = await response.json().catch(() => null);
    if (response.ok) {
      setConfig(body.data as SheetsConfig);
      setStatusType("idle");
      setStatus(body.data?.configured
        ? "Google Sheets prêt. Les modifications de la feuille peuvent déclencher une sync live."
        : "Google Sheets pas encore configuré (variables d'environnement manquantes).");
    } else {
      setStatusType("error");
      setStatus(body?.error ?? "Impossible de charger la config Google Sheets.");
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig]);

  async function runSync(dryRun: boolean) {
    setSyncing(true);
    setStatusType("loading");
    setStatus(dryRun
      ? "Simulation sync Google Sheets en cours (peut prendre plusieurs minutes)…"
      : "Sync Google Sheets en cours (mêmes règles que l'import Excel)…");

    const response = await fetch("/api/tickets/import/google-sheets/sync", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dryRun }),
    });
    const body = await response.json().catch(() => null);
    if (!response.ok) {
      setStatusType("error");
      setStatus(body?.error ?? "Sync Google Sheets échouée.");
      setSyncing(false);
      return;
    }

    const summary = body?.data?.summary;
    const recouvrement = body?.data?.recouvrementApp;
    setStatusType("success");
    setStatus(
      `${dryRun ? "Simulation" : "Sync"} OK — ${body?.data?.rowCount ?? 0} ligne(s). `
      + `Créés: ${summary?.created ?? 0}, maj: ${summary?.updated ?? 0}, `
      + `paiements sync: ${summary?.paymentsSynced ?? 0}.`
      + (recouvrement
        ? ` RECOUVREMENT_APP: ${recouvrement.openCount} impayé(s)/partiel(s).`
        : ""),
    );
    setSyncing(false);
  }

  async function pushRecouvrementApp(dryRun: boolean) {
    setPushingRecouvrement(true);
    setStatusType("loading");
    setStatus(dryRun
      ? "Simulation push RECOUVREMENT_APP…"
      : "Push RECOUVREMENT_APP (impayés/partiels depuis l'app)…");

    const response = await fetch("/api/tickets/import/google-sheets/recouvrement-sync", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dryRun }),
    });
    const body = await response.json().catch(() => null);
    if (!response.ok) {
      setStatusType("error");
      setStatus(body?.error ?? "Push RECOUVREMENT_APP échoué.");
      setPushingRecouvrement(false);
      return;
    }

    setStatusType("success");
    setStatus(
      `${dryRun ? "Simulation" : "Push"} RECOUVREMENT_APP OK — `
      + `${body?.data?.openCount ?? 0} billet(s) ouverts écrits (les PAYÉ sont retirés).`,
    );
    setPushingRecouvrement(false);
  }

  return (
    <div className="grid gap-3 rounded-lg border border-black/10 p-3 text-sm dark:border-white/10">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold">Google Sheets live (BILLETTERIE)</h3>
          <p className="mt-0.5 text-xs text-black/60 dark:text-white/60">
            BILLETTERIE → app (live). App → <span className="font-semibold">RECOUVREMENT_APP</span> (impayés/partiels ; les payés sont retirés).
            Compte service en <span className="font-semibold">Éditeur</span> requis pour l&apos;écriture.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadConfig()}
          disabled={loading || syncing || pushingRecouvrement}
          className="rounded-md border border-black/15 px-3 py-1 text-xs font-medium disabled:opacity-60 dark:border-white/20"
        >
          Rafraîchir
        </button>
      </div>

      {config ? (
        <div className="grid gap-1 text-xs text-black/70 dark:text-white/70">
          <p>État : {config.configured ? "configuré" : "non configuré"}</p>
          <p>Feuille : {config.sheetName}</p>
          <p>Spreadsheet ID : {config.spreadsheetId ?? "—"}</p>
          <p>Compte service : {config.clientEmail ?? "—"}</p>
          <p>Webhook : {config.webhookConfigured ? "secret OK" : "secret manquant"}</p>
        </div>
      ) : null}

      {statusType === "loading" || syncing || pushingRecouvrement ? (
        <div className="flex items-center gap-3 rounded-md border border-sky-300/60 bg-sky-50 px-3 py-2 text-xs text-sky-950 dark:border-sky-500/40 dark:bg-sky-950/30 dark:text-sky-100">
          <span className="inline-block h-5 w-5 shrink-0 animate-spin rounded-full border-2 border-sky-600 border-t-transparent" />
          <span>Traitement Sheets en cours — ne fermez pas la page.</span>
        </div>
      ) : null}

      <div className={`rounded-md px-3 py-2 text-xs ${
        statusType === "error"
          ? "bg-red-100 text-red-700 dark:bg-red-950/40 dark:text-red-200"
          : statusType === "success"
            ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-200"
            : "bg-black/5 text-black/70 dark:bg-white/10 dark:text-white/70"
      }`}>
        {status || (loading ? "Chargement…" : "—")}
      </div>

      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          disabled={!config?.configured || syncing || pushingRecouvrement}
          onClick={() => void runSync(true)}
          className="rounded-md border border-black/15 px-3 py-1.5 text-xs font-semibold disabled:opacity-60 dark:border-white/20"
        >
          Simuler sync BILLETTERIE
        </button>
        <button
          type="button"
          disabled={!config?.configured || syncing || pushingRecouvrement}
          onClick={() => void runSync(false)}
          className="rounded-md bg-black px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-60 dark:bg-white dark:text-black"
        >
          Sync BILLETTERIE maintenant
        </button>
        <button
          type="button"
          disabled={!config?.configured || syncing || pushingRecouvrement}
          onClick={() => void pushRecouvrementApp(false)}
          className="rounded-md border border-emerald-600/40 bg-emerald-50 px-3 py-1.5 text-xs font-semibold text-emerald-900 disabled:opacity-60 dark:border-emerald-400/30 dark:bg-emerald-950/30 dark:text-emerald-100"
        >
          Pousser RECOUVREMENT_APP
        </button>
        <button
          type="button"
          disabled={!config}
          onClick={() => setShowScript((value) => !value)}
          className="rounded-md border border-black/15 px-3 py-1.5 text-xs font-semibold disabled:opacity-60 dark:border-white/20"
        >
          {showScript ? "Masquer Apps Script" : "Voir Apps Script (onEdit)"}
        </button>
      </div>

      {showScript && config ? (
        <div className="grid gap-2">
          <ol className="list-decimal space-y-1 pl-4 text-xs text-black/70 dark:text-white/70">
            {config.setup.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ol>
          <p className="text-xs text-black/60 dark:text-white/60">
            Webhook : <code className="break-all">{config.webhookUrl}</code>
          </p>
          <textarea
            readOnly
            value={config.appsScript}
            className="min-h-48 w-full rounded-md border border-black/15 bg-white p-2 font-mono text-[11px] dark:border-white/20 dark:bg-zinc-950"
          />
          <button
            type="button"
            className="w-fit rounded-md border border-black/15 px-3 py-1 text-xs font-semibold dark:border-white/20"
            onClick={async () => {
              await navigator.clipboard.writeText(config.appsScript);
              setStatusType("success");
              setStatus("Script Apps Script copié dans le presse-papiers.");
            }}
          >
            Copier le script
          </button>
        </div>
      ) : null}
    </div>
  );
}
