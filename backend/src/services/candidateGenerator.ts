// ════════════════════════════════════════════════════════════════
// CANDIDATE GENERATOR ENGINE — Step 2 & Step 6
// Redesigned Candidate Harvester with Hard Eligibility Gatekeeper
// ════════════════════════════════════════════════════════════════

import { IUserTasteProfile } from "../models/UserTasteProfile.js";
import { SessionState } from "./sessionEngine.js";
import { Song, searchSongs, getSuggestions, normalizeSongsToCanonical } from "./jiosaavn.js";
import { getRelatedArtists } from "./artistGraphService.js";
import { User } from "../models/User.js";
import { getNegativeAffinityProfile } from "./negativeAffinity.js";
import { computeLanguageConfidence, evaluateCandidateEligibility, EligibilityContext } from "./eligibilityFilter.js";
import { detectActiveEcosystemCluster, getEcosystemArtists } from "./tasteClusters.js";
import { cache } from "./cache.js";

export interface CandidatePoolResult {
  candidates: Song[];
  candidateSourcesMap: Map<string, string[]>; // songId -> sources
}

interface RawCandidateItem {
  song: Song;
  source: string;
}

export async function generateCandidatePool(
  tasteProfile: IUserTasteProfile | null,
  sessionState: SessionState | null,
  allowedLangs: string[],
  excludeIds: Set<string>,
  userId?: string,
  targetCount: number = 200,
  preloadedLikedSongs?: { songId: string }[],
): Promise<CandidatePoolResult> {
  const candidateMap = new Map<string, Song>();
  const sourcesMap = new Map<string, string[]>();

  // 1. Build Eligibility Context + fetch related artists & liked seeds concurrently
  const topFiveArtists = (tasteProfile?.artists || []).slice(0, 5);
  const shouldFetchLiked = Boolean(userId && userId !== "guest" && !preloadedLikedSongs);

  const [negativeProfile, relatedLists, userDoc] = await Promise.all([
    getNegativeAffinityProfile(userId || ""),
    topFiveArtists.length > 0
      ? Promise.all(
          topFiveArtists.map((a) => getRelatedArtists(a.artistName, 3).catch(() => [] as string[])),
        )
      : Promise.resolve([] as string[][]),
    shouldFetchLiked
      ? User.findById(userId).select("likedSongs").lean().catch(() => null)
      : Promise.resolve(null),
  ]);

  const { highConfidenceLangs } = computeLanguageConfidence(tasteProfile);

  const userArtists = new Set<string>(
    (tasteProfile?.artists || []).map((a) => a.artistName.toLowerCase()),
  );

  const relatedArtistsBySeed = new Map<string, string[]>();
  const relatedArtists = new Set<string>();
  topFiveArtists.forEach((a, idx) => {
    const rels = relatedLists[idx] || [];
    relatedArtistsBySeed.set(a.artistName, rels);
    for (const r of rels) relatedArtists.add(r.toLowerCase());
  });

  const sessionArtist = sessionState?.dominantArtists?.[0] || tasteProfile?.artists?.[0]?.artistName || "";
  const activeCluster = detectActiveEcosystemCluster(sessionArtist, sessionState?.dominantLanguage);

  const eligibilityContext: EligibilityContext = {
    allowedLanguages: highConfidenceLangs,
    userArtists,
    relatedArtists,
    negativeProfile,
    activeCluster,
  };

  const addCandidate = (song: Song, sourceTag: string) => {
    if (!song || !song.id || excludeIds.has(song.id)) return;

    // HARD ELIGIBILITY CHECK: Reject songs failing language, negative affinity, or cluster rules
    const eligibility = evaluateCandidateEligibility(song, eligibilityContext);
    if (!eligibility.eligible) return; // HARD REJECT: Never enter ranking pool!

    const existing = candidateMap.get(song.id);
    if (!existing) {
      candidateMap.set(song.id, song);
      sourcesMap.set(song.id, [sourceTag]);
    } else {
      const srcList = sourcesMap.get(song.id) || [];
      if (!srcList.includes(sourceTag)) srcList.push(sourceTag);
    }
  };

  const primaryLang = Array.from(highConfidenceLangs)[0] || tasteProfile?.topLanguage || "";
  const langSuffix = primaryLang && primaryLang !== "english" ? ` ${primaryLang}` : "";
  const likedSongsList = preloadedLikedSongs ?? userDoc?.likedSongs ?? [];

  const poolCacheKey = `rec:cand_raw:${userId || "guest"}:${primaryLang || "any"}:${sessionArtist.toLowerCase()}`;

  // Fetch all upstream candidate sources concurrently in 1 wave and cache raw pool (5 min)
  const rawItems = await cache.getOrSet<RawCandidateItem[]>(
    poolCacheKey,
    300,
    async () => {
      const topArtists = (tasteProfile?.artists || []).slice(0, 8);
      const relatedQueries: string[] = [];
      for (const a of topArtists.slice(0, 5)) {
        const related = relatedArtistsBySeed.get(a.artistName) || [];
        for (const rel of related) {
          relatedQueries.push(`${rel}${langSuffix}`);
        }
      }
      const recentLiked = likedSongsList.length > 0 ? [...likedSongsList].reverse().slice(0, 6) : [];
      const ecosystemArtists = sessionArtist
        ? Array.from(getEcosystemArtists(sessionArtist)).slice(0, 4)
        : [];

      const [artistRes, relatedRes, likedRes, ecoRes] = await Promise.all([
        topArtists.length > 0
          ? Promise.allSettled(topArtists.map((a) => searchSongs(`${a.artistName}${langSuffix}`, 15)))
          : Promise.resolve([] as PromiseSettledResult<Song[]>[]),
        relatedQueries.length > 0
          ? Promise.allSettled(relatedQueries.slice(0, 8).map((q) => searchSongs(q, 10)))
          : Promise.resolve([] as PromiseSettledResult<Song[]>[]),
        recentLiked.length > 0
          ? Promise.allSettled(recentLiked.map((l) => getSuggestions(l.songId, 15)))
          : Promise.resolve([] as PromiseSettledResult<Song[]>[]),
        ecosystemArtists.length > 0
          ? Promise.allSettled(ecosystemArtists.map((a) => searchSongs(`${a}${langSuffix}`, 10)))
          : Promise.resolve([] as PromiseSettledResult<Song[]>[]),
      ]);

      const collected: RawCandidateItem[] = [];
      const pushSettled = (results: PromiseSettledResult<Song[]>[], source: string) => {
        for (const res of results) {
          if (res.status === "fulfilled" && Array.isArray(res.value)) {
            for (const s of normalizeSongsToCanonical(res.value)) {
              if (s?.id) collected.push({ song: s, source });
            }
          }
        }
      };

      pushSettled(artistRes, "favorite_artists");
      pushSettled(relatedRes, "similar_artists");
      pushSettled(likedRes, "liked_seeds");
      pushSettled(ecoRes, "session_ecosystem");

      return collected;
    },
    (items) => Array.isArray(items) && items.length > 0,
  );

  for (const item of rawItems) {
    addCandidate(item.song, item.source);
  }

  const rawCandidates = Array.from(candidateMap.values());

  return {
    candidates: rawCandidates.slice(0, targetCount),
    candidateSourcesMap: sourcesMap,
  };
}
