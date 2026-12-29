import { Badge } from "@/components/ui/badge";
import {
  formatBytes,
  formatHostedAmount,
  formatPct,
  formatUtcTimestamp,
  resourceLabel,
} from "@/lib/metrics/format";
import { hostedResourceLabel } from "@/lib/metrics/hosted-usage-readout";
import type { NeedsAttention } from "@/lib/metrics/needs-attention";
import {
  storeRatingAttentionLine,
  storeRatingProblemLine,
  storeRatingViews,
} from "@/lib/metrics/store-ratings";
import { MetricsSection } from "@/app/(app)/admin/stats/metrics-section";
import { MetricsTable } from "@/app/(app)/admin/stats/metrics-table";
import { LIMIT_LEVEL_BADGE } from "@/app/(app)/admin/stats/limit-level";

export interface NeedsAttentionSectionProps {
  needsAttention: NeedsAttention;
  emptiedNotesDays: number;
}

export function NeedsAttentionSection({
  needsAttention,
  emptiedNotesDays,
}: NeedsAttentionSectionProps) {
  const {
    emptiedNotes,
    limits,
    hostedLimits,
    storeRatings,
    storeRatingProblems,
    readoutStaleSince,
    unchecked,
    isClear,
  } = needsAttention;
  const storeRatingViewList = storeRatingViews(storeRatings);
  return (
    <MetricsSection
      id="needs-attention"
      title="Needs attention"
      caption={`Is Drafto losing people's work, or close to a free-tier limit? Notes one save emptied in the last ${emptiedNotesDays} days, platform limits from 70%, and store ratings that dropped, got a 1★ or 2★ review, or couldn't be read.`}
      tone={isClear ? "default" : "warning"}
    >
      {isClear ? <p className="text-fg text-sm">Nothing needs attention</p> : null}
      {emptiedNotes.length > 0 ? (
        <MetricsTable
          label="Emptied notes"
          columns={[
            { header: "Emptied (UTC)" },
            { header: "Client" },
            { header: "Characters before", numeric: true },
            { header: "Note ID" },
            { header: "User ID" },
          ]}
          rows={emptiedNotes.map((n) => ({
            key: `${n.note_id}-${n.emptied_at}`,
            cells: [
              formatUtcTimestamp(n.emptied_at),
              n.client,
              n.chars_before.toLocaleString("en-US"),
              <code key="note" className="text-xs">
                {n.note_id}
              </code>,
              <code key="user" className="text-xs">
                {n.user_id}
              </code>,
            ],
          }))}
        />
      ) : null}
      {limits.length > 0 ? (
        <ul className="space-y-1 text-sm">
          {limits.map((l) => (
            <li key={l.resource} className="text-fg flex items-center gap-2">
              <Badge variant={LIMIT_LEVEL_BADGE[l.level]}>{l.level}</Badge>
              {resourceLabel(l.resource)}: {formatBytes(l.used_bytes)} of{" "}
              {formatBytes(l.limit_bytes)} ({formatPct(l.pct)})
            </li>
          ))}
        </ul>
      ) : null}
      {hostedLimits.length > 0 ? (
        <ul className="space-y-1 text-sm">
          {hostedLimits.map((h) => (
            <li key={h.resource} className="text-fg flex items-center gap-2">
              <Badge variant={LIMIT_LEVEL_BADGE[h.level]}>{h.level}</Badge>
              {hostedResourceLabel(h.resource)}: {formatHostedAmount(h.used, h.unit)} of{" "}
              {formatHostedAmount(h.limit_value, h.unit)} ({formatPct(h.pct)})
            </li>
          ))}
        </ul>
      ) : null}
      {storeRatings.length + storeRatingProblems.length > 0 ? (
        <ul className="space-y-1 text-sm" data-testid="attention-store-ratings">
          {storeRatings.map((row) => {
            const view = storeRatingViewList.find((v) => v.store === row.store);
            return view ? (
              <li key={row.store} className="text-fg">
                {storeRatingAttentionLine(view, row)}
              </li>
            ) : null;
          })}
          {storeRatingProblems.map((problem) => (
            <li key={`problem-${problem.store}`} className="text-fg">
              {storeRatingProblemLine(problem)}
            </li>
          ))}
        </ul>
      ) : null}
      {readoutStaleSince ? (
        <p className="text-fg text-sm">
          The weekly usage readout hasn&apos;t run since {formatUtcTimestamp(readoutStaleSince)}:
          check the Mac mini&apos;s usage readout, and the usage pages under Platform limits.
        </p>
      ) : null}
      {unchecked.length > 0 ? (
        <ul className="text-error-text space-y-1 text-sm" role="alert">
          {unchecked.map((u) => (
            <li key={u.check}>
              Couldn&apos;t check {u.check.toLowerCase()}: {u.reason}
            </li>
          ))}
        </ul>
      ) : null}
    </MetricsSection>
  );
}
