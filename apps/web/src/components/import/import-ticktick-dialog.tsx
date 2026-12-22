"use client";

import { useCallback, useRef, useState } from "react";
import { contentFullMessage, type Translator } from "@drafto/shared";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { useTranslation } from "@/hooks/use-translation";
import { describeApiError } from "@/lib/i18n/api-error-copy";
import { describeImportError } from "@/lib/import/import-error";
import { parseTickTickCsv } from "@/lib/import/ticktick-parser";
import { handleAuthError } from "@/lib/handle-auth-error";
import type {
  TickTickGroup,
  TickTickImportBatchResult,
  TickTickItem,
} from "@/lib/import/ticktick-types";

interface ImportTickTickDialogProps {
  onClose: () => void;
  onComplete: (notebookId: string) => void;
}

type ImportStatus = "idle" | "parsing" | "importing" | "done" | "error";

const BATCH_SIZE = 20;

/**
 * What to show for one entry of a batch's `errors`, which the API writes in English as
 * `"<item title>": <reason>`.
 */
function describeItemError(error: string, items: TickTickItem[], i18n: Translator): string {
  const item = items.find(({ title }) => error.startsWith(`"${title}": `));
  const fallback = item
    ? i18n.t("import.itemFailed", { title: item.title })
    : i18n.t("import.unknownError");
  return describeApiError({ error }, fallback, i18n);
}

export function ImportTickTickDialog({ onClose, onComplete }: ImportTickTickDialogProps) {
  const i18n = useTranslation();
  const { t } = i18n;
  const [status, setStatus] = useState<ImportStatus>("idle");
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [progress, setProgress] = useState({ current: 0, total: 0 });
  const [errorMessage, setErrorMessage] = useState("");
  const [importedCount, setImportedCount] = useState(0);
  const [failedCount, setFailedCount] = useState(0);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleFileChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) setSelectedFile(file);
  }, []);

  const handleImport = useCallback(async () => {
    if (!selectedFile) return;

    setStatus("parsing");
    setErrorMessage("");

    let groups: TickTickGroup[];
    try {
      const text = await selectedFile.text();
      groups = parseTickTickCsv(text);
    } catch (err) {
      setStatus("error");
      setErrorMessage(describeImportError(err, t("import.csvParseFailed"), i18n));
      return;
    }

    const totalItems = groups.reduce((sum, group) => sum + group.items.length, 0);
    if (totalItems === 0) {
      setStatus("error");
      setErrorMessage(t("import.tickTickNoItems"));
      return;
    }

    setStatus("importing");
    setProgress({ current: 0, total: totalItems });

    let lastNotebookId: string | undefined;
    let totalImported = 0;
    let totalFailed = 0;
    const allErrors: string[] = [];
    // The content quota's notes-full message (ADR 0090), when it refused any item. Each
    // batch reports it; it is shown once, after the other errors.
    let quotaMessage: string | null = null;

    for (const group of groups) {
      let notebookId: string | undefined;
      const batches = chunk(group.items, BATCH_SIZE);

      for (const batch of batches) {
        try {
          const res = await fetch("/api/import/ticktick", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              notebookName: notebookId ? undefined : group.notebookName,
              notebookId,
              items: batch,
            }),
          });

          if (handleAuthError(res)) return;

          if (!res.ok) {
            const errBody: unknown = await res.json().catch(() => null);
            totalFailed += batch.length;
            allErrors.push(
              describeApiError(errBody, t("import.batchFailed", { status: res.status }), i18n),
            );
            continue;
          }

          const result: TickTickImportBatchResult = await res.json();
          notebookId = result.notebookId;
          lastNotebookId = result.notebookId;
          totalImported += result.notesImported;
          totalFailed += result.notesFailed;
          const batchQuotaMessage = result.contentQuotaExceeded
            ? (result.contentQuotaMessage ?? null)
            : null;
          allErrors.push(
            ...result.errors
              .filter((e) => e !== batchQuotaMessage)
              .map((e) => describeItemError(e, batch, i18n)),
          );
          // The quota refuses by size, so later (smaller) items may still fit: keep going.
          if (result.contentQuotaExceeded)
            quotaMessage = describeApiError(
              { error: batchQuotaMessage },
              contentFullMessage(null, null, i18n),
              i18n,
            );
        } catch (err) {
          totalFailed += batch.length;
          allErrors.push(describeImportError(err, t("transfer.networkError"), i18n));
        }

        setProgress((prev) => ({ ...prev, current: prev.current + batch.length }));
      }
    }

    if (quotaMessage) allErrors.push(quotaMessage);

    setImportedCount(totalImported);
    setFailedCount(totalFailed);
    setStatus("done");

    if (allErrors.length > 0) {
      setErrorMessage(t("import.completedWithErrors", { errors: allErrors.join("\n") }));
    }

    if (lastNotebookId) {
      onComplete(lastNotebookId);
    }
  }, [selectedFile, onComplete, i18n, t]);

  const statusText = (() => {
    switch (status) {
      case "parsing":
        return t("import.parsingFile");
      case "importing":
        return t("import.importingItem", {
          current: Math.min(progress.current + 1, progress.total),
          total: progress.total,
        });
      case "done":
        return failedCount > 0
          ? t("import.doneSome", { imported: importedCount, failed: failedCount })
          : t("import.doneAll", { count: importedCount });
      case "error":
        return t("import.failed");
      default:
        return null;
    }
  })();

  const isProcessing = status === "parsing" || status === "importing";

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm"
      data-testid="import-ticktick-dialog"
    >
      <div className="bg-bg mx-4 w-full max-w-md rounded-xl p-6 shadow-lg">
        <h2 className="text-fg mb-4 text-lg font-semibold">{t("import.tickTickTitle")}</h2>

        <div className="space-y-4">
          <p className="text-fg-muted text-sm">{t("import.tickTickIntro")}</p>

          <div>
            <label className="text-fg-muted mb-1 block text-sm font-medium">
              {t("import.csvFile")}
            </label>
            <input
              ref={fileInputRef}
              type="file"
              accept=".csv,text/csv"
              onChange={handleFileChange}
              disabled={isProcessing}
              className="text-fg file:bg-bg-muted file:text-fg file:border-border text-sm file:mr-3 file:cursor-pointer file:rounded-md file:border file:px-3 file:py-1.5 file:text-sm"
              data-testid="ticktick-file-input"
            />
          </div>

          {statusText && (
            <div className="flex items-center gap-2" data-testid="ticktick-import-status">
              {isProcessing && (
                <svg
                  className="text-primary-500 h-4 w-4 animate-spin"
                  viewBox="0 0 24 24"
                  fill="none"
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
              )}
              <span className="text-fg-muted text-sm">{statusText}</span>
              {status === "done" && failedCount > 0 && (
                <Badge variant="warning">{t("import.failedCount", { count: failedCount })}</Badge>
              )}
              {status === "done" && failedCount === 0 && (
                <Badge variant="success">{t("transfer.complete")}</Badge>
              )}
            </div>
          )}

          {errorMessage && (
            <p
              className="text-error text-sm whitespace-pre-line"
              data-testid="ticktick-import-error"
            >
              {errorMessage}
            </p>
          )}
        </div>

        <div className="mt-6 flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose} disabled={isProcessing}>
            {status === "done" ? t("common.close") : t("common.cancel")}
          </Button>
          {status !== "done" && (
            <Button
              onClick={handleImport}
              loading={isProcessing}
              disabled={!selectedFile || isProcessing}
              data-testid="start-ticktick-import-button"
            >
              {t("import.start")}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}
