import mongoose from "mongoose";
import { ListeningHistory } from "../models/ListeningHistory.js";
import { Playlist } from "../models/Playlist.js";
import { User } from "../models/User.js";
import {
  fetchSongById,
  hydrateSongsWithCatalog,
  getTopCatalogSongsByLanguages,
  Song,
} from "./jiosaavn.js";
import { redisGet, redisSet, redisDel } from "./redis.js";
import { cache } from "./cache.js";
import {
  getTasteProfile,
  generateSeedAnchoredBatch,
  getTasteProfileBatch,
  getLanguageAwareNewReleases,
  getIndustryNewReleases,
} from "./recommendationEngine.js";

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms)),
  ]);
}

// ─── TYPES ───────────────────────────────────────────────────────────────────
export interface DashboardResponse {
  greeting: string;
  subtitle: string;
  recentlyPlayed: Song[];
  newReleases: { title: string; songs: Song[] };
  likedSongs: Song[];
  playlists: any[];
  madeForYou: { title: string; songs: Song[] };
  generatedAt: number;
  guestNewReleases?: { title: string; songs: Song[] }[];
}

const INDIAN_LANGS = new Set([
  "hindi",
  "tamil",
  "telugu",
  "punjabi",
  "malayalam",
  "kannada",
  "marathi",
  "bengali",
  "bhojpuri",
  "gujarati",
  "assamese",
  "rajasthani",
  "haryanvi",
  "harianvi",
  "odiya",
]);

function isIndianSong(song: Song): boolean {
  if (!song) return false;
  const lang = (song.language || "").toLowerCase().trim();
  if (INDIAN_LANGS.has(lang)) return true;

  const text = `${song.name || ""} ${song.primaryArtists || ""} ${song.album || ""}`;
  if (/[\u0900-\u097F\u0B80-\u0BFF\u0C00-\u0C7F\u0A00-\u0A7F\u0D00-\u0D7F]/.test(text)) {
    return true;
  }
  return false;
}

// ─── TIME-AWARE GREETING ─────────────────────────────────────────────────────
function getGreeting(name: string): {
  greeting: string;
  subtitle: string;
} {
  const hr = new Date().getHours();
  let greeting: string, subtitle: string;

  if (hr >= 5 && hr < 12) {
    greeting = `Good morning, ${name}`;
    subtitle = "Start your day with great music";
  } else if (hr >= 12 && hr < 17) {
    greeting = `Good afternoon, ${name}`;
    subtitle = "Perfect tunes for the afternoon";
  } else if (hr >= 17 && hr < 21) {
    greeting = `Good evening, ${name}`;
    subtitle = "Wind down with your favourites";
  } else {
    greeting = `Good night, ${name}`;
    subtitle = "Late night vibes, just for you";
  }

  return { greeting, subtitle };
}

// ─── MAIN DASHBOARD BUILDER ─────────────────────────────────────────────────
const DASHBOARD_STALE_TTL_SEC = 3600; // 1 hour persisted for SWR

export async function buildDashboard(
  userId: string,
  userName: string,
): Promise<DashboardResponse> {
  const isGuest = userId === "guest";
  const cacheKey = `dashboard:${userId}`;

  const cached = await redisGet(cacheKey);
  if (cached) {
    try {
      const parsed = JSON.parse(cached) as DashboardResponse;
      const ageMs = Date.now() - (parsed.generatedAt || 0);
      const freshMs = isGuest ? 30 * 60 * 1000 : 120 * 1000;
      const staleMs = DASHBOARD_STALE_TTL_SEC * 1000;

      if (ageMs < freshMs) {
        return parsed;
      }

      // Stale-while-revalidate: serve immediately and refresh in background
      if (ageMs < staleMs) {
        cache
          .singleFlight(`bg:${cacheKey}`, () =>
            computeDashboard(userId, userName, isGuest, cacheKey),
          )
          .catch(() => {});
        return parsed;
      }
    } catch {
      /* ignore corrupt cache */
    }
  }

  return cache.singleFlight(cacheKey, () =>
    computeDashboard(userId, userName, isGuest, cacheKey),
  );
}

