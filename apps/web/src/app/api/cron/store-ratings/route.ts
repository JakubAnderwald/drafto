import * as Sentry from "@sentry/nextjs";
import type { NextRequest } from "next/server";
import { errorResponse, successResponse } from "@/lib/api/utils";
import { hasBearerSecret } from "@/lib/cron/has-bearer-secret";
import { storeRatingsReadoutSchema, toSnapshotRows } from "@/lib/metrics/store-ratings-readout";
import { reportError } from "@/lib/report-error";
import { createAdminClient } from "@/lib/supabase/admin";
import { env } from "@/env";

/**
 * Receives the weekly app store ratings readout (ADR 0118): the Mac mini reads the
 * App Store Connect and Google Play ratings on Sunday evening and POSTs them here
 * with `Authorization: Bearer $STORE_RATINGS_SECRET`. That secret is this route's
 * alone (not CRON_SECRET or HOSTED_USAGE_SECRET), so it can't run any other cron
 * job, and this route can only add readings.
 *
 * `/api/cron` is a public route: the middleware verifies no session here, so the
 * secret is the only way in.
 */
export async function POST(request: NextRequest) {
  const secret = env.STORE_RATINGS_SECRET;
  if (!secret) {
    Sentry.captureMessage(
      "STORE_RATINGS_SECRET is not set: the store ratings readout can't be stored",
      "error",
    );
    return errorResponse("Store ratings are not configured", 500);
  }
  if (!hasBearerSecret(request, secret)) return errorResponse("Unauthorized", 401);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return errorResponse("Body must be JSON", 400);
  }
  const parsed = storeRatingsReadoutSchema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return errorResponse(
      `Invalid readout: ${issue?.path.join(".") || "body"} ${issue?.message ?? ""}`.trim(),
      400,
    );
  }

  let admin;
  try {
    admin = createAdminClient("web-cron");
  } catch (err) {
    reportError(err, "store-ratings:client");
    return errorResponse("Store ratings are not configured", 500);
  }

  const rows = toSnapshotRows(parsed.data);
  // store_rating_snapshots isn't in the shared Database type (a web-only,
  // service-role table), so the table name and rows are cast here.
  const { error } = await admin.from("store_rating_snapshots" as never).insert(rows as never);
  if (error) {
    reportError(
      new Error(`store_rating_snapshots insert failed: ${error.message}`),
      "store-ratings:insert",
      { extra: { code: error.code } },
    );
    return errorResponse("Failed to store the readout", 500);
  }
  return successResponse({ inserted: rows.length }, 201);
}
