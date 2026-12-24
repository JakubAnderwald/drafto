"use client";

import { useRef, useState } from "react";
import { outlineEntry, type OutlineEntry } from "@/components/legal/document-outline";
import { LegalLinks } from "@/components/legal/legal-links";
import { NumberedSection } from "@/components/legal/numbered-section";
import { TableOfContents } from "@/components/legal/table-of-contents";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardHeader, CardBody, CardFooter } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import {
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { IconButton } from "@/components/ui/icon-button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PasswordInput } from "@/components/ui/password-input";
import { ProgressBar } from "@/components/ui/progress-bar";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Skeleton } from "@/components/ui/skeleton";
import { LanguageSwitcher } from "@/components/i18n/language-switcher";
import { ThemeToggle } from "@/components/ui/theme-toggle";

/* ── Prop interfaces ──────────────────────────────────────── */

interface SectionProps {
  title: string;
  children: React.ReactNode;
}

interface SwatchProps {
  name: string;
  cssVar: string;
  hex?: string;
}

interface ColorScaleShade {
  shade: string;
  hex: string;
}

interface ColorScaleProps {
  label: string;
  prefix: string;
  shades: readonly ColorScaleShade[];
}

/* ── Demos ────────────────────────────────────────────────── */

const SEGMENTED_OPTIONS = [
  { value: "first", label: "First" },
  { value: "second", label: "Second" },
  { value: "third", label: "Third" },
] as const;

function SegmentedControlDemo() {
  const [value, setValue] = useState<(typeof SEGMENTED_OPTIONS)[number]["value"]>("first");
  return (
    <SegmentedControl
      className="max-w-sm"
      label="Example choice"
      name="segmented-demo"
      options={SEGMENTED_OPTIONS}
      value={value}
      onChange={setValue}
    />
  );
}

/* ── Token data ───────────────────────────────────────────── */

const PRIMARY_SHADES: readonly ColorScaleShade[] = [
  { shade: "50", hex: "#EDE8FF" },
  { shade: "100", hex: "#DBD1FF" },
  { shade: "200", hex: "#B8A4FF" },
  { shade: "300", hex: "#9478FF" },
  { shade: "400", hex: "#6B4CFF" },
  { shade: "500", hex: "#4A35E0" },
  { shade: "600", hex: "#3525CD" },
  { shade: "700", hex: "#2819A8" },
  { shade: "800", hex: "#1E1283" },
  { shade: "900", hex: "#150D5E" },
];

const SECONDARY_SHADES: readonly ColorScaleShade[] = [
  { shade: "50", hex: "#FFF4E0" },
  { shade: "100", hex: "#FFE4B3" },
  { shade: "200", hex: "#FFD180" },
  { shade: "300", hex: "#FFBE4D" },
  { shade: "400", hex: "#FFAB1A" },
  { shade: "500", hex: "#CC8400" },
  { shade: "600", hex: "#855300" },
];

const TERTIARY_SHADES: readonly ColorScaleShade[] = [
  { shade: "50", hex: "#E0F5EE" },
  { shade: "100", hex: "#B3E8D6" },
  { shade: "200", hex: "#80DBBD" },
  { shade: "300", hex: "#4DCEA5" },
  { shade: "400", hex: "#1EA866" },
  { shade: "500", hex: "#007A4D" },
  { shade: "600", hex: "#005338" },
];

const NEUTRAL_SHADES: readonly ColorScaleShade[] = [
  { shade: "50", hex: "#FFF8F5" },
  { shade: "100", hex: "#FCF2EB" },
  { shade: "200", hex: "#F4E9E0" },
  { shade: "300", hex: "#EAE1DA" },
  { shade: "400", hex: "#9C9590" },
  { shade: "500", hex: "#6B6360" },
  { shade: "600", hex: "#4E4940" },
  { shade: "700", hex: "#382F28" },
  { shade: "800", hex: "#251F1B" },
  { shade: "900", hex: "#1F1B17" },
];

