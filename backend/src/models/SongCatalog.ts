import mongoose, { Schema, Document } from "mongoose";
import type { Song } from "../services/jiosaavn.js";

export interface ISongCatalog extends Document {
  songId: string;
  name: string;
  primaryArtists: string;
  image: string;
  album: string;
  albumId: string;
  duration: number;
  language: string;
  year: string;
  releaseDate?: string;
  encryptedMediaUrl?: string;
  has320kbps?: boolean;
  streamUrl: string | null;
  downloadUrl: { quality: string; url: string }[];
  playCount: number;
  url: string;
  lastResolvedAt: Date;
}

const SongCatalogSchema = new Schema<ISongCatalog>(
  {
    songId: { type: String, required: true, unique: true },
    name: { type: String, required: true },
    primaryArtists: { type: String, default: "" },
    image: { type: String, default: "/placeholder.png" },
    album: { type: String, default: "" },
    albumId: { type: String, default: "" },
    duration: { type: Number, default: 0 },
    language: { type: String, default: "" },
    year: { type: String, default: "" },
    releaseDate: { type: String },
    encryptedMediaUrl: { type: String },
    has320kbps: { type: Boolean, default: true },
    streamUrl: { type: String, default: null },
    downloadUrl: {
      type: [{ quality: String, url: String }],
      default: [],
    },
    playCount: { type: Number, default: 0 },
    url: { type: String, default: "" },
    lastResolvedAt: { type: Date, default: Date.now, index: true },
  },
  { timestamps: true },
);

SongCatalogSchema.index(
  { name: "text", primaryArtists: "text", album: "text" },
  { default_language: "none", background: true },
);

export const SongCatalog = mongoose.model<ISongCatalog>(
  "SongCatalog",
  SongCatalogSchema,
);

export interface CatalogUpsertItem {
  song: Song;
  encryptedMediaUrl?: string;
  has320kbps?: boolean;
}

/**
 * Fire-and-forget batch upsert into SongCatalog so previously resolved songs
 * remain playable & hydratable even if upstream JioSaavn has a transient outage.
 */
export async function upsertCatalogSongs(
  items: CatalogUpsertItem[],
): Promise<void> {
  if (!items.length || mongoose.connection.readyState !== 1) return;

  const now = new Date();
  const ops = items
    .filter((it) => it.song?.id && (it.song.streamUrl || (it.song.downloadUrl && it.song.downloadUrl.length > 0)))
    .map((it) => {
      const s = it.song;
      const updateDoc: Record<string, unknown> = {
        name: s.name,
        primaryArtists: s.primaryArtists,
        image: s.image,
        album: s.album,
        albumId: s.albumId,
        duration: s.duration,
        language: s.language,
        year: s.year,
        streamUrl: s.streamUrl,
        downloadUrl: s.downloadUrl || [],
        playCount: s.playCount || 0,
        url: s.url || "",
        lastResolvedAt: now,
      };
      if (s.releaseDate) updateDoc.releaseDate = s.releaseDate;
      if (it.encryptedMediaUrl) updateDoc.encryptedMediaUrl = it.encryptedMediaUrl;
      if (typeof it.has320kbps === "boolean") updateDoc.has320kbps = it.has320kbps;

      return {
        updateOne: {
          filter: { songId: s.id },
          update: { $set: updateDoc },
          upsert: true,
        },
      };
    });

  if (ops.length === 0) return;

  try {
    await SongCatalog.bulkWrite(ops, { ordered: false });
  } catch {
    // Non-fatal background cache write
  }
}

export async function findCatalogSongById(id: string): Promise<ISongCatalog | null> {
  if (!id || mongoose.connection.readyState !== 1) return null;
  try {
    return await SongCatalog.findOne({ songId: id }).lean<ISongCatalog | null>();
  } catch {
    return null;
  }
}

export async function findCatalogSongsByIds(ids: string[]): Promise<ISongCatalog[]> {
  if (!ids.length || mongoose.connection.readyState !== 1) return [];
  try {
    return await SongCatalog.find({ songId: { $in: ids } }).lean<ISongCatalog[]>();
  } catch {
    return [];
  }
}
