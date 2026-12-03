import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { useAuth } from "../auth/AuthContext";
import { useMixes } from "./useMixes";
import { getDashboard, getGuestDashboard, startRadio } from "../api/backend";
import { normalizeSongs } from "../utils/normalizeSong";
import { getRecentlyPlayedFromStorage } from "../utils/recentHistory";
import { filterByPreferredLanguages } from "../utils/languageFilter";

const CACHE_FRESH_TTL = 45_000; // 45s skip network refetch completely
const CACHE_STALE_MAX_AGE = 24 * 60 * 60 * 1000; // 24h persistent SWR fallback
const REFETCH_COOLDOWN = 15_000; // 15 seconds

function readCachedDashboard(key: string): any | null {
  try {
    const raw = localStorage.getItem(key) || sessionStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const age = Date.now() - (parsed.generatedAt || 0);
    if (age >= 0 && age < CACHE_STALE_MAX_AGE) {
      return parsed;
    }
  } catch {}
  return null;
}

function writeCachedDashboard(key: string, data: any): void {
  const serialized = JSON.stringify(data);
  try {
    localStorage.setItem(key, serialized);
  } catch {
    // Evict older dashboard snapshots if quota is tight
    try {
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (k && k.startsWith("ss_dashboard_") && k !== key) {
          localStorage.removeItem(k);
        }
      }
      localStorage.setItem(key, serialized);
    } catch {}
  }
}

