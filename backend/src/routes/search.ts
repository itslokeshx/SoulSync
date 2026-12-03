import { Router, Response } from "express";
import { enhancedSearch, parseQuery } from "../services/searchEnhancer.js";
import {
  Song,
  normalizeSongToCanonical,
  normalizeSongsToCanonical,
  searchSongsHybrid,
  searchSongs,
  searchCatalogSongs,
  getTopCatalogSongsByLanguages,
  searchAll,
  searchAlbums,
  searchArtists,
  rankArtists,
  isSpamOrLabelArtist,
  fetchArtistSongs,
  fetchAlbumSongs,
  fetchSongById,
  fetchSongsByIds,
  getSuggestions,
  getTopSearches,
  getArtistDetails,
  getAlbumDetails,
  decodeHtmlEntities,
  markUserQueryStart,
  markUserQueryEnd,
} from "../services/jiosaavn.js";
import { redisGet, redisSet } from "../services/redis.js";
import { cache } from "../services/cache.js";
import {
  rankSongs,
  dedupSongs,
  buildSearchQueries,
  getKnownSongIds,
  getKnownArtist,
  type RankedSong,
} from "../services/searchRanker.js";
import { MAJOR_INTERNATIONAL_ARTISTS } from "../services/scoringUtils.js";
import { SoftAuthRequest, softAuth } from "../middleware/softAuth.js";
import { getTasteProfile, getNextRecommendations } from "../services/recommendationEngine.js";
import { User } from "../models/User.js";
import { recordSearchClick, recordPlaybackTelemetry } from "../services/telemetryStore.js";

const router = Router();

