const DEFAULT_FETCH_CONCURRENCY = 4;
const DEFAULT_HTTP_CONCURRENCY = 10;

function parseConcurrencyEnv(): number | null {
  const raw = process.env.SKILLS_CLONE_CONCURRENCY;
  const parsed = raw !== undefined && /^[0-9]+$/.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

/** Parallel clone/download limit (override: `SKILLS_CLONE_CONCURRENCY`). */
export function fetchConcurrency(): number {
  return parseConcurrencyEnv() ?? DEFAULT_FETCH_CONCURRENCY;
}

export function httpConcurrency(): number {
  return parseConcurrencyEnv() ?? DEFAULT_HTTP_CONCURRENCY;
}

export async function mapConcurrent<T, R>(
  items: readonly T[],
  fn: (item: T) => Promise<R>,
  limit = fetchConcurrency()
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