const SEMANTIC_SWATCHES = [
  { name: "Background", cssVar: "--bg" },
  { name: "Background Subtle", cssVar: "--bg-subtle" },
  { name: "Background Muted", cssVar: "--bg-muted" },
  { name: "Foreground", cssVar: "--fg" },
  { name: "Foreground Muted", cssVar: "--fg-muted" },
  { name: "Foreground Subtle", cssVar: "--fg-subtle" },
  { name: "Border", cssVar: "--border" },
  { name: "Border Strong", cssVar: "--border-strong" },
  { name: "Ring / Focus", cssVar: "--ring" },
  { name: "Sidebar BG", cssVar: "--sidebar-bg" },
  { name: "Sidebar Hover", cssVar: "--sidebar-hover" },
  { name: "Sidebar Active", cssVar: "--sidebar-active" },
  { name: "Accent Subtle BG", cssVar: "--accent-subtle-bg" },
  { name: "Accent Subtle Text", cssVar: "--accent-subtle-text" },
] as const;

const SURFACE_SWATCHES = [
  { name: "Surface Lowest", cssVar: "--surface-lowest" },
  { name: "Background (bg)", cssVar: "--bg" },
  { name: "Background Subtle", cssVar: "--bg-subtle" },
  { name: "Background Muted", cssVar: "--bg-muted" },
  { name: "Surface High", cssVar: "--surface-high" },
  { name: "Surface Highest", cssVar: "--surface-highest" },
] as const;

const STATUS_TOKENS = [
  { name: "Success", bg: "--success-bg", text: "--success-text" },
  { name: "Warning", bg: "--warning-bg", text: "--warning-text" },
  { name: "Error", bg: "--error-bg", text: "--error-text" },
] as const;

const SHADOW_SIZES = ["xs", "sm", "md", "lg"] as const;

const RADIUS_TOKENS = [
  { token: "sm", value: "0.375rem" },
  { token: "md", value: "0.5rem" },
  { token: "lg", value: "0.75rem" },
  { token: "xl", value: "1rem" },
  { token: "full", value: "9999px" },
] as const;

const DOCUMENT_OUTLINE = [
  { id: "sample-text", title: "Text and lists" },
  { id: "sample-table", title: "Tables" },
] as const satisfies readonly OutlineEntry[];

/* ── Helper components ────────────────────────────────────── */

function Section({ title, children }: SectionProps) {
  return (
    <section className="mb-16">
      <h2 className="text-fg mb-6 pb-2 text-xl font-semibold tracking-tight">{title}</h2>
      {children}
    </section>
  );
}

function Swatch({ name, cssVar, hex }: SwatchProps) {
  return (
    <div className="flex items-center gap-3">
      <div
        className="border-outline-variant h-10 w-10 rounded-lg border shadow-xs"
        style={{ backgroundColor: `var(${cssVar})` }}
      />
      <div>
        <p className="text-sm font-medium">{name}</p>
        <p className="text-fg-muted font-mono text-xs">
          {cssVar}
          {hex ? ` (${hex})` : ""}
        </p>
      </div>
    </div>
  );
}

function ColorScale({ label, prefix, shades }: ColorScaleProps) {
  return (
    <div>
      <p className="mb-2 text-sm font-medium">{label}</p>
      <div className="flex gap-1">
        {shades.map((s) => (
          <div key={s.shade} className="text-center">
            <div
              className="border-outline-variant h-10 w-12 rounded-md border"
              style={{
                backgroundColor: `var(--color-${prefix}-${s.shade})`,
              }}
            />
            <p className="text-fg-muted mt-1 font-mono text-[10px]">{s.shade}</p>
          </div>
        ))}
      </div>
    </div>
  );
}

/* ── Page ─────────────────────────────────────────────────── */

