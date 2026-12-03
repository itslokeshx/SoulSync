import mongoose from "mongoose";
import { ListeningHistory } from "../models/ListeningHistory.js";
import { RecommendationEvent } from "../models/RecommendationEvent.js";
import { findCatalogSongsByIds } from "../models/SongCatalog.js";
import { User } from "../models/User.js";
import { UserTasteProfile } from "../models/UserTasteProfile.js";
import {
  decodeHtmlEntities,
  fetchSongsByIds,
  getArtistDetails,
  getSongDetails,
  searchArtists,
} from "./jiosaavn.js";
import { redisGet, redisSet } from "./redis.js";

export interface WrappedTrack {
  id: string;
  title: string;
  artist: string;
  coverUrl: string;
  playCount: number;
  previewUrl: string | null;
  duration: number;
}

export interface WrappedArtist {
  name: string;
  playCount: number;
  imageUrl: string;
}

export interface WrappedLanguage {
  language: string;
  percentage: number;
  count: number;
}

export interface WrappedPeakMonth {
  month: string;
  minutes: number;
}

export interface WrappedPersona {
  title: string;
  description: string;
}

export interface WrappedAchievement {
  id: string;
  icon: string;
  title: string;
  detail: string;
}

export interface WrappedInsights {
  totalListeningSeconds: number;
  totalHoursFormatted: string;
  recentWindowMinutes: number;
  likedSongsCount: number;
  followedArtistsCount: number;
  uniqueTracksCount: number;
  uniqueArtistsCount: number;
  activeDaysCount: number;
  longestStreakDays: number;
  avgTrackDurationSec: number;
  repeatRatePercent: number;
  favoriteDay: { day: string; plays: number; percentage: number };
  peakHour: { label: string; hour: number; plays: number };
  timeOfDayBreakdown: Array<{
    period: string;
    plays: number;
    percentage: number;
  }>;
  marathonDay: { date: string; plays: number; minutes: number } | null;
  topTrackMinutes: number;
  achievements: WrappedAchievement[];
}

export interface Wrapped2026Response {
  year: 2026;
  hasData: boolean;
  totalMinutes: number;
  totalTracksPlayed: number;
  topTracks: WrappedTrack[];
  topArtists: WrappedArtist[];
  topLanguages: WrappedLanguage[];
  peakMonth: WrappedPeakMonth;
  listeningPersona: WrappedPersona;
  insights: WrappedInsights;
}

export const WRAPPED_2026_CACHE_PREFIX = "wrapped:v3:2026:";
const WRAPPED_CACHE_TTL_SEC = 600; // 10 minutes
const START_2026 = new Date("2026-01-01T00:00:00.000Z");
const END_2026 = new Date("2026-12-31T23:59:59.999Z");
const ENRICH_TIMEOUT_MS = 1200;

const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

const DAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

function sanitizeTimeZone(raw?: string): string {
  if (!raw || typeof raw !== "string") return "UTC";
  const candidate = raw.trim();
  if (!candidate || candidate.length > 64) return "UTC";
  if (!/^[A-Za-z0-9_/+:-]+$/.test(candidate)) return "UTC";
  try {
    Intl.DateTimeFormat(undefined, { timeZone: candidate });
    return candidate;
  } catch {
    return "UTC";
  }
}

function upscaleImage(raw?: unknown): string {
  if (!raw) return "";
  if (typeof raw === "string") {
    const clean = raw.trim();
    if (!clean || clean === "/placeholder.png") return "";
    return clean.replace(/\b(50|150|175)x\1\b/g, "500x500");
  }
  if (Array.isArray(raw) && raw.length > 0) {
    const preferred =
      raw.find((i: any) => i?.quality === "500x500") ||
      raw.find((i: any) => i?.quality === "150x150") ||
      raw[raw.length - 1];
    const url = preferred?.url || preferred?.link || "";
    return typeof url === "string"
      ? url.replace(/\b(50|150|175)x\1\b/g, "500x500")
      : "";
  }
  return "";
}

function pickBestAudioUrl(
  downloadUrl?: Array<{ quality?: string; url?: string; link?: string }> | null,
  streamUrl?: string | null,
): string | null {
  if (typeof streamUrl === "string" && streamUrl.startsWith("http")) {
    return streamUrl.replace(/&amp;/g, "&");
  }
  if (!Array.isArray(downloadUrl) || downloadUrl.length === 0) return null;

  for (const q of ["320kbps", "160kbps", "96kbps", "48kbps", "12kbps"]) {
    const match = downloadUrl.find((d) => d?.quality === q);
    const url = match?.url || match?.link;
    if (typeof url === "string" && url.startsWith("http")) {
      return url.replace(/&amp;/g, "&");
    }
  }

  for (let i = downloadUrl.length - 1; i >= 0; i--) {
    const url = downloadUrl[i]?.url || downloadUrl[i]?.link;
    if (typeof url === "string" && url.startsWith("http")) {
      return url.replace(/&amp;/g, "&");
    }
  }
  return null;
}

function formatLanguageLabel(raw: string): string {
  const clean = raw.trim().toLowerCase();
  if (!clean) return "";
  return clean.charAt(0).toUpperCase() + clean.slice(1);
}

function formatHoursMinutes(seconds: number): string {
  const totalSec = Math.max(0, Math.round(seconds));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  if (hrs > 0) return `${hrs}h ${mins}m`;
  return `${mins}m`;
}

function formatHourRange(hour: number): string {
  const fmt = (h: number) => {
    const norm = ((h % 24) + 24) % 24;
    if (norm === 0) return "12 AM";
    if (norm === 12) return "12 PM";
    return norm < 12 ? `${norm} AM` : `${norm - 12} PM`;
  };
  return `${fmt(hour)} – ${fmt(hour + 1)}`;
}

function formatIsoDateLabel(isoDate: string): string {
  const parts = isoDate.split("-");
  if (parts.length !== 3) return isoDate;
  const monthIdx = Number(parts[1]) - 1;
  const day = Number(parts[2]);
  if (monthIdx >= 0 && monthIdx < 12 && day > 0) {
    return `${MONTH_NAMES[monthIdx].slice(0, 3)} ${day}`;
  }
  return isoDate;
}