router.get("/", softAuth, async (req: SoftAuthRequest, res: Response): Promise<void> => {
  const q = String(req.query.q || "").trim();
  const lang = String(req.query.lang || "").toLowerCase();
  const limit = Math.min(Number(req.query.limit || 60), 100);

  if (!q) {
    res.json({ songs: [], artists: [], albums: [], query: "" });
    return;
  }

  const userId = req.userId;
  const cacheKey = `search:v12:${q.toLowerCase()}:${lang}:${userId || "guest"}`;
  try {
    const hit = await redisGet(cacheKey);
    if (hit) {
      const cached = JSON.parse(hit);
      if (Array.isArray(cached.songs) && cached.songs.length > limit) {
        cached.songs = cached.songs.slice(0, limit);
        cached.total = cached.songs.length;
      }
      res.json(cached);
      return;
    }
  } catch {
    /* miss */
  }

  markUserQueryStart();
  try {
    const result = await cache.singleFlight(cacheKey, async () => {
      const parsed = parseQuery(q, lang || undefined);
      const { queries, knownArtist } = buildSearchQueries(parsed.normalizedQuery || q);
      const effectiveArtist = knownArtist || parsed.entities.artist || null;

      const queryLang = parsed.entities.language?.toLowerCase() || null;
      const artistLower = (effectiveArtist || "").toLowerCase();
      const isIntlArtist =
        Boolean(artistLower) &&
        MAJOR_INTERNATIONAL_ARTISTS.some((ka) => artistLower.includes(ka));
      const isIntlGenre =
        Boolean(parsed.entities.genre) &&
        ["pop", "rock", "hip hop", "rap", "edm", "phonk", "rnb", "jazz", "metal", "indie", "country", "kpop"].includes(
          parsed.entities.genre!,
        ) &&
        queryLang !== "hindi" &&
        queryLang !== "tamil" &&
        queryLang !== "telugu" &&
        queryLang !== "punjabi";
      const isInternationalQuery =
        queryLang === "english" ||
        queryLang === "korean" ||
        queryLang === "spanish" ||
        (parsed.intent === "director_songs" &&
          parsed.entities.director === "Christopher Nolan") ||
        isIntlArtist ||
        isIntlGenre;
      const explicitLang =
        queryLang || (parsed.entities.genre === "kpop" ? "korean" : null);
      const allowedLanguages =
        parsed.entities.genre === "kpop"
          ? ["korean", "english"]
          : explicitLang
            ? [explicitLang]
            : [];
      const profilePrefLang =
        explicitLang || isInternationalQuery ? undefined : lang || undefined;

      const isSemanticIntent = [
        "director_songs",
        "actor_songs",
        "movie_songs",
        "mood_playlist",
        "bgm_search",
        "language_top",
        "era_songs",
        "genre_songs",
      ].includes(parsed.intent);

      const combinedQueries = Array.from(
        new Set(
          (isSemanticIntent
            ? [...parsed.expandedQueries, ...queries]
            : [...queries, ...parsed.expandedQueries]
          )
            .map((s) => s.trim())
            .filter(Boolean),
        ),
      );
      const primaryQuery = combinedQueries[0] || q;
      const fallbackQueries = combinedQueries.slice(1, isSemanticIntent ? 5 : 4);

      // Phase 0: Inject verified IDs across original query, normalized query, & resolved entities
      const pinnedIds = Array.from(
        new Set([
          ...getKnownSongIds(q),
          ...getKnownSongIds(parsed.normalizedQuery),
          ...(parsed.entities.artist ? getKnownSongIds(parsed.entities.artist) : []),
          ...(parsed.entities.director ? getKnownSongIds(parsed.entities.director) : []),
          ...(parsed.entities.movie ? getKnownSongIds(parsed.entities.movie) : []),
        ]),
      ).slice(0, 8);

      const entityQueryTarget =
        parsed.entities.artist ||
        parsed.entities.movie ||
        parsed.entities.relatedMovies?.[0] ||
        primaryQuery;
      const artistSearchTarget =
        parsed.entities.artist ||
        parsed.entities.relatedArtists?.[0] ||
        parsed.entities.movie ||
        q;
      const catalogQueries = isSemanticIntent
        ? combinedQueries.slice(0, 4)
        : [q, parsed.normalizedQuery, primaryQuery, ...fallbackQueries];
      const topCatalogLangs =
        parsed.intent === "language_top"
          ? allowedLanguages.length > 0
            ? allowedLanguages
            : profilePrefLang
              ? [profilePrefLang]
              : []
          : [];

      // Phase 1: all upstream + local SongCatalog sources in parallel
      const [
        pinnedRes,
        hybridRes,
        fallbackRes,
        catalogRes,
        topLangCatalogRes,
        allRes,
        artistRes,
        directAlbumRes,
      ] = await Promise.allSettled([
        pinnedIds.length ? fetchSongsByIds(pinnedIds) : Promise.resolve([]),
        searchSongsHybrid(primaryQuery, 50, effectiveArtist),
        fallbackQueries.length > 0
          ? Promise.allSettled(fallbackQueries.map((fq) => searchSongs(fq, 30)))
          : Promise.resolve([]),
        searchCatalogSongs(catalogQueries, 35),
        topCatalogLangs.length > 0
          ? getTopCatalogSongsByLanguages(topCatalogLangs, 35)
          : Promise.resolve([]),
        searchAll(entityQueryTarget),
        searchArtists(artistSearchTarget, 8),
        searchAlbums(parsed.entities.movie || entityQueryTarget, 50),
      ]);

      const rawSongs: any[] = [];
      const seenIds = new Set<string>();
      const addSongs = (songs: any[]) => {
        for (const s of songs) {
          const id = String(s.id || s.songId || "").trim();
          if (id && !seenIds.has(id)) {
            seenIds.add(id);
            rawSongs.push(s);
          }
        }
      };

      const upstreamRankMap = new Map<string, number>();
      if (hybridRes.status === "fulfilled") {
        hybridRes.value.forEach((s: any, idx: number) => {
          const sid = String(s?.id || s?.songId || "").trim();
          if (sid && !upstreamRankMap.has(sid)) {
            upstreamRankMap.set(sid, idx);
          }
        });
      }

      if (pinnedRes.status === "fulfilled") addSongs(pinnedRes.value);
      if (topLangCatalogRes.status === "fulfilled") addSongs(topLangCatalogRes.value);
      if (catalogRes.status === "fulfilled") addSongs(catalogRes.value);
      if (hybridRes.status === "fulfilled") addSongs(hybridRes.value);
      if (fallbackRes.status === "fulfilled") {
        for (const r of fallbackRes.value) {
          if (r.status === "fulfilled") addSongs(r.value);
        }
      }
      if (allRes.status === "fulfilled") addSongs(allRes.value.songs);

      // Rank songs FIRST so downstream artist & discography enrichment uses the true top hits
      let userContext: any = undefined;
      if (userId) {
        try {
          const [tasteProfile, userDoc] = await Promise.all([
            getTasteProfile(userId),
            User.findById(userId).select("likedSongs preferences").lean(),
          ]);
          userContext = {
            favoriteArtists: new Set(
              (tasteProfile?.artists || []).map((a: any) => a.artistName.toLowerCase()),
            ),
            preferredLanguages: new Set([
              ...(tasteProfile?.languages || []).map((l: any) => l.language.toLowerCase()),
              ...(userDoc?.preferences?.languages || []).map((l: string) => l.toLowerCase()),
            ]),
            likedSongIds: new Set(
              (userDoc?.likedSongs || []).map((s: any) => s.songId).filter(Boolean),
            ),
          };
        } catch {}
      }

      const effectiveLang = explicitLang || profilePrefLang;
      const normalized = normalizeSongsToCanonical(rawSongs);
      const deduped = dedupSongs(normalized as RankedSong[], effectiveLang) as Song[];
      const ranked = rankSongs(
        deduped as RankedSong[],
        parsed.normalizedQuery || q,
        profilePrefLang,
        effectiveArtist ?? undefined,
        userContext,
        {
          intent: parsed.intent,
          movie: parsed.entities.movie,
          director: parsed.entities.director,
          actor: parsed.entities.actor,
          mood: parsed.entities.mood,
          format: parsed.entities.format,
          language: parsed.entities.language,
          explicitLanguage: explicitLang,
          allowedLanguages,
          genre: parsed.entities.genre,
          isInternationalQuery,
          yearRange: parsed.entities.yearRange,
          relatedMovies: parsed.entities.relatedMovies,
          relatedArtists: parsed.entities.relatedArtists,
          upstreamRankMap,
          pinnedIdSet: new Set(pinnedIds),
        },
      ) as Song[];

      const allowedSet = new Set(allowedLanguages);
      const langFiltered =
        allowedSet.size > 0
          ? ranked.filter((s) => allowedSet.has((s.language || "").toLowerCase()))
          : [];
      const finalRanked = langFiltered.length >= 6 ? langFiltered : ranked;
      const allSongs = finalRanked.slice(0, 100);
      const songs = allSongs.slice(0, limit);

      // Merge albums from searchAll + searchAlbums
      const albumMap = new Map<string, any>();
      const allResAlbums = allRes.status === "fulfilled" ? allRes.value.albums : [];
      const directAlbums = directAlbumRes.status === "fulfilled" ? directAlbumRes.value : [];

      for (const alb of [...allResAlbums, ...directAlbums]) {
        const id = String(alb.id || "");
        if (id && !albumMap.has(id)) {
          albumMap.set(id, {
            ...alb,
            name: decodeHtmlEntities(alb.name || alb.title || ""),
            primaryArtists: decodeHtmlEntities(
              alb.primaryArtists || alb.artist || "Various Artists",
            ),
          });
        }
      }

      const tempAlbums = Array.from(albumMap.values());

      // Enrich artists from RANKED top songs first (plus albums for non-single-title searches)
      const extractedNames = new Set<string>();
      for (const s of allSongs.slice(0, 5)) {
        const names = (s.primaryArtists || (s as any).artist || "").split(",");
        for (const n of names) {
          const cleanN = n.trim();
          if (
            cleanN &&
            cleanN !== "Various Artists" &&
            cleanN !== "Unknown Artist" &&
            !isSpamOrLabelArtist(cleanN)
          ) {
            extractedNames.add(cleanN);
          }
        }
      }
      if (parsed.intent !== "specific_song" || extractedNames.size < 3) {
        for (const alb of tempAlbums.slice(0, 4)) {
          const names = (alb.primaryArtists || alb.artist || "").split(",");
          for (const n of names) {
            const cleanN = n.trim();
            if (
              cleanN &&
              cleanN !== "Various Artists" &&
              cleanN !== "Unknown Artist" &&
              !isSpamOrLabelArtist(cleanN)
            ) {
              extractedNames.add(cleanN);
            }
          }
        }
      }

      // Always fetch official artist cards for extracted top song/soundtrack artists first
      const verifiedSoundtrackArtists: any[] = [];
      if (extractedNames.size > 0) {
        try {
          const extraArtistRes = await Promise.allSettled(
            Array.from(extractedNames)
              .slice(0, 4)
              .map((name) => searchArtists(name, 2)),
          );
          for (const r of extraArtistRes) {
            if (r.status === "fulfilled" && Array.isArray(r.value) && r.value.length > 0) {
              const first = r.value[0];
              if (first && first.id && !isSpamOrLabelArtist(first.name || first.title || "")) {
                verifiedSoundtrackArtists.push(first);
              }
            }
          }
        } catch {}
      }

      // Function to extract canonical base name (e.g. "Anirudh Ravichander" from "Anirudh Ravichander Feat. Dhanush")
      const getCanonicalArtistName = (name: string): string => {
        if (!name) return "";
        return decodeHtmlEntities(name)
          .replace(/\s*feat\..*$/i, "")
          .replace(/\s*ft\..*$/i, "")
          .replace(/\s*featuring.*$/i, "")
          .replace(/\s*&.*$/i, "")
          .replace(/\s*x\s+.*$/i, "")
          .replace(/\s*,.*$/i, "")
          .trim()
          .toLowerCase();
      };

      const artistMap = new Map<string, any>();
      const seenCanonicalArtists = new Set<string>();

      const addArtistIfClean = (a: any, isExtracted = false) => {
        const id = String(a.id || "");
        if (!id || artistMap.has(id)) return false;

        const rawName = decodeHtmlEntities(a.name || a.title || "").trim();
        if (!rawName || isSpamOrLabelArtist(rawName)) return false;

        const canonicalBase = getCanonicalArtistName(rawName);
        const isFeatVariant = /\b(feat|ft|featuring|&)\b/i.test(rawName);

        if (isFeatVariant && seenCanonicalArtists.has(canonicalBase)) {
          return false;
        }

        if (!isExtracted) {
          const qLower = (parsed.normalizedQuery || q).toLowerCase().trim();
          const aNameLower = rawName.toLowerCase();
          const isExactOrPrefix =
            aNameLower === qLower ||
            aNameLower.startsWith(qLower) ||
            qLower.startsWith(aNameLower);
          const isExtractedMatch =
            extractedNames.has(rawName) || extractedNames.has(canonicalBase);

          if (!isExactOrPrefix && !isExtractedMatch) {
            return false;
          }
        }

        seenCanonicalArtists.add(canonicalBase);
        artistMap.set(id, { ...a, name: rawName });
        return true;
      };

      for (const a of verifiedSoundtrackArtists) {
        addArtistIfClean(a, true);
      }

      const allResArtists =
        allRes.status === "fulfilled" ? allRes.value.artists : [];
      const directArtists: any[] =
        artistRes.status === "fulfilled" ? artistRes.value : [];

      for (const a of [...allResArtists, ...directArtists]) {
        addArtistIfClean(a, false);
      }

      if (artistMap.size < 2) {
        for (const a of [...allResArtists, ...directArtists]) {
          const id = String(a.id || "");
          const rawName = decodeHtmlEntities(a.name || a.title || "").trim();
          if (id && rawName && !artistMap.has(id) && !isSpamOrLabelArtist(rawName)) {
            artistMap.set(id, { ...a, name: rawName });
          }
        }
      }

      const rankedArtistsList = rankArtists(
        parsed.entities.artist ||
          allSongs[0]?.primaryArtists?.split(",")[0]?.trim() ||
          parsed.normalizedQuery ||
          q,
        Array.from(artistMap.values()),
      );
      const artists = rankedArtistsList.slice(0, 8);

      // If top artist exists, fetch top artist's dedicated discography albums and merge them!
      if (artists.length > 0) {
        try {
          const topArtistDetails = await getArtistDetails(String(artists[0].id)).catch(() => null);
          const artistAlbums = topArtistDetails?.albums || topArtistDetails?.top_albums || [];
          for (const alb of artistAlbums) {
            const id = String(alb.id || "");
            if (id && !albumMap.has(id)) {
              albumMap.set(id, {
                id,
                name: decodeHtmlEntities(alb.name || alb.title || ""),
                image: Array.isArray(alb.image)
                  ? alb.image.find((i: any) => i.quality === "500x500")?.url ||
                    alb.image[alb.image.length - 1]?.url ||
                    "/placeholder.png"
                  : typeof alb.image === "string"
                    ? alb.image
                    : "/placeholder.png",
                year: String(alb.year || ""),
                primaryArtists: decodeHtmlEntities(
                  alb.artist || alb.primaryArtists || artists[0].name || "Various Artists",
                ),
                url: alb.url || "",
              });
            }
          }
        } catch {}
      }

      const albums = Array.from(albumMap.values()).slice(0, 50);

      const relatedSearches = generateRelatedSearches(
        parsed.normalizedQuery || q,
        artists,
        songs,
      );

      const result = {
        query: q,
        songs: allSongs, // cache full pool
        artists,
        albums,
        topResult: allSongs[0] ?? null,
        total: allSongs.length,
        parsedIntent: {
          intent: parsed.intent,
          entities: parsed.entities,
          displayContext: parsed.displayContext,
        },
        relatedSearches,
      };

      // Only cache non-empty results so transient upstream blips never poison Redis
      if (allSongs.length > 0 || artists.length > 0 || albums.length > 0) {
        const wordCount = q.trim().split(/\s+/).length;
        const ttl = wordCount <= 2 ? 3600 : wordCount >= 5 ? 180 : 600;
        await redisSet(cacheKey, JSON.stringify(result), ttl).catch(() => {});
      }
      return result;
    });
    const songs = (result.songs || []).slice(0, limit);
    if (!userId) res.setHeader("Cache-Control", "public, max-age=180");
    else res.setHeader("Cache-Control", "private, max-age=60");
    res.json({ ...result, songs, total: songs.length });
  } catch (err) {
    console.error("[Search] Query error:", err);
    if (!res.headersSent) {
      res.status(500).json({
        error: "Search failed",
        songs: [],
        artists: [],
        albums: [],
      });
    }
  } finally {
    markUserQueryEnd();
  }
});

