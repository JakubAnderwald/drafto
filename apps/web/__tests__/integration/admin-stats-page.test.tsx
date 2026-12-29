import { describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { fakeMetricsClient } from "../fixtures/product-metrics";

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));

vi.mock("@/lib/supabase/server", () => ({
  createClient: vi.fn(async () => ({
    auth: { getUser: async () => ({ data: { user: { id: "admin-id" } }, error: null }) },
    from: () => ({
      select: () => ({
        eq: () => ({ single: async () => ({ data: { is_admin: true }, error: null }) }),
      }),
    }),
  })),
}));

const adminClient = { current: fakeMetricsClient() };
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => adminClient.current }));

vi.mock("next/navigation", () => ({
  redirect: (path: string) => {
    throw new Error(`NEXT_REDIRECT:${path}`);
  },
}));

const { default: AdminStatsPage } = await import("@/app/(app)/admin/stats/page");

const SECTION_ORDER = [
  "Needs attention",
  "App store ratings",
  "Platform limits",
  "Activation",
  "Writers",
  "Depth",
  "Sign-ups",
  "Active users and retention",
];

async function renderPage() {
  render(await AdminStatsPage());
}

describe("/admin/stats against faked metric functions", () => {
  it("renders the header and the eight sections in order", async () => {
    adminClient.current = fakeMetricsClient();
    await renderPage();

    expect(screen.getByRole("heading", { level: 1, name: "Product metrics" })).toBeInTheDocument();
    const back = screen.getByRole("link", { name: "Back to admin" });
    expect(back).toHaveAttribute("href", "/admin");
    expect(back).toHaveClass("ui-link");
    expect(back).not.toHaveClass("text-primary-600");
    expect(screen.getByText(/admins and test accounts are excluded/)).toBeInTheDocument();
    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual(
      SECTION_ORDER,
    );
  });

  it("shows counts beside every rate", async () => {
    adminClient.current = fakeMetricsClient();
    await renderPage();

    const activation = within(screen.getByTestId("metrics-section-activation"));
    expect(activation.getByText("2 of 3 (66.7%)")).toBeInTheDocument();
    expect(activation.getByText("1 of 3 (33.3%)")).toBeInTheDocument();
    expect(activation.getByText("—*")).toBeInTheDocument();

    const depth = within(screen.getByTestId("metrics-section-depth"));
    expect(depth.getByText("3 of 8 (37.5%)")).toBeInTheDocument();
    expect(depth.getByText("2 of 8 (25%)")).toBeInTheDocument();

    const active = within(screen.getByTestId("metrics-section-active-users"));
    expect(active.getByText("4 of 6 (66.7%)")).toBeInTheDocument();
    expect(active.getByText("3 of 4 (75%)")).toBeInTheDocument();

    // Every percentage on the page sits right after an "x of y": its counts, bytes or units.
    const text = document.body.textContent ?? "";
    for (const match of text.matchAll(/\((\d+(?:\.\d)?)%\)/g)) {
      const before = text.slice(Math.max(0, match.index - 30), match.index);
      expect(before).toMatch(/ of [^()]+ $/);
    }
  });

  it("flags the warning limit and the emptied note under Needs attention", async () => {
    adminClient.current = fakeMetricsClient();
    await renderPage();

    const attention = within(screen.getByTestId("metrics-section-needs-attention"));
    expect(attention.queryByText("Nothing needs attention")).not.toBeInTheDocument();
    expect(attention.getByText("11111111-1111-4111-8111-111111111111")).toBeInTheDocument();
    expect(attention.getByText("1,234")).toBeInTheDocument();
    expect(attention.getByText(/Storage: 768 MB of 1 GB/)).toBeInTheDocument();
  });

  it("shows no email-shaped text", async () => {
    adminClient.current = fakeMetricsClient();
    await renderPage();

    expect(document.body.textContent).not.toMatch(/[^\s@]+@[^\s@]+\.[^\s@]+/);
  });

  it("keeps one failing metric to its own section", async () => {
    adminClient.current = fakeMetricsClient({
      metrics_signups: {
        data: null,
        error: { code: "42501", message: "permission denied for table users" },
      },
      metrics_retention: {
        data: null,
        error: { code: "PGRST202", message: "Could not find the function" },
      },
    });
    await renderPage();

    expect(
      within(screen.getByTestId("metrics-section-signups")).getByRole("alert"),
    ).toHaveTextContent("metrics_signups failed (42501)");
    expect(
      within(screen.getByTestId("metrics-section-active-users")).getByText(
        "Available after usage tracking ships",
      ),
    ).toBeInTheDocument();
    expect(
      within(screen.getByTestId("metrics-section-writers")).getByRole("table"),
    ).toBeInTheDocument();
  });

  it("shows the weekly hosting-usage readout with its age, and flags a critical one", async () => {
    adminClient.current = fakeMetricsClient();
    await renderPage();

    const limits = within(screen.getByTestId("metrics-section-platform-limits"));
    expect(limits.getByTestId("hosted-vercel_active_cpu")).toHaveTextContent(
      "Vercel — Active CPU2h 17m of 4h (57.1%)ok",
    );
    expect(limits.getByRole("progressbar", { name: "Supabase — Egress used" })).toHaveAttribute(
      "aria-valuenow",
      "85",
    );
    const attention = within(screen.getByTestId("metrics-section-needs-attention"));
    expect(attention.getByText(/Supabase — Egress: 4.25 GB of 5 GB/)).toBeInTheDocument();
  });

  it("shows each store's newest rating against last week's, with a source link", async () => {
    adminClient.current = fakeMetricsClient();
    await renderPage();

    const ratings = within(screen.getByTestId("metrics-section-store-ratings"));
    const [ios, android, macos] = ratings.getAllByRole("row").slice(1);
    expect(ios).toHaveTextContent("iOS");
    expect(ios).toHaveTextContent("4.6");
    expect(ios).toHaveTextContent("▲ 0.1");
    expect(ios).toHaveTextContent("1 (lowest 5★)");
    expect(android).toHaveTextContent("No ratings yet");
    expect(macos).toHaveTextContent("No ratings yet");
    expect(ratings.getByRole("link", { name: "App Store listing" })).toHaveAttribute(
      "href",
      expect.stringMatching(/^https:\/\/apps\.apple\.com\//),
    );
    // Nothing in the fixture's ratings needs attention.
    const attention = within(screen.getByTestId("metrics-section-needs-attention"));
    expect(attention.queryByTestId("attention-store-ratings")).not.toBeInTheDocument();
  });

  it("flags a dropped rating under Needs attention, and keeps a failing readout to its section", async () => {
    adminClient.current = fakeMetricsClient({
      metrics_store_ratings: {
        data: [
          {
            store: "android",
            average_rating: 4.1,
            rating_count: 40,
            new_review_count: 2,
            lowest_new_review_star: 1,
            captured_at: new Date().toISOString(),
            previous_average_rating: 4.4,
            previous_rating_count: 38,
            previous_captured_at: new Date(Date.now() - 7 * 86_400_000).toISOString(),
            rating_change: -0.3,
            rating_count_change: 2,
            stale: false,
            rating_dropped: true,
            low_star_review: true,
          },
        ],
        error: null,
      },
    });
    await renderPage();
    expect(
      within(screen.getByTestId("metrics-section-needs-attention")).getByTestId(
        "attention-store-ratings",
      ),
    ).toHaveTextContent(
      "Android rating dropped ▼ 0.3 to 4.1; Android got a 1★ review" +
        "iOS ratings have never been read" +
        "macOS ratings have never been read",
    );

    adminClient.current = fakeMetricsClient({
      metrics_store_ratings: { data: null, error: { code: "42501", message: "permission denied" } },
    });
    cleanup();
    await renderPage();
    expect(
      within(screen.getByTestId("metrics-section-store-ratings")).getByRole("alert"),
    ).toHaveTextContent("metrics_store_ratings failed (42501)");
    expect(
      within(screen.getByTestId("metrics-section-writers")).getByRole("table"),
    ).toBeInTheDocument();
  });
});
