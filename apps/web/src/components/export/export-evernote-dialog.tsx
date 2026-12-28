"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import * as Sentry from "@sentry/nextjs";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { useTranslation } from "@/hooks/use-translation";
import { describeApiError } from "@/lib/i18n/api-error-copy";
import { handleAuthError } from "@/lib/handle-auth-error";
import { downloadBlob, filenameFromContentDisposition } from "@/lib/export/download-blob";
import type { Translator } from "@drafto/shared";
import type { ExportNotebookListResponse, ExportNotebookSummary } from "@/lib/api/export-types";

interface ExportEvernoteDialogProps {
  onClose: () => void;
}

type DialogStatus = "loading" | "ready" | "exporting" | "done" | "error";

/** What to show for a request that never got an answer. The browser's own reason is English. */
function describeRequestError(err: unknown, i18n: Translator): string {
  const body = err instanceof Error ? { error: err.message } : null;
  return describeApiError(body, i18n.t("transfer.networkError"), i18n);
}

export function ExportEvernoteDialog({ onClose }: ExportEvernoteDialogProps) {
  const i18n = useTranslation();
  const { t } = i18n;
  const [status, setStatus] = useState<DialogStatus>("loading");
  const [notebooks, setNotebooks] = useState<ExportNotebookSummary[]>([]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [errorMessage, setErrorMessage] = useState("");

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const res = await fetch("/api/export/evernote", { method: "GET" });
        if (handleAuthError(res)) return;
        if (!res.ok) {
          if (!cancelled) {
            setStatus("error");
            setErrorMessage(t("export.loadNotebooksFailed"));
          }
          return;
        }
        const body = (await res.json()) as ExportNotebookListResponse;
        if (cancelled) return;
        setNotebooks(body.notebooks);
        // Pre-select notebooks that have at least one note so the user can
        // export with a single click in the common case.
        setSelectedIds(new Set(body.notebooks.filter((n) => n.noteCount > 0).map((n) => n.id)));
        setStatus("ready");
      } catch (err) {
        Sentry.captureException(err, { tags: { feature: "export-evernote", op: "load" } });
        if (!cancelled) {
          setStatus("error");
          setErrorMessage(describeRequestError(err, i18n));
        }
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [i18n, t]);

  const toggle = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const selectAll = useCallback(() => {
    setSelectedIds(new Set(notebooks.map((n) => n.id)));
  }, [notebooks]);

  const deselectAll = useCallback(() => {
    setSelectedIds(new Set());
  }, []);

  const handleExport = useCallback(async () => {
    if (selectedIds.size === 0) return;
    setStatus("exporting");
    setErrorMessage("");
    try {
      const res = await fetch("/api/export/evernote", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ notebookIds: Array.from(selectedIds) }),
      });
      if (handleAuthError(res)) return;
      if (!res.ok) {
        const text = await res.text();
        let body: unknown = null;
        try {
          body = JSON.parse(text);
        } catch {
          // Non-JSON error body — keep the default status-based message.
        }
        setStatus("error");
        setErrorMessage(describeApiError(body, t("export.failed", { status: res.status }), i18n));
        return;
      }
      const filename =
        filenameFromContentDisposition(res.headers.get("Content-Disposition")) ??
        defaultFilename(selectedIds, notebooks);
      const blob = await res.blob();
      downloadBlob(blob, filename);
      setStatus("done");
    } catch (err) {
      Sentry.captureException(err, { tags: { feature: "export-evernote", op: "export" } });
      setStatus("error");
      setErrorMessage(describeRequestError(err, i18n));
    }
  }, [selectedIds, notebooks, i18n, t]);

  const totalSelectedNotes = useMemo(
    () => notebooks.filter((n) => selectedIds.has(n.id)).reduce((sum, n) => sum + n.noteCount, 0),
    [notebooks, selectedIds],
  );

  const isProcessing = status === "loading" || status === "exporting";

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm"
      data-testid="export-dialog"
    >
      <div className="bg-bg mx-4 w-full max-w-md rounded-xl p-6 shadow-lg">
        <h2 className="text-fg mb-4 text-lg font-semibold">{t("export.evernoteTitle")}</h2>

        {status === "loading" && (
          <p className="text-fg-muted text-sm" data-testid="export-loading">
            {t("export.loadingNotebooks")}
          </p>
        )}

        {status !== "loading" && (
          <>
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div className="flex gap-2">
                <Button
                  size="sm"
                  variant="ghost"
                  className="whitespace-nowrap"
                  onClick={selectAll}
                  disabled={isProcessing || notebooks.length === 0}
                  data-testid="export-select-all"
                >
                  {t("export.selectAll")}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  className="whitespace-nowrap"
                  onClick={deselectAll}
                  disabled={isProcessing || selectedIds.size === 0}
                  data-testid="export-deselect-all"
                >
                  {t("export.deselectAll")}
                </Button>
              </div>
              <span className="text-fg-muted text-xs" data-testid="export-counts">
                {t("export.notebookCount", { count: selectedIds.size })} ·{" "}
                {t("notebooks.noteCount", { count: totalSelectedNotes })}
              </span>
            </div>

            <div
              className="border-border max-h-72 overflow-y-auto rounded-md border"
              data-testid="export-notebook-list"
            >
              {notebooks.length === 0 ? (
                <p className="text-fg-muted p-3 text-sm">{t("export.noNotebooks")}</p>
              ) : (
                <ul>
                  {notebooks.map((nb) => (
                    <li
                      key={nb.id}
                      className="border-border hover:bg-bg-muted border-b last:border-b-0"
                    >
                      <label className="flex cursor-pointer items-center gap-2 px-3 py-2">
                        <input
                          type="checkbox"
                          checked={selectedIds.has(nb.id)}
                          onChange={() => toggle(nb.id)}
                          disabled={isProcessing}
                          data-testid={`export-checkbox-${nb.id}`}
                          aria-label={nb.name}
                          className="accent-primary-600"
                        />
                        <span className="text-fg flex-1 truncate text-sm">{nb.name}</span>
                        <span className="text-fg-muted text-xs" aria-hidden="true">
                          {nb.noteCount}
                        </span>
                      </label>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            {status === "exporting" && (
              <div className="mt-3 flex items-center gap-2" data-testid="export-status">
                <svg
                  className="text-primary-500 h-4 w-4 animate-spin"
                  viewBox="0 0 24 24"
                  fill="none"
                  aria-hidden="true"
                >
                  <circle
                    className="opacity-25"
                    cx="12"
                    cy="12"
                    r="10"
                    stroke="currentColor"
                    strokeWidth="4"
                  />
                  <path
                    className="opacity-75"
                    fill="currentColor"
                    d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
                  />
                </svg>
                <span className="text-fg-muted text-sm">{t("export.building")}</span>
              </div>
            )}

            {status === "done" && (
              <div className="mt-3 flex items-center gap-2" data-testid="export-status">
                <Badge variant="success">{t("transfer.complete")}</Badge>
                <span className="text-fg-muted text-sm">
                  {selectedIds.size > 1 ? t("export.zipDownloaded") : t("export.enexDownloaded")}
                </span>
              </div>
            )}

            {errorMessage && (
              <p className="text-error mt-3 text-sm" data-testid="export-error">
                {errorMessage}
              </p>
            )}
          </>
        )}

        <div className="mt-6 flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose} disabled={status === "exporting"}>
            {status === "done" ? t("common.close") : t("common.cancel")}
          </Button>
          {status !== "done" && (
            <Button
              onClick={handleExport}
              loading={status === "exporting"}
              disabled={selectedIds.size === 0 || isProcessing}
              data-testid="export-start-button"
            >
              {t("export.start")}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

function defaultFilename(selected: Set<string>, notebooks: ExportNotebookSummary[]): string {
  if (selected.size === 1) {
    const id = Array.from(selected)[0];
    const nb = notebooks.find((n) => n.id === id);
    if (nb) {
      // Bounded input + single-char replace + split/join collapse — avoids the
      // greedy-quantifier regex pattern that SonarCloud's S5852 heuristic trips on.
      const safe = nb.name
        .slice(0, 200)
        .replaceAll(/[^A-Za-z0-9._-]/g, "-")
        .split("-")
        .filter(Boolean)
        .join("-");
      return `${safe || "drafto-export"}.enex`;
    }
  }
  // Multi-notebook exports ship as a zip (one .enex per notebook) because
  // Evernote's ENEX format is single-notebook on import. The server sets
  // Content-Disposition; this is only the fallback when that header is
  // missing.
  return `drafto-export-${new Date().toISOString().slice(0, 10)}.zip`;
}