router.get("/smart", async (req: any, res: Response): Promise<void> => {
  try {
    const q = typeof req.query?.q === "string" ? req.query.q.trim() : "";
    if (q.length < 1) {
      res.status(400).json({ error: "Query required" });
      return;
    }
    markUserQueryStart();
    const result = await enhancedSearch(q, "all", 50);
    res.json(result);
  } catch (err) {
    console.error("Search error:", err);
    res
      .status(500)
      .json({ error: "Search failed", songs: [], albums: [], artists: [] });
  } finally {
    markUserQueryEnd();
  }
});

router.get("/related", async (req: any, res: Response): Promise<void> => {
  try {
    markUserQueryStart();
    const songId = req.query.songId as string;
    const limit = Math.min(parseInt(req.query.limit as string) || 50, 100);
    if (!songId) {
      res.status(400).json({ error: "Song ID required" });
      return;
    }
    const suggestions = await getSuggestions(songId, limit);
    res.json({ songId, limit, total: suggestions.length, songs: suggestions });
  } catch (err) {
    console.error("[Search] Related songs error:", err);
    res.status(500).json({ error: "Failed to fetch related songs" });
  } finally {
    markUserQueryEnd();
  }
});

// ── generateRelatedSearches ─────────────────────────────────────────────────
function generateRelatedSearches(
  q: string,
  artists: any[],
  songs: any[],
): string[] {
  const related: string[] = [];
  const base = q.trim().toLowerCase();

  // Artist-based: "<artist> best songs", "<artist> latest"
  const topArtist =
    artists[0]?.name || songs[0]?.primaryArtists?.split(", ")[0];
  if (topArtist) {
    related.push(`${topArtist} best songs`);
    related.push(`${topArtist} latest songs`);
  }

  // Mood/genre augmentations
  if (!/sad|party|chill|romantic|happy/i.test(base)) {
    related.push(`${base} sad songs`);
    related.push(`${base} party songs`);
  }
  if (!/hindi|english|punjabi|tamil/i.test(base)) {
    related.push(`${base} hindi`);
  }

  // De-dup and remove the original query
  return Array.from(new Set(related))
    .filter((r) => r.toLowerCase() !== base)
    .slice(0, 6);
}