export default function DesignSystemPage() {
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const dropdownTriggerRef = useRef<HTMLButtonElement>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [typedConfirmOpen, setTypedConfirmOpen] = useState(false);
  const [typedConfirmation, setTypedConfirmation] = useState("");
  const [alertDismissed, setAlertDismissed] = useState(false);
  const [alertRetries, setAlertRetries] = useState(0);

  const closeTypedConfirm = () => {
    setTypedConfirmOpen(false);
    setTypedConfirmation("");
  };

  return (
    <div className="space-y-4">
      {/* Theme toggle */}
      <div className="flex items-center justify-end gap-2">
        <span className="text-fg-muted text-sm">Toggle theme:</span>
        <ThemeToggle />
      </div>

      {/* ── Color Tokens ─────────────────────────────────── */}
      <Section title="Color Scales">
        <div className="space-y-6">
          <ColorScale label="Primary (Indigo)" prefix="primary" shades={PRIMARY_SHADES} />
          <ColorScale label="Secondary (Amber)" prefix="secondary" shades={SECONDARY_SHADES} />
          <ColorScale label="Tertiary (Teal)" prefix="tertiary" shades={TERTIARY_SHADES} />
          <ColorScale label="Neutral (Stone)" prefix="neutral" shades={NEUTRAL_SHADES} />
        </div>
      </Section>

      <Section title="Semantic Surfaces">
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
          {SEMANTIC_SWATCHES.map((swatch) => (
            <Swatch key={swatch.cssVar} name={swatch.name} cssVar={swatch.cssVar} />
          ))}
        </div>
      </Section>

      {/* ── Surface Architecture ──────────────────────────── */}
      <Section title="Surface Architecture">
        <p className="text-fg-muted mb-4 text-sm">
          Surface tiers define elevation through tonal shifts rather than shadows or borders.
        </p>
        <div className="flex flex-wrap gap-4">
          {SURFACE_SWATCHES.map((swatch) => (
            <div key={swatch.cssVar} className="text-center">
              <div
                className="border-outline-variant h-16 w-24 rounded-lg border"
                style={{ backgroundColor: `var(${swatch.cssVar})` }}
              />
              <p className="text-fg-muted mt-2 font-mono text-[10px]">{swatch.name}</p>
            </div>
          ))}
        </div>
      </Section>

      {/* ── Glass Effects ─────────────────────────────────── */}
      <Section title="Glass Effects">
        <p className="text-fg-muted mb-4 text-sm">
          Frosted glass panels use semi-transparent backgrounds with backdrop-blur.
        </p>
        <div className="from-primary-100 to-secondary-100 relative h-48 overflow-hidden rounded-xl bg-gradient-to-br p-6">
          <div className="bg-primary-400 absolute top-4 left-8 h-20 w-20 rounded-full opacity-40" />
          <div className="bg-secondary-400 absolute right-12 bottom-6 h-16 w-16 rounded-full opacity-40" />
          <div
            className="border-outline-variant relative rounded-lg border p-4"
            style={{
              backgroundColor: "var(--glass-bg)",
              backdropFilter: "blur(var(--glass-blur))",
              WebkitBackdropFilter: "blur(var(--glass-blur))",
            }}
          >
            <p className="text-sm font-medium">Glass panel</p>
            <p className="text-fg-muted text-xs">
              Uses <code>--glass-bg</code> and <code>--glass-blur</code> tokens
            </p>
          </div>
        </div>
      </Section>

      <Section title="Status Colors">
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
          {STATUS_TOKENS.map((s) => (
            <div
              key={s.name}
              className="border-outline-variant flex items-center gap-3 rounded-lg border p-3"
              style={{ backgroundColor: `var(${s.bg})` }}
            >
              <span className="text-sm font-medium" style={{ color: `var(${s.text})` }}>
                {s.name}
              </span>
            </div>
          ))}
        </div>
      </Section>

      {/* ── Typography ───────────────────────────────────── */}
      <Section title="Typography">
        <div className="space-y-4">
          <div>
            <p className="text-fg-muted mb-1 font-mono text-xs">font-sans (Geist Sans)</p>
            <p className="text-4xl font-bold">Heading 1 — The quick brown fox</p>
            <p className="text-2xl font-semibold">Heading 2 — The quick brown fox</p>
            <p className="text-xl font-semibold">Heading 3 — The quick brown fox</p>
            <p className="text-lg font-medium">Heading 4 — The quick brown fox</p>
            <p className="text-base">Body — The quick brown fox jumps over the lazy dog.</p>
            <p className="text-fg-muted text-sm">
              Small / Muted — The quick brown fox jumps over the lazy dog.
            </p>
            <p className="text-fg-subtle text-xs">
              Extra Small / Subtle — The quick brown fox jumps over the lazy dog.
            </p>
          </div>
          <div>
            <p className="text-fg-muted mb-1 font-mono text-xs">font-mono (Geist Mono)</p>
            <p className="font-mono text-sm">const greeting = &quot;Hello, Drafto!&quot;;</p>
          </div>
        </div>
      </Section>

      {/* ── Long-form documents ───────────────────────────── */}
      <Section title="Document Prose">
        <div className="max-w-2xl">
          <p className="text-fg-muted mb-4 font-mono text-xs">
            TableOfContents · .doc-prose · NumberedSection · Card callout · .doc-link · .ui-link
          </p>
          <TableOfContents entries={DOCUMENT_OUTLINE} />
          <div className="doc-prose mt-10">
            <NumberedSection {...outlineEntry(DOCUMENT_OUTLINE, "sample-text")}>
              <h3>Section subheading</h3>
              <p>
                Body copy for policies and help pages, with <strong>emphasis</strong> and an{" "}
                <a href="#sample-table">inline link</a>.
              </p>
              <h4>Minor heading</h4>
              <ul>
                <li>A bulleted list item</li>
                <li>Another list item</li>
              </ul>
              <ol>
                <li>A numbered step</li>
                <li>Another step</li>
              </ol>
              <Card className="text-fg my-6">
                <CardBody className="px-6 py-5">
                  <p>A callout built from Card, for statements that need to stand out.</p>
                </CardBody>
              </Card>
            </NumberedSection>
            <NumberedSection {...outlineEntry(DOCUMENT_OUTLINE, "sample-table")}>
              <div className="bg-surface-lowest my-6 overflow-x-auto rounded-lg shadow-sm">
                <table role="table">
                  <thead role="rowgroup">
                    <tr role="row">
                      <th role="columnheader">Service</th>
                      <th role="columnheader">Purpose</th>
                    </tr>
                  </thead>
                  <tbody role="rowgroup">
                    <tr role="row">
                      <td role="cell" data-label="Service">
                        Example
                      </td>
                      <td role="cell" data-label="Purpose">
                        Table cells stack into cards on phones
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </NumberedSection>
          </div>
          <p className="text-fg-muted mt-8 text-sm">
            Outside <code>.doc-prose</code>, give a link the same look with{" "}
            <a href="#sample-text" className="doc-link">
              .doc-link
            </a>
            .
          </p>
          <p className="text-fg-muted mt-2 text-sm">
            For a link that sets its own underline (the auth and admin pages), use{" "}
            <a href="#sample-text" className="ui-link hover:underline">
              .ui-link
            </a>
            : colour only, lighter in dark mode.
          </p>
        </div>
      </Section>

      {/* ── Signed-out pages ──────────────────────────────── */}
      <Section title="Signed-out Pages">
        <p className="text-fg-muted mb-4 font-mono text-xs">
          .brand-backdrop · .brand-wordmark · LegalLinks (landing page and auth pages) ·
          LanguageSwitcher (every signed-out page, top right)
        </p>
        <div className="brand-backdrop rounded-lg px-6 py-10 text-center">
          <p className="brand-wordmark text-3xl font-bold tracking-tight">Drafto</p>
          <p className="text-fg-muted mt-1 text-sm">Your notes, beautifully organized</p>
          <LegalLinks className="text-fg-muted mt-4 text-xs" />
          <div className="mt-4">
            <LanguageSwitcher />
          </div>
        </div>
      </Section>

      {/* ── Shadows ──────────────────────────────────────── */}
      <Section title="Shadows">
        <div className="flex flex-wrap gap-6">
          {SHADOW_SIZES.map((s) => (
            <div
              key={s}
              className="border-outline-variant bg-bg flex h-20 w-32 items-center justify-center rounded-lg border"
              style={{ boxShadow: `var(--shadow-${s})` }}
            >
              <span className="text-fg-muted font-mono text-xs">shadow-{s}</span>
            </div>
          ))}
        </div>
      </Section>

      {/* ── Radius ───────────────────────────────────────── */}
      <Section title="Border Radius">
        <div className="flex flex-wrap gap-6">
          {RADIUS_TOKENS.map((r) => (
            <div key={r.token} className="text-center">
              <div
                className="border-primary-500 bg-primary-100 mx-auto h-16 w-16 border-2"
                style={{ borderRadius: `var(--radius-${r.token})` }}
              />
              <p className="text-fg-muted mt-2 font-mono text-xs">
                {r.token} ({r.value})
              </p>
            </div>
          ))}
        </div>
      </Section>

      {/* ── Components ───────────────────────────────────── */}
      <Section title="Button">
        <div className="space-y-4">
          <div>
            <p className="text-fg-muted mb-2 text-sm">Variants</p>
            <div className="flex flex-wrap gap-3">
              <Button variant="primary">Primary</Button>
              <Button variant="secondary">Secondary</Button>
              <Button variant="ghost">Ghost</Button>
              <Button variant="danger">Danger</Button>
              <Button variant="success">Success</Button>
            </div>
          </div>
          <div>
            <p className="text-fg-muted mb-2 text-sm">Sizes</p>
            <div className="flex flex-wrap items-center gap-3">
              <Button size="sm">Small</Button>
              <Button size="md">Medium</Button>
              <Button size="lg">Large</Button>
            </div>
          </div>
          <div>
            <p className="text-fg-muted mb-2 text-sm">States</p>
            <div className="flex flex-wrap items-center gap-3">
              <Button loading>Loading</Button>
              <Button disabled>Disabled</Button>
            </div>
          </div>
        </div>
      </Section>

      <Section title="IconButton">
        <div className="space-y-4">
          <div>
            <p className="text-fg-muted mb-2 text-sm">Variants &amp; Sizes</p>
            <div className="flex flex-wrap items-center gap-3">
              <IconButton aria-label="Ghost small" size="sm" variant="ghost">
                <PencilIcon />
              </IconButton>
              <IconButton aria-label="Ghost medium" size="md" variant="ghost">
                <PencilIcon />
              </IconButton>
              <IconButton aria-label="Ghost large" size="lg" variant="ghost">
                <PencilIcon />
              </IconButton>
              <IconButton aria-label="Danger" variant="danger">
                <TrashIcon />
              </IconButton>
            </div>
          </div>
        </div>
      </Section>

      <Section title="Input & Label">
        <div className="max-w-sm space-y-4">
          <div>
            <Label htmlFor="demo-sm">Small input</Label>
            <Input id="demo-sm" inputSize="sm" placeholder="Small..." />
          </div>
          <div>
            <Label htmlFor="demo-md" required>
              Medium input (required)
            </Label>
            <Input id="demo-md" inputSize="md" placeholder="Medium..." />
          </div>
          <div>
            <Label htmlFor="demo-lg">Large input</Label>
            <Input id="demo-lg" inputSize="lg" placeholder="Large..." />
          </div>
          <div>
            <Label htmlFor="demo-err">Error state</Label>
            <Input id="demo-err" error placeholder="Something went wrong..." />
          </div>
        </div>
      </Section>

      <Section title="PasswordInput">
        <div className="max-w-sm space-y-4">
          <div>
            <Label htmlFor="demo-password">Default (hidden until toggled)</Label>
            <PasswordInput
              id="demo-password"
              autoComplete="off"
              placeholder="Min. 6 characters"
              defaultValue="hunter2-demo"
              wrapperClassName="mt-1"
            />
          </div>
          <div>
            <Label htmlFor="demo-password-err">Error state</Label>
            <PasswordInput
              id="demo-password-err"
              autoComplete="off"
              error
              placeholder="Passwords do not match"
              wrapperClassName="mt-1"
            />
          </div>
          <div>
            <Label htmlFor="demo-password-disabled">Disabled</Label>
            <PasswordInput
              id="demo-password-disabled"
              autoComplete="off"
              disabled
              defaultValue="disabled-demo"
              wrapperClassName="mt-1"
            />
          </div>
        </div>
      </Section>

      <Section title="Badge">
        <div className="flex flex-wrap gap-3">
          <Badge>Default</Badge>
          <Badge variant="success">Success</Badge>
          <Badge variant="warning">Warning</Badge>
          <Badge variant="error">Error</Badge>
        </div>
      </Section>

      <Section title="Alert">
        <div className="max-w-md space-y-3">
          <Alert>Couldn&apos;t load your notebooks.</Alert>
          {alertDismissed ? (
            <Button variant="secondary" size="sm" onClick={() => setAlertDismissed(false)}>
              Show dismissible alert
            </Button>
          ) : (
            <Alert onDismiss={() => setAlertDismissed(true)}>Couldn&apos;t create the note.</Alert>
          )}
          <Alert action={{ label: "Retry", onClick: () => setAlertRetries((n) => n + 1) }}>
            Couldn&apos;t move the note.
            {alertRetries > 0 && <span className="ml-1 text-xs">(retried {alertRetries}×)</span>}
          </Alert>
        </div>
      </Section>

      <Section title="ProgressBar">
        <div className="max-w-md space-y-4">
          {(
            [
              { tone: "default", value: 0.4, caption: "Default tone — 40%" },
              { tone: "success", value: 0.3, caption: "Success tone — 30%" },
              { tone: "warning", value: 0.95, caption: "Warning tone — 95%" },
              { tone: "danger", value: 1, caption: "Danger tone — 100%" },
            ] as const
          ).map(({ tone, value, caption }) => (
            <div key={tone}>
              <p className="text-fg-muted mb-1 text-xs">{caption}</p>
              <ProgressBar value={value} tone={tone} label={caption} />
            </div>
          ))}
        </div>
      </Section>

      <Section title="Card">
        <div className="grid gap-6 sm:grid-cols-3">
          {(["sm", "md", "lg"] as const).map((s) => (
            <Card key={s} shadow={s}>
              <CardHeader>
                <h3 className="font-semibold">Card — shadow-{s}</h3>
              </CardHeader>
              <CardBody>
                <p className="text-fg-muted text-sm">This is the card body content.</p>
              </CardBody>
              <CardFooter>
                <p className="text-fg-subtle text-xs">Footer</p>
              </CardFooter>
            </Card>
          ))}
        </div>
        <div className="mt-6 max-w-sm">
          <Card tone="warning">
            <CardBody>
              <p className="text-fg text-sm">
                Warning tone — flags something that needs attention.
              </p>
            </CardBody>
          </Card>
        </div>
      </Section>

      <Section title="SegmentedControl">
        <SegmentedControlDemo />
      </Section>

      <Section title="Skeleton">
        <div className="space-y-3">
          <Skeleton width="100%" height="1rem" rounded="md" />
          <Skeleton width="75%" height="1rem" rounded="md" />
          <Skeleton width="50%" height="1rem" rounded="md" />
          <div className="flex gap-3">
            <Skeleton width="3rem" height="3rem" rounded="full" />
            <div className="flex-1 space-y-2">
              <Skeleton width="60%" height="0.75rem" />
              <Skeleton width="40%" height="0.75rem" />
            </div>
          </div>
        </div>
      </Section>

      <Section title="DropdownMenu">
        <div className="relative inline-block">
          <Button
            ref={dropdownTriggerRef}
            variant="secondary"
            onClick={() => setDropdownOpen(!dropdownOpen)}
          >
            Open menu
          </Button>
          <DropdownMenu
            open={dropdownOpen}
            onClose={() => setDropdownOpen(false)}
            triggerRef={dropdownTriggerRef}
            align="left"
          >
            <DropdownMenuLabel>Actions</DropdownMenuLabel>
            <DropdownMenuItem onClick={() => setDropdownOpen(false)}>Edit</DropdownMenuItem>
            <DropdownMenuItem onClick={() => setDropdownOpen(false)}>Duplicate</DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="danger" onClick={() => setDropdownOpen(false)}>
              Delete
            </DropdownMenuItem>
          </DropdownMenu>
        </div>
      </Section>

      <Section title="ConfirmDialog">
        <div className="flex flex-wrap gap-2">
          <Button variant="danger" onClick={() => setConfirmOpen(true)}>
            Show confirm dialog
          </Button>
          <Button variant="secondary" onClick={() => setTypedConfirmOpen(true)}>
            Show type-to-confirm dialog
          </Button>
        </div>
        {confirmOpen && (
          <div className="mt-4 max-w-md">
            <ConfirmDialog
              title="Delete this item?"
              confirmLabel="Delete"
              cancelLabel="Cancel"
              variant="danger"
              onConfirm={() => setConfirmOpen(false)}
              onCancel={() => setConfirmOpen(false)}
            >
              <p className="text-fg-muted text-sm">
                This action cannot be undone. The item will be permanently removed.
              </p>
            </ConfirmDialog>
          </div>
        )}
        {typedConfirmOpen && (
          <div className="mt-4 max-w-md">
            {/* confirmDisabled keeps the destructive action locked until the check passes */}
            <ConfirmDialog
              title="Delete this workspace?"
              confirmLabel="Delete workspace"
              cancelLabel="Cancel"
              variant="danger"
              confirmDisabled={typedConfirmation.trim() !== "DELETE"}
              onConfirm={closeTypedConfirm}
              onCancel={closeTypedConfirm}
            >
              <Label htmlFor="ds-type-to-confirm" className="mb-1 block">
                Type DELETE to confirm
              </Label>
              <Input
                id="ds-type-to-confirm"
                inputSize="sm"
                autoComplete="off"
                value={typedConfirmation}
                onChange={(e) => setTypedConfirmation(e.target.value)}
              />
            </ConfirmDialog>
          </div>
        )}
      </Section>
    </div>
  );
}

/* ── Inline icons for the showcase ────────────────────────── */

function PencilIcon() {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
      <path d="m15 5 4 4" />
    </svg>
  );
}

function TrashIcon() {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M3 6h18" />
      <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
      <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
    </svg>
  );
}