function computeLongestStreak(dateStrings: string[]): number {
  const dayNums = Array.from(
    new Set(
      dateStrings
        .map((d) => Date.parse(`${d}T00:00:00.000Z`))
        .filter((ms) => Number.isFinite(ms))
        .map((ms) => Math.floor(ms / 86400000)),
    ),
  ).sort((a, b) => a - b);

  if (dayNums.length === 0) return 0;
  let longest = 1;
  let current = 1;
  for (let i = 1; i < dayNums.length; i++) {
    if (dayNums[i] === dayNums[i - 1] + 1) {
      current += 1;
      if (current > longest) longest = current;
    } else {
      current = 1;
    }
  }
  return longest;
}

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([
    promise.catch(() => fallback),
    new Promise<T>((resolve) => {
      const timer = setTimeout(() => resolve(fallback), ms);
      timer.unref?.();
    }),
  ]);
}

function computePersona(params: {
  hasData: boolean;
  totalTracksPlayed: number;
  uniqueTracksCount: number;
  uniqueArtistsCount: number;
  lateNightPlays: number;
  morningPlays: number;
  topTrackPlayCount: number;
  topArtistPlayCount: number;
  languageCount: number;
}): WrappedPersona {
  const {
    hasData,
    totalTracksPlayed,
    uniqueTracksCount,
    uniqueArtistsCount,
    lateNightPlays,
    morningPlays,
    topTrackPlayCount,
    topArtistPlayCount,
    languageCount,
  } = params;

  if (!hasData || totalTracksPlayed === 0) {
    return {
      title: "Fresh Frequency",
      description:
        "Press play on your favorite tracks to start shaping your 2026 sonic signature.",
    };
  }

  const lateNightRatio = lateNightPlays / totalTracksPlayed;
  const morningRatio = morningPlays / totalTracksPlayed;
  const repeatRatio = 1 - uniqueTracksCount / totalTracksPlayed;
  const artistDiversity = uniqueArtistsCount / Math.max(1, uniqueTracksCount);
  const topArtistShare = topArtistPlayCount / totalTracksPlayed;
  const topTrackShare = topTrackPlayCount / totalTracksPlayed;

  if (lateNightRatio >= 0.38) {
    return {
      title: "Midnight Audiophile",
      description: `${Math.round(lateNightRatio * 100)}% of your 2026 streams came alive after dark, chasing quiet midnight frequencies.`,
    };
  }

  if (repeatRatio >= 0.48 || (topTrackPlayCount >= 5 && topTrackShare >= 0.18)) {
    return {
      title: "Loop Loyalist",
      description:
        "When a track hits right, you lock it in — replaying your top obsessions all year long.",
    };
  }

  if (languageCount >= 3 && uniqueArtistsCount >= 8) {
    return {
      title: "Borderless Nomad",
      description: `You drifted effortlessly across ${languageCount} languages and ${uniqueArtistsCount} artists without borders.`,
    };
  }

  if (uniqueArtistsCount >= 12 && artistDiversity >= 0.55) {
    return {
      title: "Genre Explorer",
      description: `Always curious — you tuned into ${uniqueArtistsCount} distinct artists across ${uniqueTracksCount} tracks in 2026.`,
    };
  }

  if (morningRatio >= 0.38) {
    return {
      title: "Dawn Ritualist",
      description: `${Math.round(morningRatio * 100)}% of your 2026 listening powered your mornings from the very first beat.`,
    };
  }

  if (topArtistShare >= 0.25 && totalTracksPlayed >= 5) {
    return {
      title: "Day-One Devotee",
      description:
        "Unwavering loyalty — one signature artist anchored your soundtrack throughout 2026.",
    };
  }

  return {
    title: "Velvet Curator",
    description: `Balanced, intentional, and deeply tuned — blending ${Math.max(1, uniqueArtistsCount)} artists into your 2026 groove.`,
  };
}

function buildAchievements(params: {
  totalMinutes: number;
  totalTracksPlayed: number;
  likedSongsCount: number;
  uniqueArtistsCount: number;
  longestStreakDays: number;
  afterDarkPercent: number;
  topTrackPlayCount: number;
  languageCount: number;
}): WrappedAchievement[] {
  const badges: WrappedAchievement[] = [];
  if (params.totalMinutes >= 30000) {
    badges.push({
      id: "500h_club",
      icon: "⚡",
      title: "500-Hour Club",
      detail: `${formatHoursMinutes(params.totalMinutes * 60)} synced — pure marathon listener.`,
    });
  } else if (params.totalMinutes >= 6000) {
    badges.push({
      id: "100h_club",
      icon: "🎧",
      title: "100-Hour Synced",
      detail: `${formatHoursMinutes(params.totalMinutes * 60)} of pure headphones time.`,
    });
  }

  if (params.afterDarkPercent >= 28) {
    badges.push({
      id: "night_owl",
      icon: "🌙",
      title: "After-Hours Club",
      detail: `${params.afterDarkPercent}% of your logged streams played between 10 PM and 5 AM.`,
    });
  }

  if (params.longestStreakDays >= 7) {
    badges.push({
      id: "streak_keeper",
      icon: "🔥",
      title: `${params.longestStreakDays}-Day Streak`,
      detail: `Never missed a beat for ${params.longestStreakDays} consecutive days.`,
    });
  }

  if (params.topTrackPlayCount >= 15) {
    badges.push({
      id: "heavy_loop",
      icon: "💿",
      title: "Certified Obsession",
      detail: `Hit replay ${params.topTrackPlayCount} times on your #1 anthem.`,
    });
  }

  if (params.languageCount >= 3) {
    badges.push({
      id: "polyglot_ears",
      icon: "🌍",
      title: "Polyglot Ears",
      detail: `Fluid across ${params.languageCount} distinct languages in rotation.`,
    });
  }

  if (params.likedSongsCount >= 20) {
    badges.push({
      id: "curator_vault",
      icon: "💚",
      title: "Vault Curator",
      detail: `${params.likedSongsCount} handpicked tracks saved to Liked Songs.`,
    });
  }

  if (badges.length === 0 && params.totalTracksPlayed > 0) {
    badges.push({
      id: "first_frequency",
      icon: "✨",
      title: "2026 Initiated",
      detail: `${params.totalTracksPlayed} tracks logged across ${Math.max(1, params.uniqueArtistsCount)} artists.`,
    });
  }

  return badges.slice(0, 4);
}

function createEmptyInsights(likedSongsCount = 0, followedArtistsCount = 0): WrappedInsights {
  return {
    totalListeningSeconds: 0,
    totalHoursFormatted: "0m",
    recentWindowMinutes: 0,
    likedSongsCount,
    followedArtistsCount,
    uniqueTracksCount: 0,
    uniqueArtistsCount: 0,
    activeDaysCount: 0,
    longestStreakDays: 0,
    avgTrackDurationSec: 0,
    repeatRatePercent: 0,
    favoriteDay: { day: "—", plays: 0, percentage: 0 },
    peakHour: { label: "—", hour: 0, plays: 0 },
    timeOfDayBreakdown: [],
    marathonDay: null,
    topTrackMinutes: 0,
    achievements: [],
  };
}

