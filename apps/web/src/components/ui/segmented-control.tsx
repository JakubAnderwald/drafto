"use client";

import { cn } from "@/lib/cn";

export interface SegmentedControlOption<Value extends string> {
  value: Value;
  label: string;
}

export interface SegmentedControlProps<Value extends string> {
  /** The group's accessible name. */
  label: string;
  /** Shared by the radio inputs, unique on the page. */
  name: string;
  options: readonly SegmentedControlOption<Value>[];
  value: Value;
  onChange: (value: Value) => void;
  className?: string;
}

/** A row of mutually exclusive choices, all visible at once. Native radios, so arrow keys work. */
export function SegmentedControl<Value extends string>({
  label,
  name,
  options,
  value,
  onChange,
  className,
}: Readonly<SegmentedControlProps<Value>>) {
  return (
    <fieldset className={cn("bg-bg-muted flex flex-wrap gap-1 rounded-lg p-1", className)}>
      <legend className="sr-only">{label}</legend>
      {options.map((option) => (
        <label
          key={option.value}
          className={cn(
            "has-focus-visible:ring-primary-500 flex-1 cursor-pointer rounded-md px-3 py-1.5 text-center text-sm font-medium whitespace-nowrap transition-colors duration-[var(--transition-fast)] has-focus-visible:ring-2",
            option.value === value ? "bg-bg text-fg shadow-sm" : "text-fg-muted hover:text-fg",
          )}
        >
          <input
            type="radio"
            name={name}
            value={option.value}
            checked={option.value === value}
            onChange={() => onChange(option.value)}
            className="sr-only"
          />
          {option.label}
        </label>
      ))}
    </fieldset>
  );
}
