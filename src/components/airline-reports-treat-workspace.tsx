"use client";

import { useMemo, useState } from "react";

type SheetPreview = {
  columns: string[];
  rows: string[][];
  truncated: boolean;
};

type TreatPreview = {
  preview: true;
  source: string;
  kind: string;
  kindLabel: string;
  filename: string;
  rawRowCount?: number;
  passengerCount?: number;
  activeCount?: number;
  voidedRemoved?: number;
  totalAmountDue?: number;
  warnings?: string[];
  sheet?: SheetPreview;
  ethAirCongo?: {
    rawRowCount: number;
    skippedRows: number;
    airCongo: { passengerCount: number; totalNetFare: number };
    ethiopian: { passengerCount: number; totalNetFare: number };
    warnings: string[];
  };
  message?: string;
};

function money(value: number) {
  return value.toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function AirlineReportsTreatWorkspace() {
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState<"preview" | "download" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<TreatPreview | null>(null);

  const fileLabel = useMemo(() => {
    if (!file) return null;
    return `${file.name} · ${(file.size / 1024).toFixed(1)} Ko`;
  }, [file]);

  async function run(mode: "preview" | "download") {
    if (!file) {
      setError("Choisissez d’abord un fichier CSV / Excel compagnie.");
      return;
    }
    setBusy(mode);
    setError(null);
    try {
      const body = new FormData();
      body.set("file", file);
      if (mode === "preview") body.set("preview", "1");

      const response = await fetch("/api/sales/airline-reports/treat", {
        method: "POST",
        body,
      });

      if (mode === "download") {
        if (!response.ok) {
          const payload = await response.json().catch(() => null) as { error?: string } | null;
          throw new Error(payload?.error ?? `Échec téléchargement (${response.status}).`);
        }
        const blob = await response.blob();
        const disposition = response.headers.get("Content-Disposition") ?? "";
        const match = disposition.match(/filename="?([^"]+)"?/i);
        const filename = match?.[1] ?? "rapport-compagnie-traite.csv";
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = filename;
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        URL.revokeObjectURL(url);
        return;
      }

      const payload = await response.json().catch(() => null) as {
        error?: string;
        data?: TreatPreview;
      } | null;
      if (!response.ok || !payload?.data) {
        throw new Error(payload?.error ?? `Échec aperçu (${response.status}).`);
      }
      setPreview(payload.data);
    } catch (err) {
      setPreview(null);
      setError(err instanceof Error ? err.message : "Traitement impossible.");
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="space-y-4 rounded-xl border border-black/10 bg-white p-4 dark:border-white/10 dark:bg-zinc-900">
      <div>
        <h2 className="text-lg font-semibold">Traitement rapports compagnies</h2>
        <p className="mt-1 text-sm text-black/60 dark:text-white/60">
          Importez un export ventes billets CAA (CSV/Excel). L’outil nettoie les VOID, regroupe les frais
          par passager et extrait un CSV traité — sans écrire dans la base. Air Congo / Ethiopian :
          aperçu du découpage dans cette première version.
        </p>
      </div>

      <label className="block space-y-2 text-sm">
        <span className="font-medium">Fichier compagnie</span>
        <input
          type="file"
          accept=".csv,.txt,.tsv,.tab,.xlsx,.xls,.xlsm,.xlsb,.ods"
          onChange={(event) => {
            setFile(event.target.files?.[0] ?? null);
            setPreview(null);
            setError(null);
          }}
          className="block w-full rounded-lg border border-black/15 bg-transparent px-3 py-2 file:mr-3 file:rounded-md file:border-0 file:bg-black file:px-3 file:py-1.5 file:text-sm file:font-medium file:text-white dark:border-white/20 dark:file:bg-white dark:file:text-black"
        />
        {fileLabel ? <span className="text-xs text-black/55 dark:text-white/55">{fileLabel}</span> : null}
      </label>

      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          disabled={!file || busy !== null}
          onClick={() => void run("preview")}
          className="rounded-lg bg-black px-4 py-2 text-sm font-semibold text-white disabled:opacity-50 dark:bg-white dark:text-black"
        >
          {busy === "preview" ? "Analyse…" : "Aperçu"}
        </button>
        <button
          type="button"
          disabled={!file || busy !== null}
          onClick={() => void run("download")}
          className="rounded-lg border border-black/15 px-4 py-2 text-sm font-semibold disabled:opacity-50 dark:border-white/20"
        >
          {busy === "download" ? "Export…" : "Télécharger CSV traité"}
        </button>
      </div>

      {error ? (
        <p className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-800 dark:bg-rose-950/40 dark:text-rose-200">
          {error}
        </p>
      ) : null}

      {preview ? (
        <div className="space-y-3 rounded-lg border border-black/10 p-3 dark:border-white/10">
          <p className="text-sm">
            <span className="font-semibold">{preview.filename}</span>
            {" · "}
            {preview.kindLabel}
            {" · source "}
            <span className="font-semibold uppercase">{preview.source}</span>
          </p>

          {preview.message ? (
            <p className="text-sm text-amber-800 dark:text-amber-200">{preview.message}</p>
          ) : null}

          {preview.ethAirCongo ? (
            <div className="grid gap-2 text-sm sm:grid-cols-3">
              <p>Lignes brutes : <strong>{preview.ethAirCongo.rawRowCount}</strong></p>
              <p>
                Air Congo : <strong>{preview.ethAirCongo.airCongo.passengerCount}</strong> passagers ·{" "}
                {money(preview.ethAirCongo.airCongo.totalNetFare)} USD
              </p>
              <p>
                Ethiopian : <strong>{preview.ethAirCongo.ethiopian.passengerCount}</strong> passagers ·{" "}
                {money(preview.ethAirCongo.ethiopian.totalNetFare)} USD
              </p>
            </div>
          ) : (
            <div className="grid gap-2 text-sm sm:grid-cols-4">
              <p>Lignes brutes : <strong>{preview.rawRowCount ?? 0}</strong></p>
              <p>Passagers : <strong>{preview.passengerCount ?? 0}</strong></p>
              <p>Actifs (dus) : <strong>{preview.activeCount ?? 0}</strong></p>
              <p>
                Total dû : <strong>{money(preview.totalAmountDue ?? 0)} USD</strong>
                {preview.voidedRemoved ? ` · void retirés ${preview.voidedRemoved}` : ""}
              </p>
            </div>
          )}

          {preview.warnings && preview.warnings.length > 0 ? (
            <ul className="list-disc space-y-1 pl-5 text-xs text-black/60 dark:text-white/60">
              {preview.warnings.slice(0, 8).map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          ) : null}

          {preview.sheet && preview.sheet.rows.length > 0 ? (
            <div className="overflow-auto rounded-lg border border-black/10 dark:border-white/10">
              <table className="min-w-full text-left text-xs">
                <thead className="bg-black/5 dark:bg-white/5">
                  <tr>
                    {preview.sheet.columns.map((column) => (
                      <th key={column} className="whitespace-nowrap px-2 py-1.5 font-semibold">
                        {column}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {preview.sheet.rows.slice(0, 40).map((row, index) => (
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
              {preview.sheet.truncated || preview.sheet.rows.length > 40 ? (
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