async function runWrappedAggregation(
  userObjId: mongoose.Types.ObjectId,
  timeZone: string,
) {
  const buildPipeline = (tz: string): mongoose.PipelineStage[] => [
    {
      $match: {
        userId: userObjId,
        playedAt: { $gte: START_2026, $lte: END_2026 },
      },
    },
    {
      $facet: {
        summary: [
          {
            $project: {
              durationSec: {
                $max: [
                  0,
                  {
                    $convert: {
                      input: "$duration",
                      to: "double",
                      onError: 0,
                      onNull: 0,
                    },
                  },
                ],
              },
              songId: { $ifNull: ["$songId", ""] },
              hour: { $hour: { date: "$playedAt", timezone: tz } },
              dayStr: {
                $dateToString: {
                  format: "%Y-%m-%d",
                  date: "$playedAt",
                  timezone: tz,
                },
              },
            },
          },
          {
            $group: {
              _id: null,
              totalTracksPlayed: { $sum: 1 },
              totalSeconds: { $sum: "$durationSec" },
              uniqueSongIds: { $addToSet: "$songId" },
              activeDays: { $addToSet: "$dayStr" },
              lateNightPlays: {
                $sum: {
                  $cond: [
                    { $or: [{ $gte: ["$hour", 22] }, { $lt: ["$hour", 5] }] },
                    1,
                    0,
                  ],
                },
              },
              morningPlays: {
                $sum: {
                  $cond: [
                    { $and: [{ $gte: ["$hour", 5] }, { $lt: ["$hour", 12] }] },
                    1,
                    0,
                  ],
                },
              },
              afternoonPlays: {
                $sum: {
                  $cond: [
                    { $and: [{ $gte: ["$hour", 12] }, { $lt: ["$hour", 17] }] },
                    1,
                    0,
                  ],
                },
              },
              eveningPlays: {
                $sum: {
                  $cond: [
                    { $and: [{ $gte: ["$hour", 17] }, { $lt: ["$hour", 22] }] },
                    1,
                    0,
                  ],
                },
              },
            },
          },
        ],
        topTracks: [
          { $match: { songId: { $exists: true, $nin: ["", null] } } },
          {
            $group: {
              _id: "$songId",
              title: { $first: "$title" },
              artist: { $first: "$artist" },
              coverUrl: { $max: { $ifNull: ["$albumArt", ""] } },
              duration: { $max: { $ifNull: ["$duration", 0] } },
              playCount: { $sum: 1 },
              lastPlayedAt: { $max: "$playedAt" },
            },
          },
          { $sort: { playCount: -1, lastPlayedAt: -1 } },
          { $limit: 5 },
        ],
        topArtists: [
          {
            $project: {
              artistParts: { $split: [{ $ifNull: ["$artist", ""] }, ","] },
              artistId: { $ifNull: ["$artistId", ""] },
              albumArt: { $ifNull: ["$albumArt", ""] },
              playedAt: 1,
            },
          },
          { $unwind: { path: "$artistParts", includeArrayIndex: "artistIdx" } },
          {
            $project: {
              name: { $trim: { input: "$artistParts" } },
              lowerName: { $toLower: { $trim: { input: "$artistParts" } } },
              artistId: {
                $cond: [{ $eq: ["$artistIdx", 0] }, "$artistId", ""],
              },
              albumArt: 1,
              playedAt: 1,
            },
          },
          {
            $match: {
              lowerName: {
                $nin: ["", "unknown", "unknown artist", "various artists", "—"],
              },
            },
          },
          {
            $group: {
              _id: "$lowerName",
              name: { $first: "$name" },
              artistId: { $max: "$artistId" },
              imageUrl: { $max: "$albumArt" },
              playCount: { $sum: 1 },
              lastPlayedAt: { $max: "$playedAt" },
            },
          },
          { $sort: { playCount: -1, lastPlayedAt: -1 } },
          { $limit: 5 },
        ],
        uniqueArtistsCount: [
          {
            $project: {
              artistParts: { $split: [{ $ifNull: ["$artist", ""] }, ","] },
            },
          },
          { $unwind: "$artistParts" },
          {
            $project: {
              lowerName: { $toLower: { $trim: { input: "$artistParts" } } },
            },
          },
          {
            $match: {
              lowerName: {
                $nin: ["", "unknown", "unknown artist", "various artists", "—"],
              },
            },
          },
          { $group: { _id: "$lowerName" } },
          { $count: "count" },
        ],
        topLanguages: [
          {
            $project: {
              lang: {
                $toLower: { $trim: { input: { $ifNull: ["$language", ""] } } },
              },
            },
          },
          { $match: { lang: { $nin: ["", "unknown", "null"] } } },
          { $group: { _id: "$lang", count: { $sum: 1 } } },
          { $sort: { count: -1, _id: 1 } },
        ],
        peakMonth: [
          {
            $group: {
              _id: { $month: { date: "$playedAt", timezone: tz } },
              totalSeconds: {
                $sum: {
                  $max: [
                    0,
                    {
                      $convert: {
                        input: "$duration",
                        to: "double",
                        onError: 0,
                        onNull: 0,
                      },
                    },
                  ],
                },
              },
              playCount: { $sum: 1 },
            },
          },
          { $sort: { totalSeconds: -1, playCount: -1, _id: 1 } },
          { $limit: 1 },
        ],
        byHour: [
          {
            $group: {
              _id: { $hour: { date: "$playedAt", timezone: tz } },
              plays: { $sum: 1 },
            },
          },
          { $sort: { plays: -1, _id: 1 } },
          { $limit: 1 },
        ],
        byDayOfWeek: [
          {
            $group: {
              _id: { $dayOfWeek: { date: "$playedAt", timezone: tz } },
              plays: { $sum: 1 },
            },
          },
          { $sort: { plays: -1, _id: 1 } },
          { $limit: 1 },
        ],
        marathonDay: [
          {
            $group: {
              _id: {
                $dateToString: {
                  format: "%Y-%m-%d",
                  date: "$playedAt",
                  timezone: tz,
                },
              },
              plays: { $sum: 1 },
              totalSeconds: {
                $sum: {
                  $max: [
                    0,
                    {
                      $convert: {
                        input: "$duration",
                        to: "double",
                        onError: 0,
                        onNull: 0,
                      },
                    },
                  ],
                },
              },
            },
          },
          { $sort: { plays: -1, totalSeconds: -1, _id: -1 } },
          { $limit: 1 },
        ],
      },
    },
  ];

  try {
    const [res] = await ListeningHistory.aggregate(buildPipeline(timeZone));
    return res;
  } catch (err) {
    if (timeZone !== "UTC") {
      const [fallbackRes] = await ListeningHistory.aggregate(buildPipeline("UTC"));
      return fallbackRes;
    }
    throw err;
  }
}

