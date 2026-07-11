/**
 * Prefer edge-controlled address headers. For a generic proxy fallback, use
 * the right-most XFF hop; the left-most value is client-injectable.
 */
export function getTrustedClientAddress(request: Request): string {
  const edgeAddress =
    request.headers.get("x-vercel-forwarded-for") ??
    request.headers.get("cf-connecting-ip");
  if (edgeAddress?.trim()) return edgeAddress.split(",")[0]!.trim();

  const forwarded = request.headers.get("x-forwarded-for");
  if (!forwarded) return "unknown";
  const hops = forwarded.split(",").map((hop) => hop.trim()).filter(Boolean);
  return hops.at(-1) ?? "unknown";
}
