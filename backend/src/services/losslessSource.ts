import { searchSongsHybrid } from "./jiosaavn.js";

export interface LosslessStreamResult {
  streamUrl: string;
  quality: string;
  sourceName: string;
}

export async function resolveLosslessSource(
  title: string,
  artist: string,
): Promise<LosslessStreamResult | null> {
  if (!title || !artist) return null;

  const query = `${title} ${artist}`.trim();

  try {
    const songs = await searchSongsHybrid(query, 5, artist);
    if (!songs.length) return null;

    const titlePrefix = title.toLowerCase().slice(0, 5);
    const artistPrefix = artist.toLowerCase().slice(0, 5);
    const match =
      songs.find((s) => {
        const sName = (s.name || "").toLowerCase();
        const sArtist = (s.primaryArtists || "").toLowerCase();
        return sName.includes(titlePrefix) || sArtist.includes(artistPrefix);
      }) || songs[0];

    if (!match) return null;

    const urls = Array.isArray(match.downloadUrl) ? match.downloadUrl : [];
    const highQual =
      urls.find((u) => u.quality === "320kbps") || urls[urls.length - 1];
    const streamUrl = (highQual?.url || match.streamUrl || "")
      .replace(/&amp;/g, "&")
      .trim();

    if (streamUrl.startsWith("http")) {
      return {
        streamUrl,
        quality: "320kbps High Quality",
        sourceName: "SoulSync Direct CDN",
      };
    }
  } catch {
    // Non-fatal; caller falls back to standard playback URL
  }

  return null;
}