router.get("/suggestions", async (req: any, res: Response): Promise<void> => {
  try {
    res.setHeader("Cache-Control", "public, max-age=120");
    const q = ((req.query.q as string) || "").trim();
    if (!q || q.length < 2) {
      const top = await getTopSearches();
      res.json({
        suggestions: top.slice(0, 8).map((t: any) => ({
          type: "query",
          text: t.title || t.name || t,
          query: t.title || t.name || t,
        })),
      });
      return;
    }

    const cacheKey = `suggest:v7:${q.toLowerCase()}`;
    const payload = await cache.getOrSet(
      cacheKey,
      30,
      async () => {
        const parsedSuggest = parseQuery(q);
        const isSemanticSuggest = [
          "language_top",
          "mood_playlist",
          "genre_songs",
          "era_songs",
          "director_songs",
        ].includes(parsedSuggest.intent);
        const primaryTerm = isSemanticSuggest
          ? parsedSuggest.expandedQueries[0] || parsedSuggest.normalizedQuery || q
          : parsedSuggest.normalizedQuery || q;
        const searchTerms = Array.from(
          new Set(
            isSemanticSuggest
              ? parsedSuggest.expandedQueries.slice(0, 3)
              : [primaryTerm, q].filter(Boolean),
          ),
        );
        const knownArtistForSong = getKnownArtist(primaryTerm);
        const artistTarget = parsedSuggest.entities.artist || knownArtistForSong;
        const pinnedIds = Array.from(
          new Set([...getKnownSongIds(primaryTerm), ...getKnownSongIds(q)]),
        ).slice(0, 3);
        const suggestLang = parsedSuggest.entities.language?.toLowerCase();
        const [pinnedRes, catalogRes, topLangRes, songsRes, artistsRes] =
          await Promise.allSettled([
            pinnedIds.length > 0 ? fetchSongsByIds(pinnedIds) : Promise.resolve([]),
            searchCatalogSongs(searchTerms, 8),
            parsedSuggest.intent === "language_top" && suggestLang
              ? getTopCatalogSongsByLanguages([suggestLang], 8)
              : Promise.resolve([]),
            searchSongs(primaryTerm, 8),
            !isSemanticSuggest || artistTarget
              ? searchArtists(artistTarget || primaryTerm, 5)
              : Promise.resolve([]),
          ]);

        const suggestions: any[] = [];

        if (artistsRes.status === "fulfilled") {
          for (const a of (artistsRes.value as any[]).filter(
            (art) => !isSpamOrLabelArtist(art?.name || art?.title || ""),
          ).slice(0, 3)) {
            suggestions.push({
              type: "artist",
              text: a.name || a.title || "",
              subtext: "Artist",
              id: a.id || "",
              image: Array.isArray(a.image)
                ? a.image.find((i: any) => i.quality === "500x500")?.url ||
                  a.image[0]?.url
                : a.image || "",
              query: a.name || a.title || "",
            });
          }
        }

        const candidateSongs: any[] = [];
        const seenSongIds = new Set<string>();
        const pushSongs = (list: any[]) => {
          for (const s of list) {
            if (s?.id && !seenSongIds.has(s.id)) {
              seenSongIds.add(s.id);
              candidateSongs.push(s);
            }
          }
        };
        if (pinnedRes.status === "fulfilled") pushSongs(pinnedRes.value);
        if (topLangRes.status === "fulfilled") pushSongs(topLangRes.value);
        if (catalogRes.status === "fulfilled") pushSongs(catalogRes.value);
        if (songsRes.status === "fulfilled") pushSongs(songsRes.value as any[]);

        const normalized = normalizeSongsToCanonical(candidateSongs);
        const suggestUpstreamMap = new Map<string, number>();
        if (songsRes.status === "fulfilled" && Array.isArray(songsRes.value)) {
          (songsRes.value as any[]).forEach((s, idx) => {
            if (s?.id && !suggestUpstreamMap.has(s.id)) {
              suggestUpstreamMap.set(s.id, idx);
            }
          });
        }
        const cleanRanked = rankSongs(
          dedupSongs(normalized as RankedSong[], suggestLang),
          primaryTerm,
          suggestLang,
          artistTarget || undefined,
          undefined,
          {
            intent: parsedSuggest.intent,
            language: parsedSuggest.entities.language,
            explicitLanguage: suggestLang || null,
            relatedMovies: parsedSuggest.entities.relatedMovies,
            relatedArtists: parsedSuggest.entities.relatedArtists,
            upstreamRankMap: suggestUpstreamMap,
            pinnedIdSet: new Set(pinnedIds),
          },
        ) as Song[];

        for (const s of cleanRanked.slice(0, 4)) {
          suggestions.push({
            type: "song",
            text: s.name || "",
            subtext: s.primaryArtists || "",
            id: s.id || "",
            image: s.image || "",
            query: s.name || "",
          });
        }

        return { suggestions: suggestions.slice(0, 7) };
      },
      (v) => Array.isArray(v?.suggestions) && v.suggestions.length > 0,
    );
    res.json(payload);
  } catch {
    res.status(500).json({ error: "Failed to get suggestions" });
  }
});