export function useDashboard(onPlay: (song: any, queue?: any[]) => void) {
  const { user, isLoading: authLoading } = useAuth();
  const { data: mixSet, isLoading: mixesLoading } = useMixes();

  const userId = user?._id;
  const langsKey = (user?.preferences?.languages || []).slice().sort().join(",");
  const cacheKey = `ss_dashboard_v2_${userId || "guest"}_${langsKey || "default"}`;

  const [dashboard, setDashboard] = useState<any>(() => readCachedDashboard(cacheKey));
  const [loading, setLoading] = useState<boolean>(() => !readCachedDashboard(cacheKey));
  const [error, setError] = useState(false);

  const [localRecents, setLocalRecents] = useState<any[]>(() =>
    getRecentlyPlayedFromStorage()
  );

  const fetched = useRef(false);
  const fetchingRef = useRef(false);
  const lastFetchedAt = useRef(0);
  const dashboardRef = useRef<any>(dashboard);
  dashboardRef.current = dashboard;

  const fetchDashboard = useCallback(async (forceRevalidate = false) => {
    if (fetchingRef.current) return;
    fetchingRef.current = true;
    try {
      // Serve persisted SWR cache immediately so Home renders in 0ms
      const cached = readCachedDashboard(cacheKey);
      if (cached) {
        setDashboard(cached);
        setLoading(false);
        setError(false);
        if (!forceRevalidate && Date.now() - (cached.generatedAt || 0) < CACHE_FRESH_TTL) {
          return;
        }
      }

      try {
        const data = userId ? await getDashboard() : await getGuestDashboard();
        setDashboard(data);
        setError(false);
        lastFetchedAt.current = Date.now();
        writeCachedDashboard(cacheKey, data);
      } catch (err) {
        console.error("Dashboard load error:", err);
        if (userId) {
          try {
            const guestData = await getGuestDashboard();
            setDashboard((prev: any) => prev || guestData);
            setError(false);
            return;
          } catch {}
        }
        if (!dashboardRef.current) {
          setError(true);
        }
      } finally {
        setLoading(false);
      }
    } finally {
      fetchingRef.current = false;
    }
  }, [userId, cacheKey]);

  useEffect(() => {
    const handleRecentsUpdated = () => {
      setLocalRecents(getRecentlyPlayedFromStorage());
      if (userId) {
        fetched.current = false;
        fetchDashboard(true);
      }
    };
    window.addEventListener("soulsync:recently_played_updated", handleRecentsUpdated);
    window.addEventListener("soulsync:taste_updated", handleRecentsUpdated);
    return () => {
      window.removeEventListener("soulsync:recently_played_updated", handleRecentsUpdated);
      window.removeEventListener("soulsync:taste_updated", handleRecentsUpdated);
    };
  }, [userId, fetchDashboard]);

  useEffect(() => {
    fetched.current = false;
    const cached = readCachedDashboard(cacheKey);
    if (cached) {
      setDashboard(cached);
      setLoading(false);
      setError(false);
    }
  }, [cacheKey]);

  useEffect(() => {
    // Wait for auth only when no cached user is available yet and a web token exists
    const hasWebToken = typeof window !== "undefined" && !!localStorage.getItem("auth_token_web");
    if (authLoading && hasWebToken && !userId) return;

    if (fetched.current) return;
    fetched.current = true;
    fetchDashboard();
  }, [fetchDashboard, authLoading, userId]);

  // Tab focus re-fetch
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      if (Date.now() - lastFetchedAt.current < REFETCH_COOLDOWN) return;
      fetched.current = false;
      fetchDashboard(true);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [fetchDashboard]);

  // Online status re-fetch
  useEffect(() => {
    const onOnline = () => {
      fetched.current = false;
      fetchDashboard(true);
    };
    window.addEventListener("soulsync:online", onOnline);
    return () => window.removeEventListener("soulsync:online", onOnline);
  }, [fetchDashboard]);

  // Endless Autoplay on Click
  const handleHomeSongClick = useCallback(async (song: any, overrideQueue?: any[]) => {
    try {
      const res = await startRadio(song.id);
      if (res.songs && res.songs.length > 0) {
        const normalized = normalizeSongs(res.songs);
        onPlay(normalized[0], normalized);
      } else {
        onPlay(song, overrideQueue || [song]);
      }
    } catch (err) {
      console.error("Failed to start radio:", err);
      onPlay(song, overrideQueue || [song]);
    }
  }, [onPlay]);

  // Localized Greetings
  const firstName = user?.name?.split(" ")[0] || "there";
  const { localGreeting, localSubtitle } = useMemo(() => {
    const hr = new Date().getHours();
    if (hr >= 5 && hr < 12) {
      return {
        localGreeting: `Good morning, ${firstName}`,
        localSubtitle: "Start your day with great music",
      };
    }
    if (hr >= 12 && hr < 17) {
      return {
        localGreeting: `Good afternoon, ${firstName}`,
        localSubtitle: "Perfect tunes for the afternoon",
      };
    }
    if (hr >= 17 && hr < 21) {
      return {
        localGreeting: `Good evening, ${firstName}`,
        localSubtitle: "Wind down with your favourites",
      };
    }
    return {
      localGreeting: `Good night, ${firstName}`,
      localSubtitle: "Late night vibes, just for you",
    };
  }, [firstName]);

  // Data processing / transformations — 100% DB/Cloud driven for authenticated users
  const rawRecentlyPlayed = user
    ? (dashboard?.recentlyPlayed || [])
    : localRecents;
  const normalizedRecentlyPlayed = useMemo(
    () => normalizeSongs(rawRecentlyPlayed),
    [rawRecentlyPlayed],
  );
  const normalizedNewReleases = useMemo(
    () => normalizeSongs(dashboard?.newReleases?.songs || []),
    [dashboard?.newReleases?.songs],
  );
  const normalizedLikedSongs = useMemo(
    () => normalizeSongs(dashboard?.likedSongs || []),
    [dashboard?.likedSongs],
  );
  const normalizedMadeForYou = useMemo(
    () => normalizeSongs(dashboard?.madeForYou?.songs || []),
    [dashboard?.madeForYou?.songs],
  );
  const guestNewReleases = useMemo(
    () =>
      (dashboard?.guestNewReleases || []).map((section: any) => ({
        title: section.title,
        songs: normalizeSongs(section.songs || []),
      })),
    [dashboard?.guestNewReleases],
  );

  const normalizedPlaylistSongs = useMemo(() => {
    const playlistSongsRaw = (dashboard?.playlists || []).flatMap((p: any) =>
      (p.songs || []).map((s: any) => ({
        id: s.songId,
        name: s.title,
        primaryArtists: s.artist,
        image: s.albumArt,
        duration: s.duration,
        downloadUrl: s.downloadUrl,
      })),
    );
    return normalizeSongs(playlistSongsRaw);
  }, [dashboard?.playlists]);

  const userLangs = user?.preferences?.languages || [];

  const {
    row1,
    row2,
    row3,
    suggestionsSongs,
    mobileGridSongs,
    mobileSavedPages,
    madeForYouSongs,
  } = useMemo(() => {
    // Exclude new releases from Made For You (recently played are kept — they're the user's favorites)
    const baseExcludeIds = new Set<string>();
    normalizedNewReleases.forEach((s) => baseExcludeIds.add(s.id));

    // Name-based deduplication helper
    const cleanNameForDedup = (name: string) =>
      (name || "").toLowerCase()
        .replace(/\(.*?\)/g, "")
        .replace(/\[.*?\]/g, "")
        .replace(/\s*-\s*(from|feat|ft).*$/i, "")
        .replace(/[^a-z0-9]/g, "")
        .trim();

    // Gather Saved Songs (Recently Played + Liked + Custom Playlists) — deduplicated by name
    const savedSongs: any[] = [];
    const savedSeenIds = new Set<string>();
    const savedSeenNames = new Set<string>();

    const addSaved = (s: any) => {
      if (baseExcludeIds.has(s.id) || savedSeenIds.has(s.id)) return;
      const cleanName = cleanNameForDedup(s.name);
      if (cleanName && savedSeenNames.has(cleanName)) return;
      savedSeenIds.add(s.id);
      if (cleanName) savedSeenNames.add(cleanName);
      savedSongs.push(s);
    };

    for (const s of normalizedRecentlyPlayed) addSaved(s);
    for (const s of normalizedLikedSongs) addSaved(s);
    for (const s of normalizedPlaylistSongs) addSaved(s);

    // Gather Recommended Songs — deduplicated by name AND against saved
    const recommendedSongs: any[] = [];
    const recSeenIds = new Set<string>();

    for (const s of normalizedMadeForYou) {
      if (baseExcludeIds.has(s.id) || savedSeenIds.has(s.id) || recSeenIds.has(s.id)) continue;
      const cleanName = cleanNameForDedup(s.name);
      if (cleanName && savedSeenNames.has(cleanName)) continue;
      recSeenIds.add(s.id);
      if (cleanName) savedSeenNames.add(cleanName);
      recommendedSongs.push(s);
    }

    const r1 = recommendedSongs.slice(0, 10);
    const r2 = recommendedSongs.slice(10, 20);
    const r3 = recommendedSongs.slice(20, 30);

    const extraSaved = [...savedSongs];
    while (r1.length < 10 && extraSaved.length > 0) r1.push(extraSaved.shift()!);
    while (r2.length < 10 && extraSaved.length > 0) r2.push(extraSaved.shift()!);
    while (r3.length < 10 && extraSaved.length > 0) r3.push(extraSaved.shift()!);

    const suggestions = [...r1, ...r2, ...r3];

    // Compile list of songs for mobile 3x3 grids
    const allHomeSongs: any[] = [];
    const homeSeenIds = new Set<string>();
    const homeSeenNames = new Set<string>();

    const addHomeSong = (s: any) => {
      if (homeSeenIds.has(s.id)) return;
      const cleanName = cleanNameForDedup(s.name);
      if (cleanName && homeSeenNames.has(cleanName)) return;
      homeSeenIds.add(s.id);
      if (cleanName) homeSeenNames.add(cleanName);
      allHomeSongs.push(s);
    };

    for (const s of normalizedRecentlyPlayed) addHomeSong(s);
    for (const s of normalizedLikedSongs) addHomeSong(s);
    for (const s of normalizedPlaylistSongs) addHomeSong(s);
    for (const s of normalizedMadeForYou) addHomeSong(s);
    for (const s of suggestions) addHomeSong(s);

    const gridSongs = allHomeSongs.slice(0, 18);
    const savedPages: any[][] = [];
    for (let i = 0; i < gridSongs.length; i += 9) {
      savedPages.push(gridSongs.slice(i, i + 9));
    }

    // Made For You
    const mfyList: any[] = [];
    const mfyIds = new Set<string>();
    const mfyNames = new Set<string>();

    const cleanName = (name: string) =>
      (name || "").toLowerCase().replace(/\(.*?\)/g, "").replace(/[^a-z0-9]/g, "").trim();

    const addSong = (s: any) => {
      if (!s || !s.id || mfyIds.has(s.id)) return;
      const cn = cleanName(s.name);
      if (cn && mfyNames.has(cn)) return;

      if (userLangs.length > 0) {
        const filtered = filterByPreferredLanguages([s], userLangs);
        if (filtered.length === 0) return;
      }

      mfyIds.add(s.id);
      if (cn) mfyNames.add(cn);
      mfyList.push(s);
    };

    for (const s of normalizedMadeForYou) {
      addSong(s);
      if (mfyList.length >= 24) break;
    }
    if (mfyList.length < 24) {
      for (const s of normalizedLikedSongs) {
        addSong(s);
        if (mfyList.length >= 24) break;
      }
    }
    if (mfyList.length < 24) {
      for (const s of normalizedRecentlyPlayed) {
        addSong(s);
        if (mfyList.length >= 24) break;
      }
    }
    if (mfyList.length < 24) {
      for (const s of normalizedPlaylistSongs) {
        addSong(s);
        if (mfyList.length >= 24) break;
      }
    }
    if (mfyList.length < 24) {
      for (const s of suggestions) {
        addSong(s);
        if (mfyList.length >= 24) break;
      }
    }

    return {
      row1: r1,
      row2: r2,
      row3: r3,
      suggestionsSongs: suggestions,
      mobileGridSongs: gridSongs,
      mobileSavedPages: savedPages,
      madeForYouSongs: mfyList.slice(0, 24),
    };
  }, [
    normalizedRecentlyPlayed,
    normalizedNewReleases,
    normalizedLikedSongs,
    normalizedPlaylistSongs,
    normalizedMadeForYou,
    userLangs,
  ]);

  const refetch = useCallback(() => fetchDashboard(true), [fetchDashboard]);

  return {
    loading,
    authLoading,
    mixesLoading,
    error,
    dashboard,
    row1,
    row2,
    row3,
    suggestionsSongs,
    mobileGridSongs,
    mobileSavedPages,
    normalizedRecentlyPlayed,
    normalizedLikedSongs,
    normalizedPlaylistSongs,
    normalizedMadeForYou,
    madeForYouSongs,
    guestNewReleases,
    normalizedNewReleases,
    podcasts: dashboard?.podcasts || [],
    localGreeting,
    localSubtitle,
    handleHomeSongClick,
    mixSet,
    user,
    refetch,
  };
}
