type ExecuteResult<T> = T | PromiseLike<T> | AsyncIterable<T>;

function isAsyncIterable<T>(value: ExecuteResult<T>): value is AsyncIterable<T> {
  return value !== null && typeof value === "object" && Symbol.asyncIterator in value;
}

export async function resolveExecuteResult<T>(value: ExecuteResult<T>): Promise<T> {
  if (!isAsyncIterable(value)) return await value;
  let last: T | undefined;
  for await (const chunk of value) last = chunk;
  if (last === undefined) throw new Error("AsyncIterable tool execute produced no values");
  return last;
}