router.get("/stream-url", async (req: any, res: Response) => {
  const id = String(req.query.id || "").trim();
  if (!id) return res.status(400).json({ error: "ID required" });
  try {
    res.setHeader("Cache-Control", "public, max-age=300");
    const song = await fetchSongById(id);
    if (!song) return res.status(404).json({ error: "Song not found" });
    const downloadUrl =
      Array.isArray(song.downloadUrl) && song.downloadUrl.length > 0
        ? song.downloadUrl
        : song.streamUrl
          ? [{ quality: "320kbps", url: song.streamUrl }]
          : [];
    if (!song.streamUrl && downloadUrl.length === 0) {
      return res.status(404).json({ error: "Stream URL unavailable" });
    }
    res.json({
      streamUrl: song.streamUrl || downloadUrl[downloadUrl.length - 1]?.url || null,
      downloadUrl,
      song: { ...song, downloadUrl },
    });
  } catch {
    res.status(500).json({ error: "Failed to resolve stream URL" });
  }
});

router.get("/song", async (req: any, res: Response) => {
  const { id } = req.query;
  if (!id) return res.status(400).json({ error: "ID required" });
  try {
    res.setHeader("Cache-Control", "public, max-age=300");
    res.json(await fetchSongById(id as string));
  } catch {
    res.status(500).json({ error: "Failed to fetch song" });
  }
});

