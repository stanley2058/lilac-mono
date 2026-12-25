export async function mapWithConcurrency<T, R>(input: {
  items: readonly T[];
  concurrency: number;
  run: (item: T) => Promise<R>;
}): Promise<R[]> {
  const { items, concurrency, run } = input;
  const out = Array.from({ length: items.length }) as R[];
  let nextIndex = 0;

  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      out[index] = await run(items[index]!);
    }
  });

  await Promise.all(workers);
  return out;
}
