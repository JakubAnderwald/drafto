import { Fragment, type ReactNode } from "react";
import type { NativeMessageKey } from "@drafto/shared/i18n/native";

import { useTranslation } from "@/hooks/use-translation";

interface MessageProps {
  id: NativeMessageKey;
  /** What to put in place of each `{placeholder}`. */
  values: Readonly<Record<string, ReactNode>>;
}

/** A text with elements inside it, e.g. a bold address, in any word order. Put it in a `Text`. */
export function Message({ id, values }: MessageProps) {
  const { template } = useTranslation();
  // Splitting on a capturing group keeps the placeholder names at the odd positions.
  const parts = template(id).split(/\{(\w+)\}/g);
  return parts.map((part, index) => (
    // The parts of a text never reorder, so the index identifies them.
    <Fragment key={index}>{index % 2 === 1 ? values[part] : part}</Fragment>
  ));
}
