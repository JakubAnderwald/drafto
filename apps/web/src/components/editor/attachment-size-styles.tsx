import { useMemo } from "react";
import { buildFileBlockSizeCss, type AttachmentSizeInfo } from "@drafto/shared";
import { useTranslation } from "@/hooks/use-translation";

interface AttachmentSizeStylesProps {
  attachments: readonly AttachmentSizeInfo[];
}

/**
 * Writes each file's size after its name in BlockNote's file block
 * (PrimeTestLab 11035 S-04). The rules only set `content`, matched on the
 * block's stored URL; the label's look is in globals.css. The block schema
 * and stored content are untouched.
 */
export function AttachmentSizeStyles({ attachments }: Readonly<AttachmentSizeStylesProps>) {
  const { locale } = useTranslation();
  const css = useMemo(() => buildFileBlockSizeCss(attachments, locale), [attachments, locale]);
  if (!css) return null;
  return <style data-testid="attachment-size-styles">{css}</style>;
}