async function computeDashboard(
  userId: string,
  userName: string,
  isGuest: boolean,
  cacheKey: string,
): Promise<DashboardResponse> {

  // Run independent database queries in parallel
  let userDoc: any = null;
  let mixSet: any = null;
  let recentHistory: any[] = [];
  let tasteProfile: any = null;
  let playlists: any[] = [];

  if (!isGuest) {
    try {
      const userObjId = new mongoose.Types.ObjectId(userId);
      const { UserMixSet } = await import("../models/UserMixSet.js");
      const { getStartOfWeek } = await import("./mixEngine.js");
      const startOfWeek = getStartOfWeek();

      // Parallelize all non-dependent MongoDB / Taste profile calls
      const [userRes, mixRes, recentRes, tasteRes, playlistsRes] = await Promise.all([
        User.findById(userId).select("name preferences likedSongs").lean(),
        UserMixSet.findOne({ userId: userObjId, weekOf: startOfWeek }).lean(),
        ListeningHistory.find({ userId: userObjId }).sort({ playedAt: -1 }).limit(50).lean(),
        getTasteProfile(userId),
        Playlist.find({ userId }).lean(),
      ]);

      userDoc = userRes;
      mixSet = mixRes;
      recentHistory = recentRes;
      tasteProfile = tasteRes;
      playlists = playlistsRes;
    } catch (err) {
      console.error("[Dashboard] Parallel database queries failed:", err);
    }
  }

  // Time-aware greeting
  const resolvedName = userDoc?.name || userName;
  const { greeting, subtitle } = getGreeting(resolvedName);
  const globalExcludeIds = new Set<string>();

  // Exclude Discovery Mix songs from dynamic Made For You to prevent duplicates
  if (!isGuest && mixSet) {
    const discoveryMix = mixSet.mixes?.find((m: any) => m.key === "discovery");
    if (discoveryMix) {
      for (const sId of discoveryMix.songIds) {
        globalExcludeIds.add(sId);
      }
    }
  }

  // A. Recently Played (Distinct, latest 12 songs)
  let recentlyPlayed: Song[] = [];
  if (!isGuest && recentHistory && recentHistory.length > 0) {
    const seen = new Set<string>();
    const uniqueRecent: any[] = [];
    for (const h of recentHistory) {
      if (!seen.has(h.songId)) {
        seen.add(h.songId);
        uniqueRecent.push(h);
      }
    }

    recentlyPlayed = uniqueRecent.slice(0, 12).map((h) => ({
      id: h.songId,
      name: h.title,
      primaryArtists: h.artist || "Unknown",
      image: h.albumArt || "",
      album: "",
      albumId: "",
      duration: h.duration || 0,
      language: h.language || "",
      year: "",
      streamUrl: null,
      downloadUrl: [],
      playCount: 0,
      url: "",
    }));

    // Add to global exclusions
    for (const s of recentlyPlayed) {
      globalExcludeIds.add(s.id);
    }
  }

  // B. New Releases from Industry (generic for preferred languages, not personalized)
  let newReleasesSongs: Song[] = [];
  let newReleasesTitle = "New Releases";
  let guestNewReleases: { title: string; songs: Song[] }[] | undefined;

  let langs: string[] = ["hindi"];
  if (userDoc?.preferences?.languages && userDoc.preferences.languages.length > 0) {
    langs = userDoc.preferences.languages;
  }

  let usedFallback = false;

  try {
    if (isGuest) {
      const timedOutSentinel = Symbol("timeout");
      const guestResult = await withTimeout<
        [Song[], Song[], Song[], Song[]] | typeof timedOutSentinel
      >(
        Promise.all([
          getIndustryNewReleases(["english", "pop"], 35),
          getIndustryNewReleases(["english"], 20),
          getIndustryNewReleases(["tamil"], 20),
          getIndustryNewReleases(["hindi"], 20),
        ]),
        8000,
        timedOutSentinel,
      );

      let rawGlobal: Song[] = [];
      let english: Song[] = [];
      let tamil: Song[] = [];
      let hindi: Song[] = [];

      if (guestResult === timedOutSentinel) {
        usedFallback = true;
      } else {
        [rawGlobal, english, tamil, hindi] = guestResult;
      }

      // MongoDB SongCatalog fallback if upstream timed out or returned empty
      if (english.length === 0 || tamil.length === 0 || hindi.length === 0) {
        usedFallback = true;
        const [catEn, catTa, catHi] = await Promise.all([
          english.length > 0 ? Promise.resolve(english) : getTopCatalogSongsByLanguages(["english"], 20),
          tamil.length > 0 ? Promise.resolve(tamil) : getTopCatalogSongsByLanguages(["tamil"], 20),
          hindi.length > 0 ? Promise.resolve(hindi) : getTopCatalogSongsByLanguages(["hindi"], 20),
        ]);
        english = catEn;
        tamil = catTa;
        hindi = catHi;
        if (rawGlobal.length === 0) rawGlobal = english;
      }

      const pureGlobal = rawGlobal.filter((s) => !isIndianSong(s));

      guestNewReleases = [
        {
          title: "Global New Releases",
          songs: pureGlobal.length > 0 ? pureGlobal : english.filter((s) => !isIndianSong(s)),
        },
        { title: "Trending English Hits", songs: english },
        { title: "Tamil Chartbusters", songs: tamil },
        { title: "Hindi Hits & Releases", songs: hindi },
      ].filter((sec) => sec.songs && sec.songs.length > 0);
    } else {
      newReleasesTitle = `New ${langs.map((l) => l.charAt(0).toUpperCase() + l.slice(1)).join(" & ")} Releases`;
    }
  } catch (err) {
    console.error("[Dashboard] New Releases setup error:", err);
  }

  // C. Made For You & B. New Releases (if not guest) in parallel with strict 8s deadline
  let madeForYouSongs: Song[] = [];
  if (!isGuest) {
    try {
      const [rawNewReleases, rawMadeForYou] = await withTimeout<[Song[], Song[]]>(
        Promise.all([
          getIndustryNewReleases(langs, 25).catch(() => [] as Song[]),
          getTasteProfileBatch(
            tasteProfile,
            Array.from(globalExcludeIds),
            45,
            userDoc?.preferences,
            userId,
            { likedSongs: userDoc?.likedSongs, playlists },
          ).catch(() => [] as Song[]),
        ]),
        8000,
        [[], []],
      );

      if (rawNewReleases.length === 0 || rawMadeForYou.length === 0) {
        usedFallback = true;
        const catalogBackup = await getTopCatalogSongsByLanguages(langs, 36);
        const nrSource = rawNewReleases.length > 0 ? rawNewReleases : catalogBackup;
        const mfySource = rawMadeForYou.length > 0 ? rawMadeForYou : catalogBackup;

        newReleasesSongs = nrSource
          .filter((s) => !globalExcludeIds.has(s.id))
          .slice(0, 20);
        for (const s of newReleasesSongs) {
          globalExcludeIds.add(s.id);
        }
        madeForYouSongs = mfySource
          .filter((s) => !globalExcludeIds.has(s.id))
          .slice(0, 36);
      } else {
        newReleasesSongs = rawNewReleases
          .filter((s) => !globalExcludeIds.has(s.id))
          .slice(0, 20);

        for (const s of newReleasesSongs) {
          globalExcludeIds.add(s.id);
        }

        madeForYouSongs = rawMadeForYou
          .filter((s) => !globalExcludeIds.has(s.id))
          .slice(0, 36);
      }

      if (madeForYouSongs.length < 24) {
        const pool = rawMadeForYou.length > 0 ? rawMadeForYou : newReleasesSongs;
        for (const s of pool) {
          if (!madeForYouSongs.some((m) => m.id === s.id)) {
            madeForYouSongs.push(s);
            if (madeForYouSongs.length >= 36) break;
          }
        }
      }

      for (const s of madeForYouSongs) {
        globalExcludeIds.add(s.id);
      }

      // Record surfaced Made For You songs in RecentlyRecommended collection
      if (userId && madeForYouSongs.length > 0) {
        const surfacedIds = madeForYouSongs.map((s) => s.id);
        const { recordRecentlyRecommended } = await import("./scoringUtils.js");
        recordRecentlyRecommended(userId, surfacedIds, "made_for_you").catch(() => {});
      }
    } catch (err) {
      console.error("[Dashboard] Recommendations fetches error:", err);
    }
  }

  // Liked Songs mapping (from pre-loaded userDoc)
  let likedSongs: Song[] = [];
  if (!isGuest && userDoc) {
    const liked = userDoc.likedSongs || [];
    likedSongs = liked.map((s: any) => ({
      id: s.songId,
      name: s.title,
      primaryArtists: s.artist,
      image: s.albumArt,
      album: "",
      albumId: "",
      duration: s.duration,
      language: "",
      year: "",
      streamUrl: null,
      downloadUrl: s.downloadUrl || [],
      playCount: 0,
      url: "",
    }));
  }

  // Batch-hydrate missing stream/download URLs for recentlyPlayed & old likedSongs from SongCatalog
  await Promise.all([
    hydrateSongsWithCatalog(recentlyPlayed),
    hydrateSongsWithCatalog(likedSongs),
  ]);

  const response: DashboardResponse = {
    greeting,
    subtitle,
    recentlyPlayed,
    newReleases: {
      title: newReleasesTitle,
      songs: newReleasesSongs,
    },
    likedSongs,
    playlists,
    madeForYou: {
      title: isGuest || !tasteProfile || tasteProfile.artists.length === 0 ? "Popular Right Now" : "Made For You",
      songs: madeForYouSongs,
    },
    guestNewReleases,
    generatedAt: Date.now(),
  };

  // Cache full builds for 1h SWR; cache degraded catalog fallbacks briefly (45s) so fresh recs recover automatically
  const cacheTtlSec = usedFallback ? 45 : DASHBOARD_STALE_TTL_SEC;
  await redisSet(cacheKey, JSON.stringify(response), cacheTtlSec).catch(() => {});

  return response;
}
