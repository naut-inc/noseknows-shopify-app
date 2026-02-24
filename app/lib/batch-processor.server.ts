/**
 * Generic batch processing utility for the NOSE KNOWS system.
 *
 * Processes items in parallel batches with configurable delay between batches.
 * Used by lottery-draw and winner-notification modules.
 */

/**
 * Process items in batches with a delay between each batch.
 *
 * @param items - Array of items to process
 * @param batchSize - Number of items per batch
 * @param processor - Async function to process each item
 * @param delayMs - Delay in milliseconds between batches
 * @returns Array of results with success/failure status
 */
export async function processInBatches<T, R>(
  items: T[],
  batchSize: number,
  processor: (item: T) => Promise<R>,
  delayMs: number,
): Promise<Array<{ item: T; result?: R; error?: Error }>> {
  const results: Array<{ item: T; result?: R; error?: Error }> = [];

  for (let i = 0; i < items.length; i += batchSize) {
    const batch = items.slice(i, i + batchSize);

    const batchResults = await Promise.allSettled(
      batch.map((item) => processor(item)),
    );

    for (let j = 0; j < batch.length; j++) {
      const settled = batchResults[j];
      if (settled.status === "fulfilled") {
        results.push({ item: batch[j], result: settled.value });
      } else {
        results.push({
          item: batch[j],
          error:
            settled.reason instanceof Error
              ? settled.reason
              : new Error(String(settled.reason)),
        });
      }
    }

    // バッチ間のレートリミット対策
    if (i + batchSize < items.length) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }

  return results;
}
