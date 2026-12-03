// ════════════════════════════════════════════════════════════════
// JIOSAAVN SERVICE — Direct-First + In-House DES Decryption +
// Wrapper Circuit Breaker + Persistent MongoDB SongCatalog Fallback
// ════════════════════════════════════════════════════════════════
// Tier 1: Direct JioSaavn API (JIOSAAVN_DIRECT_URL or jiosaavn.com/api.php)
//         Encrypted media URLs are decrypted in-house via DES-ECB (key: 38346591).
// Tier 2: Configured wrapper mirrors (JIOSAAVN_API / PRIMARY / FALLBACK)
//         Protected by per-host circuit breaker so dead mirrors fail fast (<1ms).
// Tier 3: Persistent SongCatalog (MongoDB) + Redis cache for ID lookups.

import forge from "node-forge";
import { redisGet, redisSet } from "./redis.js";
import { cache } from "./cache.js";
import {
  SongCatalog,
  upsertCatalogSongs,
  findCatalogSongById,
  findCatalogSongsByIds,
  type CatalogUpsertItem,
} from "../models/SongCatalog.js";

const JIOSAAVN_DIRECT = (
  process.env.JIOSAAVN_DIRECT_URL || "https://www.jiosaavn.com/api.php"
).replace(/\/$/, "");

const REQUEST_TIMEOUT = 3000; // 3 seconds
const DIRECT_TIMEOUT = 3200;
const SONG_CACHE_TTL_SEC = 3600; // 1 hour

// ── DES-ECB Decryption for JioSaavn encrypted_media_url ────────
const DES_KEY = "38346591";
const QUALITY_MAP = [
  { id: "_12", bitrate: "12kbps" },
  { id: "_48", bitrate: "48kbps" },
  { id: "_96", bitrate: "96kbps" },
  { id: "_160", bitrate: "160kbps" },
  { id: "_320", bitrate: "320kbps" },
];

export function decryptMediaUrl(encryptedMediaUrl: string): string | null {
  if (!encryptedMediaUrl) return null;
  try {
    const encrypted = forge.util.decode64(encryptedMediaUrl);
    const decipher = forge.cipher.createDecipher(
      "DES-ECB",
      forge.util.createBuffer(DES_KEY),
    );
    decipher.start({ iv: forge.util.createBuffer("00000000") });
    decipher.update(forge.util.createBuffer(encrypted));
    decipher.finish();
    return decipher.output.getBytes();
  } catch (e) {
    console.warn("[JioSaavn] Failed to decrypt media URL:", (e as Error).message);
    return null;
  }
}

export function createDownloadLinksFromEncrypted(
  encryptedMediaUrl: string,
  allow320 = true,
): Array<{ quality: string; url: string }> {
  const decryptedUrl = decryptMediaUrl(encryptedMediaUrl);
  if (!decryptedUrl || !decryptedUrl.startsWith("http")) return [];
  const tiers = allow320
    ? QUALITY_MAP
    : QUALITY_MAP.filter((q) => q.id !== "_320");
  return tiers.map((q) => ({
    quality: q.bitrate,
    url: decryptedUrl.replace("_96", q.id),
  }));
}

// ── Circuit Breaker for External Wrappers & Direct Endpoint ────
interface BreakerState {
  failures: number;
  openUntil: number;
  lastError?: string;
}

const BREAKER_THRESHOLD = 2;
const BREAKER_COOLDOWN_MS = 5 * 60 * 1000; // 5 minutes
const breakers = new Map<string, BreakerState>();

function isCircuitOpen(key: string): boolean {
  const st = breakers.get(key);
  if (!st) return false;
  if (Date.now() < st.openUntil) return true;
  // Half-open: allow probe after cooldown
  st.failures = Math.max(0, BREAKER_THRESHOLD - 1);
  st.openUntil = 0;
  return false;
}

function recordSuccess(key: string): void {
  breakers.delete(key);
}

function recordFailure(key: string, reason: string, fastTrip = false): void {
  const st = breakers.get(key) || { failures: 0, openUntil: 0 };
  st.failures = fastTrip ? BREAKER_THRESHOLD : st.failures + 1;
  st.lastError = reason;
  if (st.failures >= BREAKER_THRESHOLD) {
    st.openUntil = Date.now() + BREAKER_COOLDOWN_MS;
    console.warn(
      `[JioSaavn CircuitBreaker] Opened circuit for ${key} for 5m (${reason})`,
    );
  }
  breakers.set(key, st);
}

export function getProviderHealth() {
  const wrapperBases = getConfiguredWrappers();
  return {
    directEndpoint: JIOSAAVN_DIRECT,
    directCircuitOpen: isCircuitOpen("direct"),
    wrappers: wrapperBases.map((w) => ({
      base: w,
      circuitOpen: isCircuitOpen(w),
      lastError: breakers.get(w)?.lastError || null,
    })),
  };
}

function getConfiguredWrappers(): string[] {
  const candidates = [
    process.env.JIOSAAVN_API,
    process.env.JIOSAAVN_API_PRIMARY,
    process.env.JIOSAAVN_API_FALLBACK,
  ]
    .filter((u): u is string => Boolean(u && u.trim()))
    .map((u) => u.trim().replace(/\/$/, ""));

  return Array.from(new Set(candidates));
}

// ── Types ──────────────────────────────────────────────────────
export interface JioSaavnSong {
  id: string;
  name: string;
  type: string;
  year: string;
  duration: number;
  language: string;
  image: { quality: string; url: string }[];
  downloadUrl: { quality: string; url: string }[];
  artists: {
    primary: {
      id: string;
      name: string;
      image: { quality: string; url: string }[];
    }[];
    featured: { id: string; name: string }[];
    all: { id: string; name: string; role: string }[];
  };
  album: { id: string; name: string; url: string };
  url: string;
  hasLyrics: boolean;
  label: string;
  artist_map?: {
    primary_artists: { id: string; name: string; url: string; image: any[] }[];
    featured_artists: any[];
    artists: any[];
  };
}

export interface Song {
  id: string;
  name: string;
  primaryArtists: string;
  image: string;
  album: string;
  albumId: string;
  duration: number;
  language: string;
  year: string;
  releaseDate?: string;
  label?: string;
  streamUrl: string | null;
  downloadUrl: Array<{ quality: string; url: string }> | null;
  playCount: number;
  url: string;
}

// Tracks active user queries to prioritize user searches over background tasks
let activeUserQueries = 0;
export function markUserQueryStart() {
  activeUserQueries++;
}
export function markUserQueryEnd() {
  activeUserQueries = Math.max(0, activeUserQueries - 1);
}
export function hasActiveUserQueries() {
  return activeUserQueries > 0;
}

// ── HTML Entity Decoder ────────────────────────────────────────
export function decodeHtmlEntities(text: string): string {
  if (!text) return "";
  const entities: Record<string, string> = {
    "&quot;": '"',
    "&amp;": "&",
    "&#039;": "'",
    "&#x27;": "'",
    "&lt;": "<",
    "&gt;": ">",
    "&nbsp;": " ",
  };
  return text.replace(
    /&quot;|&amp;|&#039;|&#x27;|&lt;|&gt;|&nbsp;/g,
    (match) => entities[match] || match,
  );
}