// Param-style artist routes (must come BEFORE query-param routes to avoid :id matching "songs")
router.get("/artist/songs", async (req: any, res: Response) => {
  const { id, page } = req.query;
  if (!id) return res.status(400).json({ error: "ID required" });
  try {
    res.setHeader("Cache-Control", "public, max-age=300");
    const startPage = parseInt(page as string) || 0;
    // Fetch 6 pages in parallel → ~60 songs (10 per page from wrapper API)
    res.json(await fetchArtistSongs(id as string, startPage, 6));
  } catch {
    res.status(500).json({ error: "Failed to fetch artist songs" });
  }
});

router.get("/artist/:id", async (req: any, res: Response) => {
  try {
    res.setHeader("Cache-Control", "public, max-age=300");
    const startPage = Number(req.query.page ?? 0);
    // Fetch 6 pages in parallel → ~60 songs
    const songs = await fetchArtistSongs(req.params.id, startPage, 6);
    res.json({ songs, artistId: req.params.id });
  } catch (err: any) {
    console.error("[Search] artist songs error:", err.message);
    res.status(500).json({ error: err.message, songs: [] });
  }
});

router.get("/artist", async (req: any, res: Response) => {
  const { id } = req.query;
  if (!id) return res.status(400).json({ error: "ID required" });
  try {
    res.setHeader("Cache-Control", "public, max-age=300");
    res.json(await getArtistDetails(id as string));
  } catch {
    res.status(500).json({ error: "Failed to fetch artist" });
  }
});

