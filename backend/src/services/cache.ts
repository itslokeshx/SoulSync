import { redisGet, redisSet, redisDel } from "./redis.js";

const SINGLE_FLIGHT_MAX_AGE_MS = 18_000;
const inFlightRequests = new Map<string, { promise: Promise<unknown>; startedAt: number }>();

export const cache = {
  get: async <T>(key: string): Promise<T | null> => {
    try {
      const val = await redisGet(key);
      if (!val) return null;
      try {
        return JSON.parse(val) as T;
      } catch {
        return val as unknown as T;
      }
    } catch (err) {
      console.error(`[Cache] Get error for key "${key}":`, err);
      return null;
    }
  },

  set: async <T>(key: string, value: T, ttlSeconds?: number): Promise<void> => {
    try {
      const str = typeof value === "string" ? value : JSON.stringify(value);
      await redisSet(key, str, ttlSeconds);
    } catch (err) {
      console.error(`[Cache] Set error for key "${key}":`, err);
    }
  },

  del: async (key: string): Promise<void> => {
    try {
      await redisDel(key);
    } catch (err) {
      console.error(`[Cache] Del error for key "${key}":`, err);
    }
  },

  /**
   * Deduplicates concurrent identical async operations in-flight.
   * Multiple simultaneous callers share the same promise so only one upstream/DB call executes.
   * Evicts stale entries older than SINGLE_FLIGHT_MAX_AGE_MS so a stalled upstream call never wedges callers permanently.
   */
  singleFlight: async <T>(key: string, loader: () => Promise<T>): Promise<T> => {
    const existing = inFlightRequests.get(key);
    if (existing && Date.now() - existing.startedAt < SINGLE_FLIGHT_MAX_AGE_MS) {
      return existing.promise as Promise<T>;
    }

    const entry: { promise: Promise<unknown>; startedAt: number } = {
      promise: Promise.resolve(),
      startedAt: Date.now(),
    };
    const promise = loader().finally(() => {
      if (inFlightRequests.get(key) === entry) {
        inFlightRequests.delete(key);
      }
    });
    entry.promise = promise;
    inFlightRequests.set(key, entry);
    return promise;
  },

  /**
   * Cache-aside read with in-flight single-flight protection and graceful Redis fallback.
   */
  getOrSet: async <T>(
    key: string,
    ttlSeconds: number,
    loader: () => Promise<T>,
    shouldCache: (val: T) => boolean = (v) => v !== null && v !== undefined,
  ): Promise<T> => {
    const hit = await cache.get<T>(key);
    if (hit !== null) return hit;

    return cache.singleFlight(key, async () => {
      const secondCheck = await cache.get<T>(key);
      if (secondCheck !== null) return secondCheck;

      const fresh = await loader();
      if (shouldCache(fresh)) {
        cache.set(key, fresh, ttlSeconds).catch(() => {});
      }
      return fresh;
    });
  },
};