function upscaleImageUrl(img: any): string {
  if (!img) return "/placeholder.png";
  if (typeof img === "string") {
    return img.replace(/\b(50|150|175)x\1\b/g, "500x500");
  }
  if (Array.isArray(img) && img.length > 0) {
    const i500 = img.find((i: any) => i?.quality === "500x500");
    const i150 = img.find((i: any) => i?.quality === "150x150");
    const u =
      i500?.url ||
      i500?.link ||
      i150?.url ||
      i150?.link ||
      img[img.length - 1]?.url ||
      img[img.length - 1]?.link ||
      "";
    if (u) return String(u).replace(/\b(50|150|175)x\1\b/g, "500x500");
  }
  return "/placeholder.png";
}

// ── Direct JioSaavn Fetcher ────────────────────────────────────
async function fetchDirect(url: string, timeout = DIRECT_TIMEOUT): Promise<any> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        "User-Agent": "Mozilla/5.0",
        Referer: "https://www.jiosaavn.com/",
        Accept: "application/json, text/plain, */*",
      },
    });
    if (!res.ok) {
      if (res.status === 403 || res.status >= 500) {
        recordFailure("direct", `HTTP ${res.status}`);
      }
      return null;
    }

    const text = await res.text();
    if (!text || text.length < 2) return null;
    const trimmed = text.trim();
    if (trimmed.startsWith("<")) {
      recordFailure("direct", "HTML/Cloudflare challenge page");
      return null;
    }

    const parsed = JSON.parse(trimmed);
    recordSuccess("direct");
    return parsed;
  } catch (err: any) {
    recordFailure("direct", err?.name === "AbortError" ? "timeout" : (err?.message || "fetch error"));
    return null;
  } finally {
    clearTimeout(t);
  }
}

async function fetchDirectCall(
  call: string,
  params: Record<string, string | number>,
  opts: { v4?: boolean; includeCtx?: boolean; timeout?: number } = {},
): Promise<any> {
  if (isCircuitOpen("direct")) return null;

  const sp = new URLSearchParams();
  sp.set("__call", call);
  sp.set("_format", "json");
  sp.set("_marker", "0");
  if (opts.includeCtx !== false) {
    sp.set("ctx", "web6dot0");
  }
  if (opts.v4) {
    sp.set("api_version", "4");
  }
  for (const [k, v] of Object.entries(params)) {
    sp.set(k, String(v));
  }

  return fetchDirect(`${JIOSAAVN_DIRECT}?${sp.toString()}`, opts.timeout ?? DIRECT_TIMEOUT);
}