// Album routes
router.get("/album/songs", async (req: any, res: Response) => {
  const { id } = req.query;
  if (!id) return res.status(400).json({ error: "ID required" });
  try {
    res.setHeader("Cache-Control", "public, max-age=300");
    res.json(await fetchAlbumSongs(id as string));
  } catch {
    res.status(500).json({ error: "Failed to fetch album songs" });
  }
});

router.get("/album/:id", async (req: any, res: Response) => {
  try {
    res.setHeader("Cache-Control", "public, max-age=300");
    const songs = await fetchAlbumSongs(req.params.id);
    res.json({ songs, albumId: req.params.id });
  } catch (err: any) {
    console.error("[Search] album songs error:", err.message);
    res.status(500).json({ error: err.message, songs: [] });
  }
});

router.get("/album", async (req: any, res: Response) => {
  const { id } = req.query;
  if (!id) return res.status(400).json({ error: "ID required" });
  try {
    res.setHeader("Cache-Control", "public, max-age=300");
    res.json(await getAlbumDetails(id as string));
  } catch {
    res.status(500).json({ error: "Failed to fetch album" });
  }
});

// ── GET /autoplay/:songId ────────────────────────────────────────────────────
// Returns up to 10 suggested songs for a given song ID, using the taste-profile recommendation engine.
router.get("/autoplay/:songId", softAuth, async (req: any, res: Response): Promise<void> => {
  const { songId } = req.params;
  if (!songId) {
    res.status(400).json({ error: "Song ID required" });
    return;
  }

  try {
    const recommendedSongs = await getNextRecommendations(songId, req.userId);
    // Limit to 10 to match previous response size and fit preview UI
    const songs = recommendedSongs.slice(0, 10);
    res.json({ songs });
  } catch (err) {
    console.error("[Search] Autoplay error:", err);
    res.status(500).json({ error: "Failed to fetch autoplay suggestions", songs: [] });
  }
});