export interface RecoveredStatsResult {
  eventTracksPlayed: number;
  eventSeconds: number;
  tasteTotalPlays: number;
  agg: any;
  statsTopArtists: { _id: string; count: number; albumArt: string }[];
  statsTopSongs: {
    _id: string;
    title: string;
    artist: string;
    albumArt: string;
    count: number;
  }[];
  statsLanguages: { _id: string; count: number }[];
}

export function reconcileTracksPlayedCount(params: {
  storedTracksPlayed?: number;
  historyTracksPlayed?: number;
  eventTracksPlayed?: number;
  tasteTotalPlays?: number;
  historySeconds?: number;
  eventSeconds?: number;
  profileSeconds?: number;
}): number {
  const stored = Math.max(0, Number(params.storedTracksPlayed || 0) || 0);
  const histTracks = Math.max(0, Number(params.historyTracksPlayed || 0) || 0);
  const evTracks = Math.max(0, Number(params.eventTracksPlayed || 0) || 0);
  const tasteTracks = Math.max(0, Number(params.tasteTotalPlays || 0) || 0);
  const histSec = Math.max(0, Number(params.historySeconds || 0) || 0);
  const evSec = Math.max(0, Number(params.eventSeconds || 0) || 0);
  const profSec = Math.max(0, Number(params.profileSeconds || 0) || 0);

  const knownLogged = Math.max(stored, histTracks, evTracks, tasteTracks);
  const loggedSec = histTracks > 0 ? histSec : evSec;
  const loggedCnt = histTracks > 0 ? histTracks : evTracks;
  const avgTrackSec =
    loggedCnt > 0 && loggedSec > 0
      ? Math.max(120, Math.min(360, loggedSec / loggedCnt))
      : 210;

  if (knownLogged === 0 && profSec > 0) {
    return Math.max(1, Math.round(profSec / avgTrackSec));
  }

  // Account for older plays that expired before the 90-day cutoff when cumulative counter wasn't backfilled
  if (stored === 0 && profSec > loggedSec + 180) {
    const agedOutTracks = Math.round((profSec - loggedSec) / avgTrackSec);
    return Math.max(knownLogged, loggedCnt + agedOutTracks);
  }

  return knownLogged;
}