// ── Wrapper Fetcher with Per-Host Circuit Breaker ──────────────
async function fetchWithRetry(
  url: string,
  attempts = 2,
  timeout = REQUEST_TIMEOUT,
): Promise<any> {
  const isUserQuery = hasActiveUserQueries();
  const effectiveAttempts = isUserQuery ? attempts : 1;
  const delay = (ms: number) => new Promise((res) => setTimeout(res, ms));

  for (let i = 0; i < effectiveAttempts; i++) {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      i === 0 ? timeout : timeout + 500,
    );

    try {
      const res = await fetch(url, {
        signal: controller.signal,
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        },
      });

      if (res.status === 429) {
        if (isUserQuery && i < effectiveAttempts - 1) {
          await delay(400);
          continue;
        }
        throw new Error("HTTP 429");
      }

      if (!res.ok) {
        if (res.status >= 500 && i < effectiveAttempts - 1) {
          await delay(300 * (i + 1));
          continue;
        }
        throw new Error(`HTTP ${res.status}`);
      }

      return await res.json();
    } catch (err: any) {
      if (err?.name === "AbortError" && i < effectiveAttempts - 1) continue;
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

const fetchSafe = async (urlOrPath: string, attempts = 2): Promise<any> => {
  const wrappers = getConfiguredWrappers();
  if (wrappers.length === 0) return null;

  let subpath = urlOrPath;
  const stripBases = [
    ...wrappers,
    "https://jiosavan-api2.vercel.app/api",
    "https://saavn.sumit.co/api",
    "https://jiosaavn.rajputhemant.dev",
  ];
  for (const base of stripBases) {
    if (subpath.startsWith(base)) {
      subpath = subpath.slice(base.length);
      break;
    }
  }
  if (!subpath.startsWith("/")) subpath = "/" + subpath;

  for (const wrapperBase of wrappers) {
    if (isCircuitOpen(wrapperBase)) continue;
    try {
      const res = await fetchWithRetry(`${wrapperBase}${subpath}`, attempts);
      if (res && res.success !== false) {
        recordSuccess(wrapperBase);
        return res;
      }
      recordFailure(wrapperBase, res?.message || "unsuccessful payload");
    } catch (err: any) {
      const msg = err?.message || "network error";
      const isHardLimit = msg.includes("402") || msg.includes("429") || msg.includes("403");
      recordFailure(wrapperBase, msg, isHardLimit);
    }
  }

  return null;
};

// ─── CANONICAL TYPE AND NORMALIZATION ───────────────────────────────────────
export function normalizeSongToCanonical(raw: any): Song | null {
  if (!raw) return null;
  const id = String(raw.id || raw.songId || "").trim();
  if (!id) return null;

  const mi = raw.more_info || {};

  // ── Artists ──────────────────────────────────────────────────
  let primaryArtists = "";
  if (typeof raw.primaryArtists === "string" && raw.primaryArtists) {
    primaryArtists = raw.primaryArtists;
  } else if (typeof raw.primary_artists === "string" && raw.primary_artists) {
    primaryArtists = raw.primary_artists;
  } else if (typeof raw.singers === "string" && raw.singers) {
    primaryArtists = raw.singers;
  } else if (Array.isArray(raw.artists?.primary)) {
    primaryArtists = raw.artists.primary
      .map((a: any) => (typeof a === "string" ? a : a?.name || ""))
      .filter(Boolean)
      .join(", ");
  } else if (Array.isArray(mi.artistMap?.primary_artists) && mi.artistMap.primary_artists.length > 0) {
    primaryArtists = mi.artistMap.primary_artists
      .map((a: any) => a?.name || "")
      .filter(Boolean)
      .join(", ");
  } else if (Array.isArray(raw.artistMap?.primary_artists) && raw.artistMap.primary_artists.length > 0) {
    primaryArtists = raw.artistMap.primary_artists
      .map((a: any) => a?.name || "")
      .filter(Boolean)
      .join(", ");
  } else if (Array.isArray(mi.artistMap?.artists) && mi.artistMap.artists.length > 0) {
    const singers = mi.artistMap.artists.filter((a: any) => a?.role === "singer" || a?.role === "singers");
    const chosen = singers.length > 0 ? singers : mi.artistMap.artists.slice(0, 3);
    primaryArtists = chosen.map((a: any) => a?.name || "").filter(Boolean).join(", ");
  } else if (typeof mi.music === "string" && mi.music) {
    primaryArtists = mi.music;
  } else if (typeof raw.subtitle === "string" && raw.subtitle) {
    // v4 subtitle format is typically "Artist 1, Artist 2 - Album Name"
    primaryArtists = raw.subtitle.split(" - ")[0] || "";
  }

  // ── Stream URL & Download URLs ───────────────────────────────
  let streamUrl: string | null =
    typeof raw.streamUrl === "string" && raw.streamUrl.startsWith("http")
      ? raw.streamUrl.replace(/&amp;/g, "&")
      : null;

  let resolvedDownloadUrl: Array<{ quality: string; url: string }> | null = null;

  if (Array.isArray(raw.downloadUrl) && raw.downloadUrl.length > 0) {
    const cleaned = raw.downloadUrl
      .map((entry: any) => ({
        quality: String(entry?.quality || ""),
        url: String(entry?.url || entry?.link || "").replace(/&amp;/g, "&"),
      }))
      .filter((e: any) => e.url && e.url !== "null" && e.url.startsWith("http"));

    if (cleaned.length > 0) {
      resolvedDownloadUrl = cleaned;
      if (!streamUrl) {
        const ORDER = ["320kbps", "160kbps", "96kbps", "48kbps", "12kbps"];
        for (const q of ORDER) {
          const entry = cleaned.find((d: any) => d.quality === q);
          if (entry) {
            streamUrl = entry.url;
            break;
          }
        }
        if (!streamUrl) streamUrl = cleaned[cleaned.length - 1].url;
      }
    }
  }

  const encUrl = raw.encrypted_media_url || mi.encrypted_media_url;
  const flag320 = raw["320kbps"] ?? mi["320kbps"];
  const allow320 = flag320 !== "false" && flag320 !== false;

  if ((!streamUrl || !resolvedDownloadUrl) && encUrl) {
    const decryptedLinks = createDownloadLinksFromEncrypted(encUrl, allow320);
    if (decryptedLinks.length > 0) {
      if (!resolvedDownloadUrl) resolvedDownloadUrl = decryptedLinks;
      if (!streamUrl) {
        const best =
          decryptedLinks.find((d) => d.quality === "320kbps") ||
          decryptedLinks.find((d) => d.quality === "160kbps") ||
          decryptedLinks[decryptedLinks.length - 1];
        if (best) streamUrl = best.url;
      }
    }
  }

  const medUrl = raw.media_url || mi.media_url;
  if (!streamUrl && typeof medUrl === "string" && medUrl.startsWith("http")) {
    streamUrl = decodeHtmlEntities(medUrl);
  }

  // ── Album & Duration & Release Date ──────────────────────────
  const albumName =
    typeof raw.album === "object"
      ? raw.album?.name || raw.album?.title || ""
      : raw.album || mi.album || "";
  const albumId =
    typeof raw.album === "object"
      ? raw.album?.id || ""
      : raw.albumId || raw.albumid || mi.album_id || "";

  const duration = Number(raw.duration ?? mi.duration) || 0;
  const releaseDateRaw = raw.releaseDate || raw.release_date || mi.release_date;

  // ── Play count ───────────────────────────────────────────────
  const playCount = Math.max(
    0,
    parseInt(String(raw.play_count || raw.playCount || "0"), 10) || 0,
  );

  return {
    id,
    name: decodeHtmlEntities(raw.name || raw.title || raw.song || "Unknown"),
    primaryArtists: decodeHtmlEntities(primaryArtists.trim()),
    image: upscaleImageUrl(raw.image),
    album: decodeHtmlEntities(String(albumName)),
    albumId: String(albumId || ""),
    duration,
    language: String(raw.language || mi.language || "").toLowerCase(),
    year: String(raw.year || ""),
    releaseDate: releaseDateRaw ? String(releaseDateRaw) : undefined,
    label: decodeHtmlEntities(String(raw.label || mi.label || "")).trim(),
    streamUrl,
    downloadUrl: resolvedDownloadUrl,
    playCount,
    url: raw.url || raw.perma_url || "",
  };
}

const pendingCatalogUpserts = new Map<string, CatalogUpsertItem>();
let catalogFlushTimer: ReturnType<typeof setTimeout> | null = null;

function flushCatalogUpserts(): void {
  catalogFlushTimer = null;
  if (pendingCatalogUpserts.size === 0) return;
  const batch = Array.from(pendingCatalogUpserts.values()).slice(0, 200);
  for (const it of batch) {
    if (it.song?.id) pendingCatalogUpserts.delete(it.song.id);
  }
  upsertCatalogSongs(batch).catch(() => {});
  if (pendingCatalogUpserts.size > 0) {
    catalogFlushTimer = setTimeout(flushCatalogUpserts, 500);
    catalogFlushTimer.unref?.();
  }
}

function queueCatalogUpserts(items: CatalogUpsertItem[]): void {
  for (const it of items) {
    if (it.song?.id && pendingCatalogUpserts.size < 500) {
      pendingCatalogUpserts.set(it.song.id, it);
    }
  }
  if (!catalogFlushTimer && pendingCatalogUpserts.size > 0) {
    catalogFlushTimer = setTimeout(flushCatalogUpserts, 1200);
    catalogFlushTimer.unref?.();
  }
}

function normalizeAndPersistCatalog(raws: any[]): Song[] {
  const songs: Song[] = [];
  const catalogItems: CatalogUpsertItem[] = [];

  for (const r of raws || []) {
    try {
      const s = normalizeSongToCanonical(r);
      if (s && s.id) {
        songs.push(s);
        const enc = r?.encrypted_media_url || r?.more_info?.encrypted_media_url;
        const flag320 = r?.["320kbps"] ?? r?.more_info?.["320kbps"];
        const has320kbps = flag320 !== "false" && flag320 !== false;
        if (s.streamUrl || (s.downloadUrl && s.downloadUrl.length > 0)) {
          catalogItems.push({ song: s, encryptedMediaUrl: enc, has320kbps });
        }
      }
    } catch {
      // skip malformed item
    }
  }

  if (catalogItems.length > 0) {
    queueCatalogUpserts(catalogItems);
  }

  return songs;
}

export function normalizeSongsToCanonical(raws: any[]): Song[] {
  return normalizeAndPersistCatalog(raws);
}

export async function getTopCatalogSongsByLanguages(
  langs: string[] = [],
  limit = 25,
): Promise<Song[]> {
  if (SongCatalog.db?.readyState !== 1) return [];
  try {
    const cleanLangs = langs.map((l) => l.toLowerCase().trim()).filter(Boolean);
    const filter = cleanLangs.length > 0 ? { language: { $in: cleanLangs } } : {};
    const docs = await SongCatalog.find(filter)
      .sort({ playCount: -1, lastResolvedAt: -1 })
      .limit(limit)
      .lean();

    const mapped = docs.map((d) => catalogDocToSong(d)).filter((s): s is Song => Boolean(s));
    if (mapped.length > 0 || cleanLangs.length === 0) return mapped;

    // Fallback across all languages if language filter has no catalog entries yet
    const anyDocs = await SongCatalog.find({})
      .sort({ playCount: -1, lastResolvedAt: -1 })
      .limit(limit)
      .lean();
    return anyDocs.map((d) => catalogDocToSong(d)).filter((s): s is Song => Boolean(s));
  } catch {
    return [];
  }
}

const CATALOG_STOPWORDS = new Set([
  "song",
  "songs",
  "hit",
  "hits",
  "from",
  "the",
  "and",
  "for",
  "with",
  "movie",
  "movies",
  "film",
  "films",
  "playlist",
  "best",
  "top",
  "latest",
  "new",
  "music",
  "track",
  "tracks",
  "all",
  "sad",
  "party",
  "chill",
  "workout",
  "gym",
  "romantic",
]);

export async function searchCatalogSongs(
  queries: string[],
  limit = 30,
): Promise<Song[]> {
  if (SongCatalog.db?.readyState !== 1) return [];
  const cleanQueries = queries
    .map((q) => (q || "").trim())
    .filter((q) => q.length >= 2);
  if (cleanQueries.length === 0) return [];

  const runSearch = async (): Promise<Song[]> => {
    const seenIds = new Set<string>();
    const collectedDocs: any[] = [];

    // 1. Fast MongoDB $text lookup using meaningful non-stopword tokens only
    try {
      const meaningfulTokens = Array.from(
        new Set(
          cleanQueries
            .slice(0, 3)
            .join(" ")
            .toLowerCase()
            .split(/\s+/)
            .map((w) => w.replace(/[^a-z0-9']/gi, ""))
            .filter((w) => w.length >= 2 && !CATALOG_STOPWORDS.has(w)),
        ),
      );
      if (meaningfulTokens.length > 0) {
        const textDocs = await SongCatalog.find(
          { $text: { $search: meaningfulTokens.join(" ") } },
          { score: { $meta: "textScore" } },
        )
          .sort({ score: { $meta: "textScore" }, playCount: -1 })
          .limit(limit)
          .lean();
        // Prefer title/artist matches over compilation-album-only matches
        textDocs.sort((a: any, b: any) => {
          const aHit = meaningfulTokens.some((t) =>
            `${a?.name || ""} ${a?.primaryArtists || ""}`.toLowerCase().includes(t),
          )
            ? 1
            : 0;
          const bHit = meaningfulTokens.some((t) =>
            `${b?.name || ""} ${b?.primaryArtists || ""}`.toLowerCase().includes(t),
          )
            ? 1
            : 0;
          return bHit - aHit;
        });
        for (const doc of textDocs) {
          if (doc?.songId && !seenIds.has(doc.songId)) {
            seenIds.add(doc.songId);
            collectedDocs.push(doc);
          }
        }
      }
    } catch {
      // $text index may still be building on first boot; fall through to regex fallback
    }

    // 2. Multi-token AND regex lookup prioritizing title/artist first, album only as fallback
    for (const includeAlbum of [false, true]) {
      if (includeAlbum && collectedDocs.length >= 8) break;
      for (const qItem of cleanQueries.slice(0, 3)) {
        if (collectedDocs.length >= Math.min(limit, 15)) break;
        const tokens = qItem
          .toLowerCase()
          .split(/\s+/)
          .filter((t) => t.length >= 2 && !CATALOG_STOPWORDS.has(t))
          .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
          .slice(0, 4);

        if (tokens.length === 0) continue;
        const andConditions = tokens.map((tok) => {
          const rx =
            tok.length <= 4 ? new RegExp(`\\b${tok}\\b`, "i") : new RegExp(tok, "i");
          return includeAlbum
            ? { $or: [{ name: rx }, { primaryArtists: rx }, { album: rx }] }
            : { $or: [{ name: rx }, { primaryArtists: rx }] };
        });
        const regexDocs = await SongCatalog.find({ $and: andConditions })
          .sort({ playCount: -1 })
          .limit(limit)
          .lean();
        for (const doc of regexDocs) {
          if (doc?.songId && !seenIds.has(doc.songId)) {
            seenIds.add(doc.songId);
            collectedDocs.push(doc);
          }
        }
      }
    }

    return collectedDocs
      .map((d) => catalogDocToSong(d))
      .filter((s): s is Song => Boolean(s))
      .slice(0, limit);
  };

  try {
    return await Promise.race([
      runSearch(),
      new Promise<Song[]>((resolve) => setTimeout(() => resolve([]), 1500)),
    ]);
  } catch {
    return [];
  }
}

function catalogDocToSong(doc: any): Song | null {
  if (!doc?.songId) return null;
  let downloadUrl: Array<{ quality: string; url: string }> = Array.isArray(doc.downloadUrl)
    ? doc.downloadUrl.filter((d: any) => d?.url?.startsWith("http"))
    : [];
  let streamUrl: string | null =
    typeof doc.streamUrl === "string" && doc.streamUrl.startsWith("http")
      ? doc.streamUrl
      : null;

  if (doc.encryptedMediaUrl && downloadUrl.length === 0) {
    downloadUrl = createDownloadLinksFromEncrypted(
      doc.encryptedMediaUrl,
      doc.has320kbps !== false,
    );
  }
  if (!streamUrl && downloadUrl.length > 0) {
    const best =
      downloadUrl.find((d) => d.quality === "320kbps") ||
      downloadUrl.find((d) => d.quality === "160kbps") ||
      downloadUrl[downloadUrl.length - 1];
    streamUrl = best?.url || null;
  }

  return {
    id: String(doc.songId),
    name: doc.name || "Unknown",
    primaryArtists: doc.primaryArtists || "",
    image: doc.image || "/placeholder.png",
    album: doc.album || "",
    albumId: doc.albumId || "",
    duration: Number(doc.duration) || 0,
    language: doc.language || "",
    year: doc.year || "",
    releaseDate: doc.releaseDate,
    streamUrl,
    downloadUrl: downloadUrl.length > 0 ? downloadUrl : null,
    playCount: Number(doc.playCount) || 0,
    url: doc.url || "",
  };
}

// ───────────────────────────────────────────────────────────────
// HYBRID SEARCH — Direct jiosaavn.com first + wrapper fallback
// ───────────────────────────────────────────────────────────────
export async function searchSongsHybrid(
  query: string,
  limit = 20,
  knownArtist?: string | null,
): Promise<Song[]> {
  const q = query.trim();
  if (!q) return [];

  const n = Math.min(limit, 50);

  const [directRes, wrapperRes] = await Promise.all([
    fetchDirectCall("search.getResults", { n, p: 1, q }, { v4: true }),
    getConfiguredWrappers().length > 0
      ? fetchSafe(`/search/songs?query=${encodeURIComponent(q)}&limit=${n}`)
      : Promise.resolve(null),
  ]);

  const rawDirect: any[] = directRes?.results || [];
  const rawWrapper: any[] = wrapperRes?.data?.results || wrapperRes?.results || [];

  if (rawDirect.length > 0) {
    const seen = new Set<string>(rawDirect.map((s: any) => String(s.id || "")));
    const combined = [...rawDirect];
    for (const s of rawWrapper) {
      const id = String(s.id || "");
      if (id && !seen.has(id)) {
        seen.add(id);
        combined.push(s);
      }
    }
    return normalizeSongsToCanonical(combined).slice(0, limit);
  }

  if (rawWrapper.length > 0) {
    return normalizeSongsToCanonical(rawWrapper).slice(0, limit);
  }

  if (knownArtist) {
    const enrichedDirect = await fetchDirectCall(
      "search.getResults",
      { n: 30, p: 1, q: `${q} ${knownArtist}` },
      { v4: true },
    );
    const directRaws = enrichedDirect?.results || [];
    if (directRaws.length > 0) {
      return normalizeSongsToCanonical(directRaws).slice(0, limit);
    }

    const enrichedWrapper = await fetchSafe(
      `/search/songs?query=${encodeURIComponent(`${q} ${knownArtist}`)}&limit=30`,
    );
    const raws = enrichedWrapper?.data?.results || enrichedWrapper?.results || [];
    return normalizeSongsToCanonical(raws).slice(0, limit);
  }

  return [];
}

// ── Direct-first Song Search (used across recs, dailyMix, searchEnhancer) ──
export async function searchSongs(
  query: string,
  limit = 50,
  page = 1,
): Promise<Song[]> {
  const q = query.trim();
  if (!q) return [];
  const n = Math.min(limit, 50);

  const direct = await fetchDirectCall(
    "search.getResults",
    { n, p: page, q },
    { v4: true },
  );
  const directResults: any[] = direct?.results || [];
  if (directResults.length > 0) {
    return normalizeSongsToCanonical(directResults).slice(0, limit);
  }

  const data = await fetchSafe(
    `/search/songs?query=${encodeURIComponent(q)}&limit=${limit}&page=${page}`,
  );
  const wrapperResults = data?.data?.results || data?.results || [];
  return normalizeSongsToCanonical(wrapperResults).slice(0, limit);
}

// ── Album Search ───────────────────────────────────────────────
export async function searchAlbums(query: string, limit = 50): Promise<any[]> {
  const q = query.trim();
  if (!q) return [];
  const n = Math.min(limit, 50);

  const direct = await fetchDirectCall(
    "search.getAlbumResults",
    { n, p: 1, q },
    { v4: true },
  );
  const directResults: any[] = direct?.results || [];
  if (directResults.length > 0) {
    return directResults.map((album: any) => {
      const mi = album.more_info || {};
      const primaryFromMap = Array.isArray(mi.artistMap?.primary_artists)
        ? mi.artistMap.primary_artists.map((x: any) => x.name).filter(Boolean).join(", ")
        : "";
      return {
        id: String(album.id || ""),
        name: decodeHtmlEntities(album.title || album.name || ""),
        image: upscaleImageUrl(album.image),
        year: String(album.year || ""),
        primaryArtists: decodeHtmlEntities(
          primaryFromMap || mi.music || album.subtitle || "Various Artists",
        ),
        url: album.perma_url || album.url || "",
      };
    });
  }

  const data = await fetchSafe(
    `/search/albums?query=${encodeURIComponent(q)}&limit=${limit}`,
  );
  const results = data?.data?.results || data?.results || [];
  return results.map((album: any) => ({
    ...album,
    name: decodeHtmlEntities(album.name || album.title),
    primaryArtists: decodeHtmlEntities(
      album.primaryArtists ||
        album.artist ||
        (Array.isArray(album.artists?.primary)
          ? album.artists.primary.map((x: any) => x.name).join(", ")
          : "") ||
        album.music ||
        album.subtitle ||
        "Various Artists",
    ),
  }));
}

const SPAM_OR_LABEL_ARTIST_PATTERNS = [
  "super cassettes",
  "t-series",
  "sony music",
  "zee music",
  "saregama",
  "tips official",
  "speed records",
  "luxebeats",
  "magic records",
  "soave records",
  "17diamonds",
  "vibe network",
  "vibes network",
  "8-bit arcade",
  "arcade player",
  "enmity nyhc",
  "sound tower",
  "midnight library",
  "piano dreams",
  "cover kingdom",
  "karaoke hits",
  "relaxing covers",
  "stillsilent",
];

const SONG_TITLE_MIRROR_NAMES = new Set([
  "shape of you",
  "blinding lights",
  "the blinding lights",
  "despacito",
  "starboy",
  "levitating",
  "anti-hero",
  "kesariya",
  "tum hi ho",
  "believer",
  "faded",
  "closer",
  "espresso",
]);

const SPAM_ARTIST_SUFFIX_REGEX =
  /\b(noises?|sound effects?|tribute|karaoke|lullab(?:y|ies)|8d|nightcore|slowed|reverb|ringtone|music box|cover band|cover masters|cover kingdom|lo-?fi beats?|chill beats?|piano covers?|instrumental covers?)\b/i;

export function isSpamOrLabelArtist(rawName: string): boolean {
  const lower = decodeHtmlEntities(rawName || "").trim().toLowerCase();
  if (!lower) return true;
  if (SPAM_OR_LABEL_ARTIST_PATTERNS.some((p) => lower.includes(p))) return true;
  if (SPAM_ARTIST_SUFFIX_REGEX.test(lower)) return true;
  if (
    SONG_TITLE_MIRROR_NAMES.has(lower) ||
    Array.from(SONG_TITLE_MIRROR_NAMES).some((t) => lower.startsWith(`${t} `))
  ) {
    return true;
  }
  return false;
}

export function rankArtists(query: string, artists: any[]): any[] {
  if (!Array.isArray(artists) || artists.length <= 1) return artists || [];
  const qLower = (query || "").trim().toLowerCase();
  if (!qLower) return artists;

  const scoreArtist = (a: any): number => {
    const rawName = decodeHtmlEntities(a.name || a.title || "").trim();
    const nameLower = rawName.toLowerCase();
    let score = 0;

    if (isSpamOrLabelArtist(rawName)) {
      score -= 140;
    }

    const imgUrl = Array.isArray(a.image)
      ? String(a.image[0]?.url || a.image[0]?.link || "")
      : String(a.image || "");
    if (!imgUrl || imgUrl.includes("artist-default") || imgUrl.includes("/placeholder")) {
      score -= 30;
    }

    const followers = Number(a.follower_count || a.followers || 0);
    if (followers > 0) {
      score += Math.min(45, Math.round(Math.log10(followers + 1) * 7));
    }

    const isCombined =
      /[|/&,]|\b(feat|ft|featuring)\b/i.test(rawName) ||
      /\s+x\s+/i.test(rawName);

    const firstSegment = rawName
      .split(/[|/&,]|\s+(?:feat|ft|featuring|x)\s+/i)[0]
      .trim()
      .toLowerCase();

    if (nameLower === qLower) {
      score += 100;
    } else if (firstSegment === qLower) {
      score += 70;
    } else if (nameLower.startsWith(qLower)) {
      score += 40;
    } else if (nameLower.includes(qLower)) {
      score += 20;
    }

    if (isCombined) {
      score -= 80;
    }

    return score;
  };

  return [...artists].sort((a, b) => scoreArtist(b) - scoreArtist(a));
}

// ── Artist Search ──────────────────────────────────────────────
export async function searchArtists(query: string, limit = 10): Promise<any[]> {
  const q = query.trim();
  if (!q) return [];
  const n = Math.min(limit, 30);

  const direct = await fetchDirectCall(
    "search.getArtistResults",
    { n, p: 1, q },
    { v4: true },
  );
  const directResults: any[] = direct?.results || [];
  if (directResults.length > 0) {
    const mapped = directResults.map((artist: any) => ({
      id: String(artist.id || ""),
      name: decodeHtmlEntities(artist.name || artist.title || ""),
      image: upscaleImageUrl(artist.image),
      url: artist.perma_url || artist.url || "",
      type: "artist",
    }));
    return rankArtists(q, mapped).slice(0, limit);
  }

  const data = await fetchSafe(
    `/search/artists?query=${encodeURIComponent(q)}&limit=${limit}`,
  );
  const results = data?.data?.results || data?.results || [];
  const mapped = results.map((artist: any) => ({
    ...artist,
    name: decodeHtmlEntities(artist.name || artist.title),
  }));
  return rankArtists(q, mapped);
}

// ── Playlist Search & Songs ────────────────────────────────────
export async function searchPlaylists(query: string, limit = 10): Promise<any[]> {
  const q = query.trim();
  if (!q) return [];
  const n = Math.min(limit, 30);

  const direct = await fetchDirectCall(
    "search.getPlaylistResults",
    { n, p: 1, q },
    { v4: true },
  );
  const directResults: any[] = direct?.results || [];
  if (directResults.length > 0) {
    return directResults.map((pl: any) => ({
      id: String(pl.id || ""),
      name: decodeHtmlEntities(pl.title || pl.name || ""),
      image: upscaleImageUrl(pl.image),
      url: pl.perma_url || pl.url || "",
      songCount: Number(pl.more_info?.song_count) || 0,
    }));
  }

  const data = await fetchSafe(
    `/search/playlists?query=${encodeURIComponent(q)}&limit=${limit}`,
  );
  const results = data?.data?.results || data?.results || [];
  return results.map((playlist: any) => ({
    ...playlist,
    name: decodeHtmlEntities(playlist.name || playlist.title),
  }));
}

export async function getPlaylistSongs(playlistId: string): Promise<Song[]> {
  if (!playlistId) return [];

  const direct = await fetchDirectCall(
    "playlist.getDetails",
    { listid: playlistId, n: 100, p: 1 },
    { v4: true },
  );
  const directList: any[] = direct?.list || direct?.songs || [];
  if (Array.isArray(directList) && directList.length > 0) {
    return normalizeSongsToCanonical(directList);
  }

  const data = await fetchSafe(`/playlists?id=${playlistId}`);
  const wrapperSongs = data?.data?.songs || data?.songs || [];
  return normalizeSongsToCanonical(wrapperSongs);
}

// ── Album Details & Songs ──────────────────────────────────────
export async function getAlbumDetails(albumId: string): Promise<any> {
  const cleanId = String(albumId || "").trim();
  if (!cleanId) return null;

  return cache.getOrSet(
    `jiosaavn:album:${cleanId}`,
    1800,
    async () => {
      const direct = await fetchDirectCall(
        "content.getAlbumDetails",
        { albumid: cleanId },
        { v4: true },
      );
      if (direct && (direct.id || direct.title || Array.isArray(direct.list))) {
        const songs = normalizeSongsToCanonical(direct.list || direct.songs || []);
        const primaryArtists = Array.isArray(direct.more_info?.artistMap?.primary_artists)
          ? direct.more_info.artistMap.primary_artists
              .map((a: any) => a.name)
              .filter(Boolean)
              .join(", ")
          : direct.subtitle || "";

        return {
          id: String(direct.id || cleanId),
          name: decodeHtmlEntities(direct.title || direct.name || ""),
          image: upscaleImageUrl(direct.image),
          year: String(direct.year || ""),
          primaryArtists: decodeHtmlEntities(primaryArtists),
          subtitle: decodeHtmlEntities(direct.subtitle || ""),
          url: direct.perma_url || "",
          songs,
        };
      }

      const data = await fetchSafe(`/albums?id=${cleanId}`);
      return data?.data || data || null;
    },
    (val) => Boolean(val && (val.id || val.name)),
  );
}

export async function getAlbumSongs(albumId: string): Promise<Song[]> {
  const details = await getAlbumDetails(albumId);
  return normalizeSongsToCanonical(details?.songs || []);
}

export async function fetchAlbumSongs(id: string): Promise<Song[]> {
  return getAlbumSongs(id);
}

// ─── Batch Song Fetching by IDs (Direct + Wrapper + SongCatalog) ───
async function fetchSongsBatchFromDirect(ids: string[]): Promise<Song[]> {
  if (ids.length === 0) return [];
  const CHUNK_SIZE = 20;
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
    chunks.push(ids.slice(i, i + CHUNK_SIZE));
  }

  const settled = await Promise.allSettled(
    chunks.map((c) =>
      fetchDirectCall(
        "song.getDetails",
        { pids: c.join(",") },
        { v4: true },
      ),
    ),
  );

  const raws: any[] = [];
  for (const r of settled) {
    if (r.status === "fulfilled" && r.value) {
      const list = Array.isArray(r.value.songs)
        ? r.value.songs
        : Array.isArray(r.value)
          ? r.value
          : [];
      raws.push(...list);
    }
  }

  return normalizeSongsToCanonical(raws);
}

export async function fetchSongsByIds(ids: string[]): Promise<Song[]> {
  const cleanIds = Array.from(new Set(ids.map((id) => String(id).trim()).filter(Boolean)));
  if (!cleanIds.length) return [];

  const songMap = new Map<string, Song>();

  // 1. Direct JioSaavn batch lookup
  const directSongs = await fetchSongsBatchFromDirect(cleanIds);
  for (const s of directSongs) {
    songMap.set(s.id, s);
  }

  // 2. Configured wrapper fallback for any missing IDs
  let missingIds = cleanIds.filter((id) => !songMap.has(id));
  if (missingIds.length > 0 && getConfiguredWrappers().length > 0) {
    const batchData = await fetchSafe(`/songs?ids=${encodeURIComponent(missingIds.join(","))}`);
    const rawList = batchData?.data || batchData || [];
    if (Array.isArray(rawList)) {
      for (const s of normalizeSongsToCanonical(rawList)) {
        songMap.set(s.id, s);
      }
    }
  }

  // 3. MongoDB SongCatalog fallback for any still-missing IDs
  missingIds = cleanIds.filter((id) => !songMap.has(id));
  if (missingIds.length > 0) {
    const catalogDocs = await findCatalogSongsByIds(missingIds);
    for (const doc of catalogDocs) {
      const s = catalogDocToSong(doc);
      if (s) songMap.set(s.id, s);
    }
  }

  return cleanIds.map((id) => songMap.get(id)).filter((s): s is Song => Boolean(s));
}

export async function getSongsDetailsBatch(ids: string[]): Promise<Song[]> {
  return fetchSongsByIds(ids);
}

// ─── Single Song Lookup by ID (Redis -> Direct -> Wrapper -> SongCatalog) ───
export async function getSongDetails(id: string): Promise<any> {
  const cleanId = String(id || "").trim();
  if (!cleanId) return null;

  const cacheKey = `song:v3:${cleanId}`;
  try {
    const cached = await redisGet(cacheKey);
    if (cached) {
      const parsed = JSON.parse(cached);
      if (parsed && (parsed.streamUrl || parsed.downloadUrl?.length)) {
        return parsed;
      }
    }
  } catch {
    /* cache miss */
  }

  return cache.singleFlight(cacheKey, async () => {
    // 1. Direct JioSaavn song.getDetails
    const direct = await fetchDirectCall(
      "song.getDetails",
      { pids: cleanId },
      { v4: true },
    );
    const directSong = Array.isArray(direct?.songs) ? direct.songs[0] : null;
    if (directSong) {
      const canonical = normalizeSongsToCanonical([directSong])[0];
      if (canonical) {
        await redisSet(cacheKey, JSON.stringify(canonical), SONG_CACHE_TTL_SEC).catch(() => {});
        return canonical;
      }
    }

    // 2. Wrapper fallback (if configured & circuit closed)
    const wrapperData = await fetchSafe(`/songs/${encodeURIComponent(cleanId)}`);
    const wrapperRaw = Array.isArray(wrapperData?.data)
      ? wrapperData.data[0]
      : wrapperData?.data || wrapperData;
    if (wrapperRaw && (wrapperRaw.id || wrapperRaw.songId)) {
      const canonical = normalizeSongsToCanonical([wrapperRaw])[0];
      if (canonical) {
        await redisSet(cacheKey, JSON.stringify(canonical), SONG_CACHE_TTL_SEC).catch(() => {});
        return canonical;
      }
    }

    // 3. MongoDB SongCatalog fallback (resilient against upstream outage/geo-block)
    const catalogDoc = await findCatalogSongById(cleanId);
    if (catalogDoc) {
      const song = catalogDocToSong(catalogDoc);
      if (song) {
        await redisSet(cacheKey, JSON.stringify(song), 600).catch(() => {});
        return song;
      }
    }

    return null;
  });
}

export async function fetchSongById(id: string): Promise<Song | null> {
  const raw = await getSongDetails(id);
  const song = Array.isArray(raw) ? raw[0] : raw;
  return normalizeSongToCanonical(song);
}

/**
 * Batch-hydrates missing downloadUrl / streamUrl fields on lightweight DB items
 * (likedSongs, playlists, listening history) using MongoDB SongCatalog.
 */
export async function hydrateSongsWithCatalog<
  T extends { id?: string; songId?: string; downloadUrl?: any[] | null; streamUrl?: string | null },
>(items: T[]): Promise<T[]> {
  if (!Array.isArray(items) || items.length === 0) return items;

  const missingIds = Array.from(
    new Set(
      items
        .filter((s) => !Array.isArray(s.downloadUrl) || s.downloadUrl.length === 0)
        .map((s) => String(s.songId || s.id || "").trim())
        .filter(Boolean),
    ),
  );
  if (missingIds.length === 0) return items;

  try {
    const docs = await findCatalogSongsByIds(missingIds);
    const catalogMap = new Map<string, Song>();
    for (const doc of docs) {
      const s = catalogDocToSong(doc);
      if (s && (s.streamUrl || (s.downloadUrl && s.downloadUrl.length > 0))) {
        catalogMap.set(s.id, s);
      }
    }

    for (const item of items) {
      const id = String(item.songId || item.id || "").trim();
      const hydrated = id ? catalogMap.get(id) : undefined;
      if (hydrated && (!Array.isArray(item.downloadUrl) || item.downloadUrl.length === 0)) {
        item.downloadUrl = hydrated.downloadUrl || [];
        if ("streamUrl" in item) {
          item.streamUrl = hydrated.streamUrl;
        }
      }
    }
  } catch {
    // Non-fatal: player falls back to /api/search/stream-url
  }

  return items;
}

// ─── SEARCH ALL — songs + artists + albums in parallel ─────────
export async function searchAll(query: string): Promise<{
  songs: Song[];
  artists: any[];
  albums: any[];
}> {
  const q = query.trim();
  if (!q) return { songs: [], artists: [], albums: [] };

  const [songsRes, artistsRes, albumsRes] = await Promise.allSettled([
    searchSongs(q, 20),
    searchArtists(q, 8),
    searchAlbums(q, 10),
  ]);

  const songs = songsRes.status === "fulfilled" ? songsRes.value : [];
  const artists = artistsRes.status === "fulfilled" ? artistsRes.value : [];
  const albums = albumsRes.status === "fulfilled" ? albumsRes.value : [];

  if (songs.length > 0 || artists.length > 0 || albums.length > 0) {
    return { songs, artists, albums };
  }

  const data = await fetchSafe(`/search?query=${encodeURIComponent(q)}`);
  const d = data?.data || data || {};
  const rawSongs = d?.songs?.results || [];
  const rawArtists = d?.artists?.results || [];
  const rawAlbums = d?.albums?.results || [];
  return {
    songs: normalizeSongsToCanonical(
      rawSongs.map((s: any) => ({
        ...s,
        name: s.name || s.title,
        primaryArtists: s.primaryArtists || s.artists?.primary?.[0]?.name || "",
      })),
    ),
    artists: rawArtists
      .slice(0, 8)
      .map((a: any) => ({
        id: String(a.id || ""),
        name: decodeHtmlEntities(a.name || a.title || a.artist || ""),
        image: upscaleImageUrl(a.image),
        url: a.url || "",
      }))
      .filter((a: any) => a.id),
    albums: rawAlbums
      .slice(0, 10)
      .map((a: any) => ({
        id: String(a.id || ""),
        name: decodeHtmlEntities(a.name || a.title || ""),
        image: upscaleImageUrl(a.image),
        year: String(a.year || ""),
        primaryArtists: decodeHtmlEntities(
          a.primaryArtists ||
            a.artist ||
            (Array.isArray(a.artists?.primary)
              ? a.artists.primary.map((x: any) => x.name).join(", ")
              : "") ||
            a.music ||
            a.subtitle ||
            a.description ||
            "Various Artists",
        ),
        url: a.url || "",
      }))
      .filter((a: any) => a.id),
  };
}

const KNOWN_ARTIST_MAP: Record<string, { name: string; image: string }> = {
  "456269": { name: "A.R. Rahman", image: "https://c.saavncdn.com/artists/A_R_Rahman_500x500.jpg" },
  "459320": { name: "Arijit Singh", image: "https://c.saavncdn.com/artists/Arijit_Singh_002_20230323062147_500x500.jpg" },
  "702776": { name: "Arijit Singh", image: "https://c.saavncdn.com/artists/Arijit_Singh_002_20230323062147_500x500.jpg" },
  "3799917": { name: "Taylor Swift", image: "https://c.saavncdn.com/artists/Taylor_Swift_500x500.jpg" },
  "1433699": { name: "The Weeknd", image: "https://c.saavncdn.com/artists/The_Weeknd_500x500.jpg" },
  "596989": { name: "Anirudh Ravichander", image: "https://c.saavncdn.com/artists/Anirudh_Ravichander_500x500.jpg" },
  "456863": { name: "Anirudh Ravichander", image: "https://c.saavncdn.com/artists/Anirudh_Ravichander_500x500.jpg" },
  "17063328": { name: "Drake", image: "https://c.saavncdn.com/artists/Drake_500x500.jpg" },
  "929381": { name: "Ed Sheeran", image: "https://c.saavncdn.com/artists/Ed_Sheeran_500x500.jpg" },
  "16568113": { name: "Shreya Ghoshal", image: "https://c.saavncdn.com/artists/Shreya_Ghoshal_500x500.jpg" },
};

// ── Artist Songs & Details ─────────────────────────────────────
export async function fetchArtistSongs(
  id: string,
  page = 0,
  pages = 3,
): Promise<Song[]> {
  const startPage = Math.max(0, page);
  const pageCount = Math.min(Math.max(1, pages), 4);
  const pageNums = Array.from({ length: pageCount }, (_, i) => startPage + i);

  const directSettled = await Promise.allSettled(
    pageNums.map((p) =>
      fetchDirectCall(
        "artist.getArtistPageDetails",
        {
          artistId: id,
          n_song: 20,
          n_album: 0,
          page: p,
          sort_order: "desc",
          category: "popularity",
        },
        { v4: true },
      ),
    ),
  );

  const raws: any[] = [];
  const seen = new Set<string>();
  let resolvedArtistName = "";

  for (const r of directSettled) {
    if (r.status !== "fulfilled" || !r.value) continue;
    if (!resolvedArtistName && r.value.name) {
      resolvedArtistName = decodeHtmlEntities(String(r.value.name));
    }
    const list = r.value.topSongs || r.value.songs || [];
    for (const s of Array.isArray(list) ? list : []) {
      const sid = String(s.id || s.songId || "");
      if (sid && !seen.has(sid)) {
        seen.add(sid);
        raws.push(s);
      }
    }
  }

  let songs = normalizeSongsToCanonical(raws);

  // Wrapper fallback if direct returned nothing
  if (songs.length === 0 && getConfiguredWrappers().length > 0) {
    const wrapperPageStart = Math.max(1, page);
    const wrapperResults = await Promise.allSettled(
      Array.from({ length: pageCount }, (_, i) => wrapperPageStart + i).map((p) =>
        fetchSafe(`/artists/${id}/songs?page=${p}&sortBy=popularity&sortOrder=desc`),
      ),
    );
    const wrapperRaws: any[] = [];
    for (const r of wrapperResults) {
      if (r.status !== "fulfilled" || !r.value) continue;
      const list = r.value?.data?.songs || r.value?.songs || r.value?.data || [];
      for (const s of Array.isArray(list) ? list : []) {
        const sid = String(s.id || s.songId || "");
        if (sid && !seen.has(sid)) {
          seen.add(sid);
          wrapperRaws.push(s);
        }
      }
    }
    songs = normalizeSongsToCanonical(wrapperRaws);
  }

  // Search-based backfill if artist endpoint returns < 20 songs
  if (songs.length < 20) {
    const known = KNOWN_ARTIST_MAP[id];
    const searchName = resolvedArtistName || known?.name || "";
    if (searchName) {
      try {
        const fallbackSongs = await searchSongs(searchName, 50);
        for (const s of fallbackSongs) {
          if (s?.id && !seen.has(s.id)) {
            seen.add(s.id);
            songs.push(s);
          }
        }
      } catch {
        /* ignore */
      }
    }
  }

  return songs.slice(0, 50);
}

export async function getArtistDetails(id: string): Promise<any> {
  const cleanId = String(id || "").trim();
  if (!cleanId) return { id, name: id, image: [], type: "artist" };

  return cache.getOrSet(
    `jiosaavn:artist:${cleanId}`,
    1800,
    async () => {
      try {
        const direct = await fetchDirectCall(
          "artist.getArtistPageDetails",
          {
            artistId: cleanId,
            n_song: 20,
            n_album: 30,
            page: 0,
            sort_order: "desc",
            category: "popularity",
          },
          { v4: true },
        );

        if (direct && direct.name && direct.name !== "null") {
          const normalizedAlbums = Array.isArray(direct.topAlbums)
            ? direct.topAlbums.map((alb: any) => ({
                id: String(alb.id || ""),
                name: decodeHtmlEntities(alb.title || alb.name || ""),
                image: upscaleImageUrl(alb.image),
                year: String(alb.year || ""),
                primaryArtists: decodeHtmlEntities(
                  alb.subtitle || direct.name || "Various Artists",
                ),
                url: alb.perma_url || alb.url || "",
              }))
            : [];

          const normalizedSongs = normalizeSongsToCanonical(direct.topSongs || []);

          return {
            id: String(direct.artistId || cleanId),
            name: decodeHtmlEntities(direct.name),
            image: upscaleImageUrl(direct.image),
            follower_count: direct.follower_count || "0",
            fan_count: direct.fan_count || "0",
            bio: direct.bio || [],
            dominantLanguage: direct.dominantLanguage || "",
            type: "artist",
            albums: normalizedAlbums,
            top_albums: normalizedAlbums,
            songs: normalizedSongs,
            top_songs: normalizedSongs,
            similarArtists: Array.isArray(direct.similarArtists)
              ? direct.similarArtists.map((sa: any) => ({
                  id: String(sa.id || ""),
                  name: decodeHtmlEntities(sa.name || ""),
                  image: upscaleImageUrl(sa.image),
                }))
              : [],
          };
        }
      } catch {
        /* fall through */
      }

      try {
        const data = await fetchSafe(`/artists?id=${cleanId}`);
        const res = data?.data || data;
        if (res && res.name && res.name !== "null") return res;
      } catch {
        /* fall through */
      }

      const known = KNOWN_ARTIST_MAP[cleanId];
      if (known) {
        return {
          id: cleanId,
          name: known.name,
          image: [
            { quality: "500x500", link: known.image },
            { quality: "150x150", link: known.image },
          ],
          follower_count: "5000000",
          type: "artist",
        };
      }

      return { id: cleanId, name: cleanId, image: [], type: "artist" };
    },
    (val) => Boolean(val && val.name && val.name !== cleanId),
  );
}

// ── Suggestions & Top Searches ─────────────────────────────────
export async function getSuggestions(
  songId: string,
  limit = 50,
): Promise<Song[]> {
  if (!songId) return [];

  const cached = await cache.getOrSet<Song[]>(
    `jiosaavn:suggestions:${songId}`,
    600,
    async () => {
      // reco.getreco only returns results when ctx=web6dot0 is omitted
      const direct = await fetchDirectCall(
        "reco.getreco",
        { pid: songId },
        { v4: true, includeCtx: false },
      );

      let rawList: any[] = [];
      if (Array.isArray(direct)) {
        rawList = direct;
      } else if (direct && typeof direct === "object") {
        if (Array.isArray(direct[songId])) {
          rawList = direct[songId];
        } else {
          const firstArr = Object.values(direct).find((v) => Array.isArray(v));
          if (Array.isArray(firstArr)) rawList = firstArr;
        }
      }

      if (rawList.length > 0) {
        return normalizeSongsToCanonical(rawList);
      }

      const data = await fetchSafe(`/songs/${songId}/suggestions?limit=${limit}`);
      return normalizeSongsToCanonical(data?.data || []);
    },
    (arr) => Array.isArray(arr) && arr.length > 0,
  );

  return cached.slice(0, limit);
}

export async function getTopSearches(): Promise<any[]> {
  return cache.getOrSet<any[]>(
    "jiosaavn:top_searches",
    900,
    async () => {
      const direct = await fetchDirectCall(
        "content.getTopSearches",
        {},
        { v4: true },
      );
      if (Array.isArray(direct) && direct.length > 0) {
        return direct.map((t: any) => ({
          ...t,
          title: decodeHtmlEntities(t.title || t.name || ""),
          name: decodeHtmlEntities(t.name || t.title || ""),
          image: upscaleImageUrl(t.image),
        }));
      }

      const data = await fetchSafe("/search/top");
      return data?.data || [];
    },
    (arr) => Array.isArray(arr) && arr.length > 0,
  );
}
