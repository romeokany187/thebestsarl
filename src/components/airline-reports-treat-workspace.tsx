"use client";

import { useMemo, useState } from "react";

type SheetPreview = {
  columns: string[];
  rows: string[][];
  truncated: boolean;
};

type SyncResult = {
  ok: true;
  preview?: boolean;
  filename: string;
  source: string;
  kindLabel?: string;
  extracted: number;
  appended?: number;
  skippedExisting?: number;
  sheetName?: string;
  counts?: {
    caa: number;
    airCongo: number;
    ethiopian: number;
  };
  nextStep?: string;
  warnings?: string[];
  sheet?: SheetPreview;
};

function FileSlot({
  id,
  label,
  hint,
  file,
  disabled,
  onChange,
}: {
  id: string;
  label: string;
  hint?: string;
  file: File | null;
  disabled?: boolean;
  onChange: (file: File | null) => void;
}) {
  const meta = useMemo(() => {
    if (!file) return null;
    return `${file.name} · ${(file.size / 1024).toFixed(1)} Ko`;
  }, [file]);

  return (
    <label className="block space-y-2 rounded-lg border border-black/10 p-3 text-sm dark:border-white/10">
      <span className="flex flex-wrap items-center gap-2 font-medium">
        {label}
        <span
          className={`rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${
            file
              ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-200"
              : "bg-black/5 text-black/50 dark:bg-white/10 dark:text-white/50"
          }`}
        >
          {file ? "Prêt" : "Obligatoire"}
        </span>
      </span>
      <input
        id={id}
        type="file"
        accept=".csv,.txt,.tsv,.tab,.xlsx,.xls,.xlsm,.xlsb,.ods"
        disabled={disabled}
        onChange={(event) => onChange(event.target.files?.[0] ?? null)}
        className="block w-full rounded-lg border border-black/15 bg-transparent px-3 py-2 file:mr-3 file:rounded-md file:border-0 file:bg-black file:px-3 file:py-1.5 file:text-sm file:font-medium file:text-white dark:border-white/20 dark:file:bg-white dark:file:text-black"
      />
      {meta ? <span className="text-xs text-black/55 dark:text-white/55">{meta}</span> : null}
      {hint ? <span className="block text-xs text-black/50 dark:text-white/50">{hint}</span> : null}
    </label>
  );
}

