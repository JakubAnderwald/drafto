import type { NextRequest } from "next/server";
import { secureCompare } from "@/lib/api/secure-compare";

/**
 * True when the request carries exactly `Authorization: Bearer <secret>`. Constant-time:
 * `/api/cron` is a public route, so anyone can try tokens against it. False for an empty
 * secret, so an unset or blank secret never lets a request in.
 */
export function hasBearerSecret(request: NextRequest, secret: string): boolean {
  if (!secret) return false;
  return secureCompare(request.headers.get("authorization"), `Bearer ${secret}`);
}
