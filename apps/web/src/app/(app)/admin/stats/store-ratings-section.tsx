import { Badge } from "@/components/ui/badge";
import { formatUtcTimestamp } from "@/lib/metrics/format";
import type { StoreRatingRow } from "@/lib/metrics/rpc-schemas";
import { storeRatingViews, type StoreRatingView } from "@/lib/metrics/store-ratings";
import type { MetricResult } from "@/lib/metrics/types";
import { MetricsSection } from "@/app/(app)/admin/stats/metrics-section";
import { MetricsTable } from "@/app/(app)/admin/stats/metrics-table";
import { MetricResultView } from "@/app/(app)/admin/stats/metric-result-view";

export interface StoreRatingsSectionProps {
  storeRatings: MetricResult<StoreRatingRow[]>;
}

export const STORE_RATINGS_NOT_SET_UP_TEXT =
  "Not set up yet: the Mac mini reads the store ratings on Sunday evening.";

function storeCell(view: StoreRatingView) {
  return (
    <span className="flex items-center gap-2">
      <span className="font-medium">{view.label}</span>
      {view.status === "stale" ? <Badge variant="warning">stale</Badge> : null}
      {view.status === "missing" ? (
        <span className="text-fg-muted text-xs">No reading yet</span>
      ) : null}
    </span>
  );
}

function sourceCell(view: StoreRatingView) {
  return (
    <a
      href={view.sourceHref}
      target="_blank"
      rel="noopener noreferrer"
      className="ui-link underline underline-offset-4"
    >
      {view.sourceLabel}
    </a>
  );
}

/**
 * The weekly App Store, Google Play and Mac App Store ratings (ADR 0118): each store's
 * newest reading beside the previous week's. A reading a missed run left behind is marked stale.
 */
export function StoreRatingsSection({ storeRatings }: StoreRatingsSectionProps) {
  return (
    <MetricsSection
      id="store-ratings"
      title="App store ratings"
      caption="How do people rate Drafto in the stores? Each store's newest weekly reading, against the week before."
    >
      <MetricResultView result={storeRatings} unavailableText={STORE_RATINGS_NOT_SET_UP_TEXT}>
        {(rows) => (
          <MetricsTable
            label="App store ratings"
            columns={[
              { header: "Store" },
              { header: "Rating", numeric: true },
              { header: "Ratings", numeric: true },
              { header: "Δ vs last week", numeric: true },
              { header: "New reviews (7 d)", numeric: true },
              { header: "Read" },
              { header: "Source" },
            ]}
            rows={storeRatingViews(rows).map((view) => ({
              key: view.store,
              cells: [
                storeCell(view),
                view.rating,
                view.ratingCount,
                view.change,
                view.newReviews,
                view.capturedAt ? formatUtcTimestamp(view.capturedAt) : "—",
                sourceCell(view),
              ],
            }))}
          />
        )}
      </MetricResultView>
    </MetricsSection>
  );
}
