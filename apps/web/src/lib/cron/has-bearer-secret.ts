import { timingSafeEqual } from "node:crypto";
import type { NextRequest } from "next/server";

/**
 * True when the request carries exactly `Authorization: Bearer <secret>`. Constant-time:
 * `/api/cron` is a public route, so anyone can try tokens against it. False for an empty
 * secret, so an unset or blank secret never lets a request in.
 */
export function hasBearerSecret(request: NextRequest, secret: string): boolean {
  if (!secret) return false;
  const actual = Buffer.from(request.headers.get("authorization") ?? "");
  const expected = Buffer.from(`Bearer ${secret}`);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
