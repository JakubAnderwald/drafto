"use client";

import { Fragment, type ReactNode } from "react";
import type { MessageKey, MessageParam } from "@drafto/shared";
import { useTranslation } from "@/hooks/use-translation";

export interface MessageProps<Key extends MessageKey> {
  id: Key;
  /** What to put in place of each `{placeholder}`. */
  values: Record<MessageParam<Key>, ReactNode>;
}

/** A text with elements inside it, e.g. a bold address or a link, in any word order. */
export function Message<Key extends MessageKey>({ id, values }: Readonly<MessageProps<Key>>) {
  const { template } = useTranslation();
  const elements: Readonly<Record<string, ReactNode>> = values;
  // Splitting on a capturing group keeps the placeholder names at the odd positions.
  const parts = template(id).split(/\{(\w+)\}/g);
  return parts.map((part, index) => (
    // The parts of a text never reorder, so the index identifies them.
    <Fragment key={index}>{index % 2 === 1 ? elements[part] : part}</Fragment>
  ));
}
