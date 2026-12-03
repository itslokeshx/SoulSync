// Redis service using Upstash REST API with in-memory fallback

const MAX_MEMORY_ENTRIES = 5000;
const REDIS_TIMEOUT_MS = 2000;
const REDIS_BACKOFF_MS = 30000;

const memoryStore = new Map<
  string,
  { value: string; expiresAt: number | null }
>();

const REDIS_URL = process.env.UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;
const useRedis = !!(REDIS_URL && REDIS_TOKEN);
let redisBackoffUntil = 0;

function setMemoryEntry(
  key: string,
  value: string,
  expiresAt: number | null,
): void {
  if (!memoryStore.has(key) && memoryStore.size >= MAX_MEMORY_ENTRIES) {
    const oldestKey = memoryStore.keys().next().value;
    if (oldestKey) memoryStore.delete(oldestKey);
  }
  memoryStore.set(key, { value, expiresAt });
}

async function redisRequest(command: string[]): Promise<unknown> {
  if (!useRedis) throw new Error("Redis not configured");
  if (Date.now() < redisBackoffUntil) {
    throw new Error("Redis temporarily backed off");
  }

  try {
    const res = await fetch(`${REDIS_URL}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${REDIS_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(command),
      signal: AbortSignal.timeout(REDIS_TIMEOUT_MS),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`Upstash Redis HTTP error ${res.status}: ${errText}`);
    }
    const data = (await res.json()) as { result: unknown };
    return data.result;
  } catch (error) {
    redisBackoffUntil = Date.now() + REDIS_BACKOFF_MS;
    console.error(`[Redis Request Failed] Command: ${JSON.stringify(command)}, Error:`, error);
    throw error;
  }
}

const L1_MAX_TTL_MS = 60_000;

function getMemoryEntry(key: string): string | null {
  const entry = memoryStore.get(key);
  if (!entry) return null;
  if (entry.expiresAt && Date.now() > entry.expiresAt) {
    memoryStore.delete(key);
    return null;
  }
  return entry.value;
}

export async function redisGet(key: string): Promise<string | null> {
  // Always check L1 in-process cache first for sub-millisecond reads
  const localHit = getMemoryEntry(key);
  if (localHit !== null) return localHit;

  if (useRedis) {
    try {
      const result = (await redisRequest(["GET", key])) as string | null;
      if (result !== null && result !== undefined) {
        setMemoryEntry(key, result, Date.now() + L1_MAX_TTL_MS);
      }
      return result;
    } catch (err) {
      console.error(`[Redis Error] GET failed for key "${key}":`, err);
      // Fallback to memory (already checked above)
    }
  }

  return null;
}

export async function redisSet(
  key: string,
  value: string,
  ttlSeconds?: number,
): Promise<void> {
  // Mirror write into L1 memory so subsequent reads on this instance are sub-ms
  const memoryTtlMs = ttlSeconds ? ttlSeconds * 1000 : null;
  const l1ExpiresAt = useRedis
    ? Date.now() + (memoryTtlMs ? Math.min(memoryTtlMs, L1_MAX_TTL_MS) : L1_MAX_TTL_MS)
    : (memoryTtlMs ? Date.now() + memoryTtlMs : null);
  setMemoryEntry(key, value, l1ExpiresAt);

  if (useRedis) {
    try {
      const cmd = ttlSeconds
        ? ["SET", key, value, "EX", String(ttlSeconds)]
        : ["SET", key, value];
      await redisRequest(cmd);
      return;
    } catch (err) {
      console.error(`[Redis Error] SET failed for key "${key}":`, err);
    }
  }
}

export async function redisDel(key: string): Promise<void> {
  memoryStore.delete(key);
  if (useRedis) {
    try {
      await redisRequest(["DEL", key]);
      return;
    } catch (err) {
      console.error(`[Redis Error] DEL failed for key "${key}":`, err);
    }
  }
}

export async function redisIncr(key: string): Promise<number> {
  if (useRedis) {
    try {
      const result = await redisRequest(["INCR", key]);
      return result as number;
    } catch (err) {
      console.error(`[Redis Error] INCR failed for key "${key}":`, err);
      // Fallback
    }
  }

  const now = Date.now();
  const entry = memoryStore.get(key);
  const isFresh = entry && (!entry.expiresAt || now <= entry.expiresAt);
  const parsed = isFresh ? parseInt(entry.value, 10) : 0;
  const val = Number.isFinite(parsed) && parsed > 0 ? parsed + 1 : 1;
  setMemoryEntry(key, String(val), isFresh ? entry.expiresAt : null);
  return val;
}

// Cleanup expired memory entries every 5 minutes
const cleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of memoryStore) {
    if (entry.expiresAt && now > entry.expiresAt) {
      memoryStore.delete(key);
    }
  }
}, 300000);
if (cleanupTimer.unref) cleanupTimer.unref();
