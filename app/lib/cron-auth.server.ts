import { createHmac, timingSafeEqual } from "node:crypto";

/** Verify Vercel/manual cron requests without leaking secret length or content. */
export function verifyCronRequest(request: Request, jobName: string): boolean {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) {
    console.error(`[${jobName}] CRON_SECRET is not configured`);
    return false;
  }

  const authHeader = request.headers.get("Authorization");
  if (!authHeader?.startsWith("Bearer ")) return false;

  const token = authHeader.slice(7);
  const hmac = (data: string) =>
    createHmac("sha256", "nk-cron").update(data).digest();
  return timingSafeEqual(hmac(token), hmac(cronSecret));
}
