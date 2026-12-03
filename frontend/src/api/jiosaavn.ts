import { Song, Album, Artist } from "../types/song";
import { api } from "./backend";

const SEARCH_TIMEOUT = 10000;

export async function searchSongs(
  query: string,
  _limit = 20,
  _page = 1,
  signal?: AbortSignal,
): Promise<{ results: Song[]; total: number }> {
  // Use the smart endpoint for best results
  const { data } = await api.get("/api/search/smart", {
    params: { q: query },
    signal,
    timeout: SEARCH_TIMEOUT,
  });
  return { results: data?.songs || [], total: data?.total || 0 };
}

export async function searchAlbums(
  query: string,
  _limit = 10,
): Promise<Album[]> {
  const { data } = await api.get("/api/search/smart", {
    params: { q: query },
    timeout: SEARCH_TIMEOUT,
  });
  return data?.albums || [];
}

export async function searchArtists(
  query: string,
  _limit = 10,
  signal?: AbortSignal,
): Promise<Artist[]> {
  const { data } = await api.get("/api/search/smart", {
    params: { q: query },
    signal,
    timeout: SEARCH_TIMEOUT,
  });
  return data?.artists || [];
}

export const getSongById = async (id: string): Promise<Song | null> => {
  try {
    const { data } = await api.get("/api/search/song", {
      params: { id },
      timeout: SEARCH_TIMEOUT,
    });
    return data || null;
  } catch (error) {
    console.error("Error fetching song by ID:", error);
    return null;
  }
};

export async function getAlbum(
  albumId: string,
  signal?: AbortSignal,
): Promise<Album | null> {
  const { data } = await api.get("/api/search/album", {
    params: { id: albumId },
    signal,
    timeout: SEARCH_TIMEOUT,
  });
  return data || null;
}

export async function getArtist(
  artistId: string,
  signal?: AbortSignal,
): Promise<Artist | null> {
  const { data } = await api.get("/api/search/artist", {
    params: { id: artistId },
    signal,
    timeout: SEARCH_TIMEOUT,
  });
  return data || null;
}

export async function getArtistSongs(
  artistId: string,
  page = 1,
  signal?: AbortSignal,
): Promise<Song[]> {
  const { data } = await api.get("/api/search/artist/songs", {
    params: { id: artistId, page },
    signal,
    timeout: SEARCH_TIMEOUT,
  });
  return data || [];
}

export async function getSuggestions(
  songId: string,
  limit = 10,
): Promise<Song[]> {
  try {
    const { data } = await api.get("/api/search/related", {
      params: { songId, limit },
      timeout: SEARCH_TIMEOUT,
    });
    return data?.songs || [];
  } catch {
    return [];
  }
}

export async function getTopSearch(): Promise<unknown[]> {
  const { data } = await api.get("/api/search/suggestions", {
    timeout: SEARCH_TIMEOUT,
  });
  return data?.suggestions || [];
}

export async function searchAll(query: string): Promise<{
  songs?: { results: Song[] };
  albums?: { results: Album[] };
  artists?: { results: Artist[] };
}> {
  const { data } = await api.get("/api/search/smart", {
    params: { q: query },
    timeout: SEARCH_TIMEOUT,
  });
  return {
    songs: { results: data?.songs || [] },
    albums: { results: data?.albums || [] },
    artists: { results: data?.artists || [] },
  };
}
