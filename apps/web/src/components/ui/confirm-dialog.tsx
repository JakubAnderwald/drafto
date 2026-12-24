"use client";

import { forwardRef, type HTMLAttributes } from "react";
import { cn } from "@/lib/cn";
import { useTranslation } from "@/hooks/use-translation";
import { Button } from "@/components/ui/button";

export interface ConfirmDialogProps extends HTMLAttributes<HTMLDivElement> {
  title: string;
  confirmLabel?: string;
  cancelLabel?: string;
  onConfirm: () => void;
  onCancel: () => void;
  variant?: "danger" | "warning";
  error?: string | null;
  loading?: boolean;
  /** Keeps the confirm button disabled, e.g. until a type-to-confirm check passes. */
  confirmDisabled?: boolean;
}

export const ConfirmDialog = forwardRef<HTMLDivElement, ConfirmDialogProps>(function ConfirmDialog(
  {
    title,
    confirmLabel,
    cancelLabel,
    onConfirm,
    onCancel,
    variant = "danger",
    error,
    loading = false,
    confirmDisabled = false,
    className,
    children,
    ...props
  },
  ref,
) {
  const { t } = useTranslation();
  const confirmVariant = variant === "danger" ? "danger" : "primary";

  return (
    <div
      ref={ref}
      role="alertdialog"
      aria-label={title}
      className={cn("bg-bg rounded-lg p-3 shadow-lg", className)}
      {...props}
    >
      <p className="text-fg mb-2 text-xs font-medium">{title}</p>
      {children && <div className="text-fg-muted mb-2 text-xs">{children}</div>}
      {error && (
        <p className="text-error mb-2 text-xs" role="alert">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <Button
          size="sm"
          variant={confirmVariant}
          onClick={onConfirm}
          loading={loading}
          disabled={confirmDisabled}
        >
          {confirmLabel ?? t("common.confirm")}
        </Button>
        <Button size="sm" variant="secondary" onClick={onCancel}>
          {cancelLabel ?? t("common.cancel")}
        </Button>
      </div>
    </div>
  );
});