export async function recoverStatsFromEventsAndTaste(
  userObjId: mongoose.Types.ObjectId,
  userDoc: any,
  options: { startDate?: Date; endDate?: Date; timeZone?: string } = {},
): Promise<RecoveredStatsResult> {
  const tz = sanitizeTimeZone(options.timeZone);
  const dateFilter =
    options.startDate && options.endDate
      ? { timestamp: { $gte: options.startDate, $lte: options.endDate } }
      : {};

  const buildEventPipeline = (timezone: string): mongoose.PipelineStage[] => [
    {
      $match: {
        userId: userObjId,
        eventType: { $in: ["song_finished", "replay"] },
        ...dateFilter,
      },
    },
    // Deduplicate rapid accidental double-fires of the same songId within the same minute
    {
      $group: {
        _id: {
          songId: { $ifNull: ["$songId", ""] },
          minuteBucket: {
            $dateToString: {
              format: "%Y-%m-%dT%H:%M",
              date: "$timestamp",
              timezone,
            },
          },
        },
        songId: { $first: { $ifNull: ["$songId", ""] } },
        artistId: { $max: { $ifNull: ["$artistId", ""] } },
        artist: { $max: { $ifNull: ["$artistName", ""] } },
        duration: { $max: { $ifNull: ["$listeningDurationSeconds", 0] } },
        language: { $max: { $ifNull: ["$contextLanguage", ""] } },
        playedAt: { $first: "$timestamp" },
      },
    },
    {
      $facet: {
        summary: [
          {
            $project: {
              durationSec: { $max: [0, "$duration"] },
              songId: 1,
              hour: { $hour: { date: "$playedAt", timezone } },
              dayStr: {
                $dateToString: {
                  format: "%Y-%m-%d",
                  date: "$playedAt",
                  timezone,
                },
              },
            },
          },
          {
            $group: {
              _id: null,
              totalTracksPlayed: { $sum: 1 },
              totalSeconds: { $sum: "$durationSec" },
              uniqueSongIds: { $addToSet: "$songId" },
              activeDays: { $addToSet: "$dayStr" },
              lateNightPlays: {
                $sum: {
                  $cond: [
                    { $or: [{ $gte: ["$hour", 22] }, { $lt: ["$hour", 5] }] },
                    1,
                    0,
                  ],
                },
              },
              morningPlays: {
                $sum: {
                  $cond: [
                    { $and: [{ $gte: ["$hour", 5] }, { $lt: ["$hour", 12] }] },
                    1,
                    0,
                  ],
                },
              },
              afternoonPlays: {
                $sum: {
                  $cond: [
                    { $and: [{ $gte: ["$hour", 12] }, { $lt: ["$hour", 17] }] },
                    1,
                    0,
                  ],
                },
              },
              eveningPlays: {
                $sum: {
                  $cond: [
                    { $and: [{ $gte: ["$hour", 17] }, { $lt: ["$hour", 22] }] },
                    1,
                    0,
                  ],
                },
              },
            },
          },
        ],
        topTracks: [
          { $match: { songId: { $exists: true, $nin: ["", null] } } },
          {
            $group: {
              _id: "$songId",
              artist: { $first: "$artist" },
              duration: { $max: "$duration" },
              playCount: { $sum: 1 },
              lastPlayedAt: { $max: "$playedAt" },
            },
          },
          { $sort: { playCount: -1, lastPlayedAt: -1 } },
          { $limit: 10 },
        ],
        topArtists: [
          {
            $project: {
              artistParts: { $split: [{ $ifNull: ["$artist", ""] }, ","] },
              artistId: 1,
              playedAt: 1,
            },
          },
          { $unwind: { path: "$artistParts", includeArrayIndex: "artistIdx" } },
          {
            $project: {
              name: { $trim: { input: "$artistParts" } },
              lowerName: { $toLower: { $trim: { input: "$artistParts" } } },
              artistId: {
                $cond: [{ $eq: ["$artistIdx", 0] }, "$artistId", ""],
              },
              playedAt: 1,
            },
          },
          {
            $match: {
              lowerName: {
                $nin: ["", "unknown", "unknown artist", "various artists", "—"],
              },
            },
          },
          {
            $group: {
              _id: "$lowerName",
              name: { $first: "$name" },
              artistId: { $max: "$artistId" },
              playCount: { $sum: 1 },
              lastPlayedAt: { $max: "$playedAt" },
            },
          },
          { $sort: { playCount: -1, lastPlayedAt: -1 } },
          { $limit: 10 },
        ],
        uniqueArtistsCount: [
          { $project: { artistParts: { $split: [{ $ifNull: ["$artist", ""] }, ","] } } },
          { $unwind: "$artistParts" },
          { $project: { lowerName: { $toLower: { $trim: { input: "$artistParts" } } } } },
          {
            $match: {
              lowerName: {
                $nin: ["", "unknown", "unknown artist", "various artists", "—"],
              },
            },
          },
          { $group: { _id: "$lowerName" } },
          { $count: "count" },
        ],
        topLanguages: [
          { $project: { lang: { $toLower: { $trim: { input: "$language" } } } } },
          { $match: { lang: { $nin: ["", "unknown", "null"] } } },
          { $group: { _id: "$lang", count: { $sum: 1 } } },
          { $sort: { count: -1, _id: 1 } },
        ],
        peakMonth: [
          {
            $group: {
              _id: { $month: { date: "$playedAt", timezone } },
              totalSeconds: { $sum: { $max: [0, "$duration"] } },
              playCount: { $sum: 1 },
            },
          },
          { $sort: { totalSeconds: -1, playCount: -1, _id: 1 } },
          { $limit: 1 },
        ],
        byHour: [
          { $group: { _id: { $hour: { date: "$playedAt", timezone } }, plays: { $sum: 1 } } },
          { $sort: { plays: -1, _id: 1 } },
          { $limit: 1 },
        ],
        byDayOfWeek: [
          { $group: { _id: { $dayOfWeek: { date: "$playedAt", timezone } }, plays: { $sum: 1 } } },
          { $sort: { plays: -1, _id: 1 } },
          { $limit: 1 },
        ],
        marathonDay: [
          {
            $group: {
              _id: {
                $dateToString: {
                  format: "%Y-%m-%d",
                  date: "$playedAt",
                  timezone,
                },
              },
              plays: { $sum: 1 },
              totalSeconds: { $sum: { $max: [0, "$duration"] } },
            },
          },
          { $sort: { plays: -1, totalSeconds: -1, _id: -1 } },
          { $limit: 1 },
        ],
      },
    },
  ];

  const [evAggRes, tasteDoc] = await Promise.all([
    RecommendationEvent.aggregate(buildEventPipeline(tz))
      .then((rows) => rows[0] || null)
      .catch(() =>
        tz !== "UTC"
          ? RecommendationEvent.aggregate(buildEventPipeline("UTC"))
              .then((rows) => rows[0] || null)
              .catch(() => null)
          : null,
      ),
    UserTasteProfile.findOne({ userId: userObjId })
      .select("totalPlays artists languages recentSongIds")
      .lean()
      .catch(() => null),
  ]);

  const evSummary = evAggRes?.summary?.[0];
  const eventTracksPlayed = Number(evSummary?.totalTracksPlayed || 0);
  const eventSeconds = Math.max(0, Number(evSummary?.totalSeconds || 0));
  const tasteTotalPlays = Math.max(0, Number(tasteDoc?.totalPlays || 0));

  const rawEvTracks = Array.isArray(evAggRes?.topTracks) ? evAggRes.topTracks : [];
  const tasteSongIds = Array.isArray(tasteDoc?.recentSongIds)
    ? tasteDoc.recentSongIds.slice(0, 10)
    : [];
  const songIdsToHydrate = Array.from(
    new Set([
      ...rawEvTracks.map((t: any) => String(t._id || "").trim()),
      ...tasteSongIds.map((id: any) => String(id || "").trim()),
    ].filter(Boolean)),
  );
  const catalogDocs = songIdsToHydrate.length
    ? await findCatalogSongsByIds(songIdsToHydrate).catch(() => [])
    : [];
  const catalogById = new Map<string, any>(catalogDocs.map((doc) => [doc.songId, doc]));

  // Live-fetch up to 5 legacy track IDs absent from SongCatalog so "Unknown Track" resolves cleanly
  const missingTopIds = rawEvTracks
    .slice(0, 5)
    .map((t: any) => String(t._id || "").trim())
    .filter((id: string) => id && !catalogById.has(id));
  if (missingTopIds.length > 0) {
    const fetchedSongs = await withTimeout(
      fetchSongsByIds(missingTopIds),
      ENRICH_TIMEOUT_MS,
      [],
    );
    for (const s of fetchedSongs) {
      if (s?.id && !catalogById.has(s.id)) {
        catalogById.set(s.id, {
          songId: s.id,
          name: s.name,
          primaryArtists: s.primaryArtists,
          image: s.image,
          duration: s.duration,
        });
      }
    }
  }

  let hydratedTopTracks = rawEvTracks.slice(0, 5).map((t: any) => {
    const id = String(t._id || "").trim();
    const cat = catalogById.get(id);
    return {
      _id: id,
      title: cat?.name || "Unknown Track",
      artist: cat?.primaryArtists || t.artist || "Unknown Artist",
      coverUrl: cat?.image || "",
      duration: Number(t.duration || cat?.duration || 0),
      playCount: Number(t.playCount || 1),
    };
  });

  if (hydratedTopTracks.length === 0 && tasteSongIds.length > 0) {
    hydratedTopTracks = tasteSongIds
      .map((id: string) => catalogById.get(id))
      .filter(Boolean)
      .slice(0, 5)
      .map((cat: any) => ({
        _id: cat.songId,
        title: cat.name,
        artist: cat.primaryArtists,
        coverUrl: cat.image || "",
        duration: Number(cat.duration || 0),
        playCount: 1,
      }));
  }

  if (hydratedTopTracks.length === 0 && Array.isArray(userDoc?.likedSongs) && userDoc.likedSongs.length > 0) {
    hydratedTopTracks = userDoc.likedSongs.slice(0, 5).map((s: any) => ({
      _id: String(s.songId || ""),
      title: String(s.title || "Unknown Track"),
      artist: String(s.artist || "Unknown Artist"),
      coverUrl: String(s.albumArt || ""),
      duration: Number(s.duration || 0),
      playCount: 1,
    }));
  }

  let hydratedTopArtists = Array.isArray(evAggRes?.topArtists)
    ? evAggRes.topArtists.slice(0, 5)
    : [];
  if (hydratedTopArtists.length === 0 && Array.isArray(tasteDoc?.artists) && tasteDoc.artists.length > 0) {
    hydratedTopArtists = tasteDoc.artists.slice(0, 5).map((a: any) => ({
      _id: String(a.artistName || a.artistId || "").toLowerCase(),
      name: String(a.artistName || a.artistId || "Unknown Artist"),
      artistId: /^\d+$/.test(String(a.artistId || "")) ? String(a.artistId) : "",
      imageUrl: "",
      playCount: Math.max(1, Number(a.playCount || Math.round(a.score || 1))),
    }));
  }
  if (hydratedTopArtists.length === 0 && Array.isArray(userDoc?.likedSongs) && userDoc.likedSongs.length > 0) {
    const artistCounts = new Map<string, { name: string; imageUrl: string; count: number }>();
    for (const s of userDoc.likedSongs) {
      const primaryName = String(s?.artist || "").split(",")[0]?.trim();
      const key = primaryName.toLowerCase();
      if (!key || key === "unknown" || key === "unknown artist" || key === "various artists") {
        continue;
      }
      const existing = artistCounts.get(key);
      if (existing) {
        existing.count += 1;
      } else {
        artistCounts.set(key, {
          name: primaryName,
          imageUrl: String(s?.albumArt || ""),
          count: 1,
        });
      }
    }
    hydratedTopArtists = Array.from(artistCounts.entries())
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, 5)
      .map(([lowerKey, info]) => ({
        _id: lowerKey,
        name: info.name,
        artistId: "",
        imageUrl: info.imageUrl,
        playCount: info.count,
      }));
  }

  let hydratedLangs = Array.isArray(evAggRes?.topLanguages)
    ? evAggRes.topLanguages
    : [];
  if (hydratedLangs.length === 0 && Array.isArray(tasteDoc?.languages) && tasteDoc.languages.length > 0) {
    hydratedLangs = tasteDoc.languages.map((l: any) => ({
      _id: String(l.language || "").toLowerCase(),
      count: Math.max(1, Number(l.playCount || Math.round((l.weight || 0.1) * 100))),
    }));
  }

  const agg = {
    ...(evAggRes || {}),
    topTracks: hydratedTopTracks,
    topArtists: hydratedTopArtists,
    topLanguages: hydratedLangs,
    uniqueArtistsCount:
      evAggRes?.uniqueArtistsCount?.length > 0
        ? evAggRes.uniqueArtistsCount
        : hydratedTopArtists.length > 0
          ? [{ count: tasteDoc?.artists?.length || hydratedTopArtists.length }]
          : [],
  };

  return {
    eventTracksPlayed,
    eventSeconds,
    tasteTotalPlays,
    agg,
    statsTopArtists: hydratedTopArtists.map((a: any) => ({
      _id: a.name || a._id,
      count: Number(a.playCount || 1),
      albumArt: String(a.imageUrl || ""),
    })),
    statsTopSongs: hydratedTopTracks.map((t: any) => ({
      _id: t._id,
      title: t.title,
      artist: t.artist,
      albumArt: t.coverUrl || "",
      count: Number(t.playCount || 1),
    })),
    statsLanguages: hydratedLangs,
  };
}