// ── POST /click — Log SearchClickEvent ───────────────────────────────────────
router.post("/click", softAuth, async (req: SoftAuthRequest, res: Response): Promise<void> => {
  try {
    const { searchQuery, songId, position = 0 } = req.body;
    if (!searchQuery || !songId) {
      res.status(400).json({ error: "searchQuery and songId required" });
      return;
    }
    await recordSearchClick(searchQuery, songId, position, req.userId);
    res.json({ success: true, message: "Search click telemetry recorded" });
  } catch (err) {
    console.error("[Search] Click telemetry error:", err);
    res.status(500).json({ error: "Failed to record click telemetry" });
  }
});

// ── POST /telemetry — Log PlaybackEvent ──────────────────────────────────────
router.post("/telemetry", softAuth, async (req: SoftAuthRequest, res: Response): Promise<void> => {
  try {
    const { songId, searchQuery, eventType = "finished", completionPercent = 100, durationSeconds = 0 } = req.body;
    if (!songId) {
      res.status(400).json({ error: "songId required" });
      return;
    }
    await recordPlaybackTelemetry({
      songId,
      searchQuery,
      eventType,
      completionPercent,
      durationSeconds,
      userId: req.userId,
    });
    res.json({ success: true, message: "Playback telemetry recorded" });
  } catch (err) {
    console.error("[Search] Playback telemetry error:", err);
    res.status(500).json({ error: "Failed to record playback telemetry" });
  }
});

export default router;
