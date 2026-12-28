const tails = new Map<string, Promise<unknown>>();

/**
 * Runs `fn` after any earlier work on the same waitlist entry has finished.
 *
 * Not re-entrant: code already running inside the lock must not take it again.
 */
export async function withEntryLock<T>(entryId: string, fn: () => Promise<T>): Promise<T> {
  const previous = tails.get(entryId) ?? Promise.resolve();
  const current = previous.then(fn, fn);
  const tail = current.catch(() => undefined);
  tails.set(entryId, tail);
  try {
    return await current;
  } finally {
    if (tails.get(entryId) === tail) tails.delete(entryId);
  }
}
