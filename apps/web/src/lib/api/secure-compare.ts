import { timingSafeEqual } from "node:crypto";

/**
 * Constant-time check that a caller-supplied secret equals the expected one, for shared
 * secrets on public routes (cron bearer tokens, webhook headers), where anyone can try
 * values against the endpoint. False when either side is missing or empty, so an unset
 * secret never lets a request in.
 *
 * Compares UTF-8 byte lengths first because `timingSafeEqual` throws on buffers of
 * different lengths, and strings of equal `.length` can still differ in bytes (`é` vs `e`).
 * That early return reveals the expected secret's byte length, never its content.
 */
export function secureCompare(provided: string | null | undefined, expected: string): boolean {
  if (!provided || !expected) return false;
  const actual = Buffer.from(provided);
  const wanted = Buffer.from(expected);
  return actual.length === wanted.length && timingSafeEqual(actual, wanted);
}
