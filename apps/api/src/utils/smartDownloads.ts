export const SMART_INITIAL_KEY = 'smart_initial_episodes';
export const SMART_TRIGGER_KEY = 'smart_watch_trigger';
export const DEFAULT_SMART_INITIAL = 3;
export const DEFAULT_SMART_TRIGGER = 1;
export const MAX_SMART_EPISODES = 50;

export interface SmartSettings {
  /** X: episodes downloaded straight away. */
  initialEpisodes: number;
  /** Y: episodes to watch before each further one unlocks another. */
  watchTrigger: number;
}

const toCount = (value: unknown): number => (value === '' || value === null || value === undefined ? NaN : Number(value));

/** Returns an error message, or null when the pair is valid. Y above X could never unlock anything. */
export function validateSmartSettings(initial: unknown, trigger: unknown): string | null {
  const x = toCount(initial);
  const y = toCount(trigger);
  if (!Number.isInteger(x) || x < 1 || x > MAX_SMART_EPISODES) {
    return `${SMART_INITIAL_KEY} must be an integer between 1 and ${MAX_SMART_EPISODES}`;
  }
  if (!Number.isInteger(y) || y < 1 || y > x) {
    return `${SMART_TRIGGER_KEY} must be an integer between 1 and ${SMART_INITIAL_KEY} (${x})`;
  }
  return null;
}

export function parseSmartSettings(config: Record<string, string | undefined>): SmartSettings {
  const initial = config[SMART_INITIAL_KEY];
  const trigger = config[SMART_TRIGGER_KEY];
  return validateSmartSettings(initial, trigger) === null
    ? { initialEpisodes: Number(initial), watchTrigger: Number(trigger) }
    : { initialEpisodes: DEFAULT_SMART_INITIAL, watchTrigger: DEFAULT_SMART_TRIGGER };
}

/**
 * The last episode Smart may download.
 * Progress is a position, not a count, so a skipped episode does not shrink the buffer.
 */
export function allowedThroughEpisode(
  startEpisode: number,
  highestWatchedEpisode: number | null,
  { initialEpisodes, watchTrigger }: SmartSettings
): number {
  const progress = highestWatchedEpisode === null ? 0 : Math.max(0, highestWatchedEpisode - startEpisode + 1);
  return startEpisode + initialEpisodes + Math.max(0, progress - watchTrigger + 1) - 1;
}