export function AirlineReportsTreatWorkspace() {
  const [caaFile, setCaaFile] = useState<File | null>(null);
  const [ethFile, setEthFile] = useState<File | null>(null);
  const [busy, setBusy] = useState<"preview" | "sync" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<SyncResult | null>(null);
  const [syncResult, setSyncResult] = useState<SyncResult | null>(null);

  const ready = Boolean(caaFile && ethFile);

  async function run(mode: "preview" | "sync") {
    if (!caaFile || !ethFile) {
      setError("Les deux fichiers sont obligatoires : CAA et Air Congo + Ethiopian.");
      return;
    }
    setBusy(mode);
    setError(null);
    if (mode === "sync") setSyncResult(null);
    if (mode === "preview") setPreview(null);
    try {
      const body = new FormData();
      body.set("caaFile", caaFile);
      body.set("ethFile", ethFile);
      if (mode === "preview") body.set("preview", "1");

      const response = await fetch("/api/sales/airline-reports/push-billetterie", {
        method: "POST",
        body,
      });
      const payload = await response.json().catch(() => null) as {
        error?: string;
        data?: SyncResult;
      } | null;
      if (!response.ok || !payload?.data) {
        throw new Error(
          payload?.error
            ?? (mode === "preview"
              ? `Échec aperçu (${response.status}).`
              : `Échec synchronisation (${response.status}).`),
        );
      }
      if (mode === "preview") {
        setPreview(payload.data);
      } else {
        setSyncResult(payload.data);
      }
    } catch (err) {
      if (mode === "preview") setPreview(null);
      setError(err instanceof Error ? err.message : "Traitement impossible.");
    } finally {
      setBusy(null);
    }
  }

  function resetFiles(nextCaa: File | null, nextEth: File | null) {
    setCaaFile(nextCaa);
    setEthFile(nextEth);
    setPreview(null);
    setSyncResult(null);
    setError(null);
  }

  const counts = syncResult?.counts ?? preview?.counts;
  const sheet = preview?.sheet;

  return (
    <section className="space-y-4 rounded-xl border border-black/10 bg-white p-4 dark:border-white/10 dark:bg-zinc-900">
      <div>
        <h2 className="text-lg font-semibold">Traitement rapports compagnies</h2>
        <p className="mt-1 text-sm text-black/60 dark:text-white/60">
          Comme dans reportcaa : déposez le <strong>CAA</strong> et l’export combiné{" "}
          <strong>Air Congo + Ethiopian</strong>. Le traitement fusionne les deux puis
          synchronise automatiquement vers <strong>BILLETTERIE</strong> (compléter payant /
          émetteur ensuite → sync live vers Ventes).
        </p>
      </div>

      <div className="grid gap-3 md:grid-cols-2">
        <FileSlot
          id="caa-file"
          label="1. Rapport CAA"
          file={caaFile}
          disabled={busy !== null}
          onChange={(file) => resetFiles(file, ethFile)}
        />
        <FileSlot
          id="eth-file"
          label="2. Air Congo + Ethiopian (combiné)"
          hint="Escale ADD → Ethiopian ; sans ADD → Air Congo."
          file={ethFile}
          disabled={busy !== null}
          onChange={(file) => resetFiles(caaFile, file)}
        />
      </div>

      {!ready ? (
        <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-100">
          Soumettez les <strong>deux</strong> fichiers pour activer Aperçu et Traiter.
        </p>
      ) : null}

      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          disabled={!ready || busy !== null}
          onClick={() => void run("preview")}
          className="rounded-lg border border-black/15 px-4 py-2 text-sm font-semibold disabled:opacity-50 dark:border-white/20"
        >
          {busy === "preview" ? "Analyse…" : "Aperçu"}
        </button>
        <button
          type="button"
          disabled={!ready || busy !== null}
          onClick={() => void run("sync")}
          className="rounded-lg bg-black px-4 py-2 text-sm font-semibold text-white disabled:opacity-50 dark:bg-white dark:text-black"
        >
          {busy === "sync" ? "Synchronisation…" : "Traiter → BILLETTERIE"}
        </button>
      </div>

      {error ? (
        <p className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-800 dark:bg-rose-950/40 dark:text-rose-200">
          {error}
        </p>
      ) : null}

      {syncResult ? (
        <div className="space-y-2 rounded-lg border border-emerald-200 bg-emerald-50/70 p-3 text-sm dark:border-emerald-900 dark:bg-emerald-950/30">
          <p className="font-semibold text-emerald-900 dark:text-emerald-100">
            Synchronisé vers BILLETTERIE
            {syncResult.sheetName ? ` (${syncResult.sheetName})` : ""}
          </p>
          <p className="text-xs text-emerald-900/80 dark:text-emerald-100/80">
            {syncResult.filename}
          </p>
          <p>
            Extraites : <strong>{syncResult.extracted}</strong>
            {" · "}
            Ajoutées : <strong>{syncResult.appended ?? 0}</strong>
            {" · "}
            Déjà présentes : <strong>{syncResult.skippedExisting ?? 0}</strong>
          </p>
          {counts ? (
            <p className="text-emerald-900/80 dark:text-emerald-100/80">
              Répartition : CAA {counts.caa} · Air Congo {counts.airCongo} · Ethiopian{" "}
              {counts.ethiopian}
            </p>
          ) : null}
          {syncResult.nextStep ? (
            <p className="text-emerald-900/80 dark:text-emerald-100/80">{syncResult.nextStep}</p>
          ) : null}
        </div>
      ) : null}

      {preview ? (
        <div className="space-y-3 rounded-lg border border-black/10 p-3 dark:border-white/10">
          <p className="text-sm">
            <span className="font-semibold">{preview.filename}</span>
            {" · "}
            {preview.kindLabel ?? "Fusion"}
            {" · "}
            <span className="font-semibold uppercase">{preview.source}</span>
          </p>
          {preview.counts ? (
            <div className="grid gap-2 text-sm sm:grid-cols-4">
              <p>
                Total : <strong>{preview.extracted}</strong>
              </p>
              <p>
                CAA : <strong>{preview.counts.caa}</strong>
              </p>
              <p>
                Air Congo : <strong>{preview.counts.airCongo}</strong>
              </p>
              <p>
                Ethiopian : <strong>{preview.counts.ethiopian}</strong>
              </p>
            </div>
          ) : null}
          {preview.warnings && preview.warnings.length > 0 ? (
            <ul className="list-disc space-y-1 pl-5 text-xs text-black/60 dark:text-white/60">
              {preview.warnings.slice(0, 8).map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          ) : null}
          {sheet && sheet.rows.length > 0 ? (
            <div className="overflow-auto rounded-lg border border-black/10 dark:border-white/10">
              <table className="min-w-full text-left text-xs">
                <thead className="bg-black/5 dark:bg-white/5">
                  <tr>
                    {sheet.columns.map((column) => (
                      <th key={column} className="whitespace-nowrap px-2 py-1.5 font-semibold">
                        {column}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {sheet.rows.slice(0, 40).map((row, index) => (
                    <tr key={`row-${index}`} className="border-t border-black/5 dark:border-white/10">
                      {row.map((cell, cellIndex) => (
                        <td key={`cell-${index}-${cellIndex}`} className="whitespace-nowrap px-2 py-1">
                          {cell}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
              {sheet.truncated || sheet.rows.length > 40 ? (
                <p className="border-t border-black/5 px-2 py-1.5 text-[11px] text-black/50 dark:border-white/10 dark:text-white/50">
                  Aperçu limité aux premières lignes.
                </p>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