export async function getWrapped2026(
  userId: string,
  timeZoneRaw?: string,
): Promise<Wrapped2026Response> {
  const timeZone = sanitizeTimeZone(timeZoneRaw);
  const cacheKey = `${WRAPPED_2026_CACHE_PREFIX}${userId}`;

  // 1. Check Upstash Redis (or in-memory fallback)
  try {
    const cachedRaw = await redisGet(cacheKey);
    if (cachedRaw) {
      const parsed = JSON.parse(cachedRaw) as Wrapped2026Response & {
        _tz?: string;
      };
      if (parsed && parsed._tz === timeZone) {
        const { _tz: _ignored, ...clean } = parsed;
        return clean;
      }
    }
  } catch {
    // Graceful fallback if Redis is unavailable or JSON is malformed
  }

  if (!mongoose.Types.ObjectId.isValid(userId)) {
    return {
      year: 2026,
      hasData: false,
      totalMinutes: 0,
      totalTracksPlayed: 0,
      topTracks: [],
      topArtists: [],
      topLanguages: [],
      peakMonth: { month: "—", minutes: 0 },
      listeningPersona: computePersona({
        hasData: false,
        totalTracksPlayed: 0,
        uniqueTracksCount: 0,
        uniqueArtistsCount: 0,
        lateNightPlays: 0,
        morningPlays: 0,
        topTrackPlayCount: 0,
        topArtistPlayCount: 0,
        languageCount: 0,
      }),
      insights: createEmptyInsights(),
    };
  }

  const userObjId = new mongoose.Types.ObjectId(userId);
  const [liveAgg, userDoc] = await Promise.all([
    runWrappedAggregation(userObjId, timeZone),
    User.findById(userId)
      .select("followedArtists totalListeningTime totalSongsPlayed createdAt likedSongs")
      .lean()
      .catch(() => null),
  ]);

  const likedSongsCount = Array.isArray(userDoc?.likedSongs)
    ? userDoc.likedSongs.length
    : 0;
  const followedArtistsCount = Array.isArray(userDoc?.followedArtists)
    ? userDoc.followedArtists.length
    : 0;

  const liveSummary = liveAgg?.summary?.[0];
  const historyTracksPlayed = Number(liveSummary?.totalTracksPlayed || 0);
  const historySeconds = Math.max(0, Number(liveSummary?.totalSeconds || 0));
  const profileSeconds = Math.max(0, Number(userDoc?.totalListeningTime || 0) || 0);
  const storedSongsPlayed = Math.max(0, Number((userDoc as any)?.totalSongsPlayed || 0) || 0);
  const accountCreatedIn2026OrLater =
    !userDoc?.createdAt || new Date(userDoc.createdAt) >= START_2026;
  const hasData =
    historyTracksPlayed > 0 ||
    storedSongsPlayed > 0 ||
    (accountCreatedIn2026OrLater && profileSeconds > 0);

  if (!hasData) {
    const emptyResponse: Wrapped2026Response = {
      year: 2026,
      hasData: false,
      totalMinutes: 0,
      totalTracksPlayed: 0,
      topTracks: [],
      topArtists: [],
      topLanguages: [],
      peakMonth: { month: "—", minutes: 0 },
      listeningPersona: computePersona({
        hasData: false,
        totalTracksPlayed: 0,
        uniqueTracksCount: 0,
        uniqueArtistsCount: 0,
        lateNightPlays: 0,
        morningPlays: 0,
        topTrackPlayCount: 0,
        topArtistPlayCount: 0,
        languageCount: 0,
      }),
      insights: createEmptyInsights(likedSongsCount, followedArtistsCount),
    };
    await redisSet(
      cacheKey,
      JSON.stringify({ ...emptyResponse, _tz: timeZone }),
      WRAPPED_CACHE_TTL_SEC,
    ).catch(() => {});
    return emptyResponse;
  }

  // Recover pre-90-day play breakdown when ListeningHistory expired or is empty
  const recovery =
    historyTracksPlayed === 0 ||
    (profileSeconds > historySeconds + 600 && historyTracksPlayed < 3)
      ? await recoverStatsFromEventsAndTaste(userObjId, userDoc, {
          startDate: START_2026,
          endDate: END_2026,
          timeZone,
        })
      : null;

  const agg =
    historyTracksPlayed > 0
      ? liveAgg
      : recovery?.agg || liveAgg;

  const summary = agg?.summary?.[0];
  const effectiveDetailTracks = Math.max(
    historyTracksPlayed,
    recovery?.eventTracksPlayed || 0,
  );
  const recentWindowMinutes =
    historySeconds > 0 ? Math.max(1, Math.round(historySeconds / 60)) : 0;

  // Reconcile rolling 90-day ListeningHistory sum against cumulative 2026 User.totalListeningTime
  // so Wrapped matches the Profile Page Listen Time accurately instead of under-reporting aged-out history.
  const totalListeningSeconds =
    accountCreatedIn2026OrLater &&
    profileSeconds > Math.max(historySeconds, recovery?.eventSeconds || 0)
      ? profileSeconds
      : Math.max(historySeconds, recovery?.eventSeconds || 0);
  const totalTracksPlayed = reconcileTracksPlayedCount({
    storedTracksPlayed: storedSongsPlayed,
    historyTracksPlayed,
    eventTracksPlayed: recovery?.eventTracksPlayed || 0,
    tasteTotalPlays: recovery?.tasteTotalPlays || 0,
    historySeconds,
    eventSeconds: recovery?.eventSeconds || 0,
    profileSeconds: totalListeningSeconds,
  });

  const totalMinutes =
    totalListeningSeconds > 0
      ? Math.max(1, Math.round(totalListeningSeconds / 60))
      : 0;
  const totalHoursFormatted = formatHoursMinutes(totalListeningSeconds);

  const uniqueTracksCount = Math.max(
    Array.isArray(summary?.uniqueSongIds)
      ? summary.uniqueSongIds.filter(Boolean).length
      : 0,
    Array.isArray(agg?.topTracks) ? agg.topTracks.length : 0,
  );
  const uniqueArtistsCount = Math.max(
    Number(agg?.uniqueArtistsCount?.[0]?.count || 0),
    Array.isArray(agg?.topArtists) ? agg.topArtists.length : 0,
  );

  // Hydrate topTracks with SongCatalog previewUrls
  const rawTopTracks = Array.isArray(agg?.topTracks) ? agg.topTracks : [];
  const topTrackIds = rawTopTracks
    .map((t: any) => String(t._id || "").trim())
    .filter(Boolean);

  const catalogDocs = topTrackIds.length
    ? await findCatalogSongsByIds(topTrackIds).catch(() => [])
    : [];
  const catalogMap = new Map(catalogDocs.map((doc) => [doc.songId, doc]));

  const topTracks: WrappedTrack[] = rawTopTracks.map((t: any) => {
    const id = String(t._id || "").trim();
    const cat = catalogMap.get(id);
    const previewUrl = cat
      ? pickBestAudioUrl(cat.downloadUrl as any, cat.streamUrl)
      : null;
    const coverUrl = upscaleImage(t.coverUrl) || upscaleImage(cat?.image) || "";
    const duration = Number(t.duration || cat?.duration || 0) || 0;

    return {
      id,
      title: decodeHtmlEntities(String(t.title || cat?.name || "Unknown Track")),
      artist: decodeHtmlEntities(
        String(t.artist || cat?.primaryArtists || "Unknown Artist"),
      ),
      coverUrl,
      playCount: Number(t.playCount || 0),
      previewUrl,
      duration,
    };
  });

  if (topTracks[0] && !topTracks[0].previewUrl && topTracks[0].id) {
    const songDetails = await withTimeout(
      getSongDetails(topTracks[0].id),
      ENRICH_TIMEOUT_MS,
      null,
    );
    if (songDetails) {
      topTracks[0].previewUrl = pickBestAudioUrl(
        songDetails.downloadUrl,
        songDetails.streamUrl,
      );
      if (!topTracks[0].coverUrl) {
        topTracks[0].coverUrl = upscaleImage(songDetails.image);
      }
      if (!topTracks[0].duration && songDetails.duration) {
        topTracks[0].duration = Number(songDetails.duration) || 0;
      }
    }
  }

  // Enrich topArtists images from followedArtists or fast JioSaavn lookup (fallback to albumArt)
  const rawTopArtists = Array.isArray(agg?.topArtists) ? agg.topArtists : [];
  const followedMap = new Map<string, string>();
  for (const fa of userDoc?.followedArtists || []) {
    if (fa?.image) {
      if (fa.id) followedMap.set(String(fa.id), upscaleImage(fa.image));
      if (fa.name) {
        followedMap.set(fa.name.trim().toLowerCase(), upscaleImage(fa.image));
      }
    }
  }

  const topArtists: WrappedArtist[] = await Promise.all(
    rawTopArtists.map(async (a: any) => {
      const name = decodeHtmlEntities(String(a.name || "Unknown Artist"));
      const artistId = String(a.artistId || "").trim();
      const lower = name.toLowerCase();
      const fallbackImg = upscaleImage(a.imageUrl);

      let imageUrl =
        (artistId && followedMap.get(artistId)) || followedMap.get(lower) || "";

      if (!imageUrl) {
        if (artistId) {
          const details = await withTimeout(
            getArtistDetails(artistId),
            ENRICH_TIMEOUT_MS,
            null,
          );
          const candidate = upscaleImage(details?.image);
          if (candidate) imageUrl = candidate;
        }
        if (!imageUrl) {
          const results = await withTimeout(
            searchArtists(name, 1),
            ENRICH_TIMEOUT_MS,
            [],
          );
          const first = Array.isArray(results) ? results[0] : null;
          const candidate = upscaleImage(first?.image);
          if (candidate) imageUrl = candidate;
        }
      }

      return {
        name,
        playCount: Number(a.playCount || 0),
        imageUrl: imageUrl || fallbackImg,
      };
    }),
  );

  // Language percentages across all tagged 2026 plays
  const rawLangs = Array.isArray(agg?.topLanguages) ? agg.topLanguages : [];
  const totalTaggedPlays = rawLangs.reduce(
    (sum: number, item: any) => sum + Number(item?.count || 0),
    0,
  );
  const topLanguages: WrappedLanguage[] = rawLangs
    .slice(0, 3)
    .map((item: any) => {
      const count = Number(item?.count || 0);
      const percentage =
        totalTaggedPlays > 0
          ? Math.max(1, Math.round((count / totalTaggedPlays) * 100))
          : 0;
      return {
        language: formatLanguageLabel(String(item?._id || "")),
        percentage,
        count,
      };
    });

  // Peak Month
  const peakRow = agg?.peakMonth?.[0];
  const peakMonthIdx = Number(peakRow?._id || 0);
  const peakMonthSeconds = Number(peakRow?.totalSeconds || 0);
  const peakMonth: WrappedPeakMonth = {
    month:
      peakMonthIdx >= 1 && peakMonthIdx <= 12
        ? MONTH_NAMES[peakMonthIdx - 1]
        : "—",
    minutes:
      peakMonthSeconds > 0
        ? Math.max(1, Math.round(peakMonthSeconds / 60))
        : 0,
  };

  // Pure time-of-day, streak, peak hour, day-of-week & marathon insights
  const lateNightPlays = Number(summary?.lateNightPlays || 0);
  const morningPlays = Number(summary?.morningPlays || 0);
  const afternoonPlays = Number(summary?.afternoonPlays || 0);
  const eveningPlays = Number(summary?.eveningPlays || 0);

  const timeOfDayBreakdown =
    effectiveDetailTracks > 0
      ? [
          {
            period: "Dawn",
            plays: morningPlays,
            percentage: Math.round((morningPlays / effectiveDetailTracks) * 100),
          },
          {
            period: "Afternoon",
            plays: afternoonPlays,
            percentage: Math.round((afternoonPlays / effectiveDetailTracks) * 100),
          },
          {
            period: "Evening",
            plays: eveningPlays,
            percentage: Math.round((eveningPlays / effectiveDetailTracks) * 100),
          },
          {
            period: "After Dark",
            plays: lateNightPlays,
            percentage: Math.round((lateNightPlays / effectiveDetailTracks) * 100),
          },
        ]
      : [];

  const activeDaysList: string[] = Array.isArray(summary?.activeDays)
    ? summary.activeDays.filter(Boolean)
    : [];
  const activeDaysCount = activeDaysList.length;
  const longestStreakDays = computeLongestStreak(activeDaysList);

  const detailSeconds =
    historyTracksPlayed > 0 ? historySeconds : recovery?.eventSeconds || 0;
  const avgTrackDurationSec =
    effectiveDetailTracks > 0 && detailSeconds > 0
      ? Math.round(detailSeconds / effectiveDetailTracks)
      : totalTracksPlayed > 0
        ? Math.round(totalListeningSeconds / totalTracksPlayed)
        : 0;
  const repeatRatePercent =
    effectiveDetailTracks > 0
      ? Math.max(
          0,
          Math.round((1 - uniqueTracksCount / effectiveDetailTracks) * 100),
        )
      : 0;

  const peakHourRow = agg?.byHour?.[0];
  const peakHourVal = Number(peakHourRow?._id ?? 0);
  const peakHour = peakHourRow
    ? {
        label: formatHourRange(peakHourVal),
        hour: peakHourVal,
        plays: Number(peakHourRow.plays || 0),
      }
    : { label: "—", hour: 0, plays: 0 };

  const dayRow = agg?.byDayOfWeek?.[0];
  const dayNum = Number(dayRow?._id || 0); // MongoDB $dayOfWeek: 1=Sun..7=Sat
  const dayPlays = Number(dayRow?.plays || 0);
  const favoriteDay =
    dayNum >= 1 && dayNum <= 7
      ? {
          day: DAY_NAMES[dayNum - 1],
          plays: dayPlays,
          percentage:
            effectiveDetailTracks > 0
              ? Math.round((dayPlays / effectiveDetailTracks) * 100)
              : 0,
        }
      : { day: "—", plays: 0, percentage: 0 };

  const marathonRow = agg?.marathonDay?.[0];
  const marathonDay = marathonRow?._id
    ? {
        date: formatIsoDateLabel(String(marathonRow._id)),
        plays: Number(marathonRow.plays || 0),
        minutes:
          Number(marathonRow.totalSeconds || 0) > 0
            ? Math.max(1, Math.round(Number(marathonRow.totalSeconds) / 60))
            : 0,
      }
    : null;

  const topTrackMinutes =
    topTracks[0] && topTracks[0].duration > 0
      ? Math.max(
          1,
          Math.round((topTracks[0].playCount * topTracks[0].duration) / 60),
        )
      : 0;

  const afterDarkPercent =
    effectiveDetailTracks > 0
      ? Math.round((lateNightPlays / effectiveDetailTracks) * 100)
      : 0;

  const listeningPersona = computePersona({
    hasData: true,
    totalTracksPlayed,
    uniqueTracksCount,
    uniqueArtistsCount,
    lateNightPlays,
    morningPlays,
    topTrackPlayCount: topTracks[0]?.playCount || 0,
    topArtistPlayCount: topArtists[0]?.playCount || 0,
    languageCount: rawLangs.length,
  });

  const achievements = buildAchievements({
    totalMinutes,
    totalTracksPlayed,
    likedSongsCount,
    uniqueArtistsCount,
    longestStreakDays,
    afterDarkPercent,
    topTrackPlayCount: topTracks[0]?.playCount || 0,
    languageCount: rawLangs.length,
  });

  const payload: Wrapped2026Response = {
    year: 2026,
    hasData: true,
    totalMinutes,
    totalTracksPlayed,
    topTracks,
    topArtists,
    topLanguages,
    peakMonth,
    listeningPersona,
    insights: {
      totalListeningSeconds,
      totalHoursFormatted,
      recentWindowMinutes,
      likedSongsCount,
      followedArtistsCount,
      uniqueTracksCount,
      uniqueArtistsCount,
      activeDaysCount,
      longestStreakDays,
      avgTrackDurationSec,
      repeatRatePercent,
      favoriteDay,
      peakHour,
      timeOfDayBreakdown,
      marathonDay,
      topTrackMinutes,
      achievements,
    },
  };

  await redisSet(
    cacheKey,
    JSON.stringify({ ...payload, _tz: timeZone }),
    WRAPPED_CACHE_TTL_SEC,
  ).catch(() => {});

  return payload;
}
