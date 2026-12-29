const MAX_FAILURES = 5;
const BASE_DELAY_MS = 60_000;
const MAX_TRANSIENT_DELAY_MS = 15 * 60_000;

interface Attempt {
  link: string;
  failures: number;
  transientFailures: number;
  nextAttemptAt: number;
}

const attempts = new Map<string, Attempt>();

/** True while a link that did not resolve is waiting for its next attempt. */
export function isBackingOff(requestId: string, link: string): boolean {
  const entry = attempts.get(requestId);
  return entry?.link === link && Date.now() < entry.nextAttemptAt;
}

/**
 * Records a failed attempt. Returns true once the link should be given up on.
 * Transient failures (indexer unreachable or overloaded) only delay the next attempt.
 */
export function recordUnresolved(requestId: string, link: string, transient = false): boolean {
  const previous = attempts.get(requestId);
  const entry = previous?.link === link ? previous : { link, failures: 0, transientFailures: 0, nextAttemptAt: 0 };
  let delay: number;
  if (transient) {
    entry.transientFailures++;
    delay = Math.min(BASE_DELAY_MS * 2 ** (entry.transientFailures - 1), MAX_TRANSIENT_DELAY_MS);
  } else {
    entry.failures++;
    if (entry.failures >= MAX_FAILURES) {
      attempts.delete(requestId);
      return true;
    }
    delay = BASE_DELAY_MS * 2 ** (entry.failures - 1);
  }
  entry.nextAttemptAt = Date.now() + delay;
  attempts.set(requestId, entry);
  return false;
}

export function clearUnresolved(requestId: string): void {
  attempts.delete(requestId);
}
