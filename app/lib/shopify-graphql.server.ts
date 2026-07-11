import type { AdminGraphQL } from "./types.server";

interface GraphqlEnvelope<T> {
  data?: T;
  errors?: Array<{ message?: string; extensions?: { code?: string } }>;
  extensions?: {
    cost?: {
      requestedQueryCost?: number;
      actualQueryCost?: number;
      throttleStatus?: { currentlyAvailable?: number; restoreRate?: number };
    };
  };
}

/** Fail closed on HTTP errors, GraphQL errors, or malformed responses. */
export async function shopifyGraphql<T>(
  admin: AdminGraphQL,
  query: string,
  variables?: Record<string, unknown>,
): Promise<T> {
  const maxAttempts = 4;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const response = await admin.graphql(query, { variables });
    const raw = await response.text();
    let envelope: GraphqlEnvelope<T>;
    try {
      envelope = JSON.parse(raw) as GraphqlEnvelope<T>;
    } catch {
      throw new Error(`Shopify returned non-JSON response (${response.status})`);
    }

    const throttled =
      response.status === 429 ||
      envelope.errors?.some(
        (error) => error.extensions?.code === "THROTTLED",
      ) === true;
    if (throttled && attempt < maxAttempts) {
      const throttle = envelope.extensions?.cost?.throttleStatus;
      const requested =
        envelope.extensions?.cost?.requestedQueryCost ??
        envelope.extensions?.cost?.actualQueryCost ??
        0;
      const available = throttle?.currentlyAvailable ?? 0;
      const restoreRate = throttle?.restoreRate ?? 50;
      const bucketWait =
        restoreRate > 0
          ? Math.ceil(Math.max(0, requested - available) / restoreRate * 1_000)
          : 0;
      const retryAfter = Number(response.headers.get("retry-after") ?? "0") * 1_000;
      const delay = Math.min(
        10_000,
        Math.max(250 * 2 ** (attempt - 1), bucketWait, retryAfter),
      );
      await new Promise((resolve) => setTimeout(resolve, delay));
      continue;
    }
    if (!response.ok) {
      throw new Error(`Shopify HTTP ${response.status}: ${raw.slice(0, 500)}`);
    }
    if (envelope.errors?.length) {
      const details = envelope.errors
        .map((error) =>
          [error.extensions?.code, error.message].filter(Boolean).join(":"),
        )
        .join(", ");
      throw new Error(`Shopify GraphQL error: ${details}`);
    }
    if (!envelope.data) {
      throw new Error("Shopify GraphQL response is missing data");
    }
    return envelope.data;
  }
  throw new Error("Shopify GraphQL retries exhausted");
}

export function throwOnUserErrors(
  operation: string,
  errors: Array<{ field?: string[]; message?: string; code?: string }> | null | undefined,
): void {
  if (!errors?.length) return;
  throw new Error(
    `${operation} failed: ${errors
      .map((error) =>
        [error.code, error.message ?? "Unknown Shopify user error"]
          .filter(Boolean)
          .join(":"),
      )
      .join(", ")}`,
  );
}
