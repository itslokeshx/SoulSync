import { Router, Response } from "express";
import mongoose from "mongoose";
import { User } from "../models/User.js";
import { ListeningHistory } from "../models/ListeningHistory.js";
import { hydrateSongsWithCatalog } from "../services/jiosaavn.js";
import { authMiddleware, AuthRequest } from "../middleware/auth.js";
import { softAuth, SoftAuthRequest } from "../middleware/softAuth.js";
import { redisDel } from "../services/redis.js";
import { maybeRecomputeTaste, recordCooccurrence } from "../services/recommendationEngine.js";
import { recordRecommendationEvent } from "../services/eventPipeline.js";
import {
  getWrapped2026,
  reconcileTracksPlayedCount,
  recoverStatsFromEventsAndTaste,
  WRAPPED_2026_CACHE_PREFIX,
} from "../services/wrappedService.js";

const router = Router();

// GET /api/user/me — Current user profile
router.get(
  "/me",
  authMiddleware,
  async (req: AuthRequest, res: Response): Promise<void> => {
    try {
      res.setHeader("Cache-Control", "private, no-store");
      const user = await User.findById(req.userId).lean();
      if (!user) {
        res.status(404).json({ error: "User not found" });
        return;
      }
      res.json({ user });
    } catch (err) {
      console.error("[User] Get me error:", err);
      res.status(500).json({ error: "Server error" });
    }
  },
);

// PATCH /api/user/preferences — Update preferences + mark onboarding complete
router.patch(
  "/preferences",
  authMiddleware,
  async (req: AuthRequest, res: Response): Promise<void> => {
    try {
      const { name, languages, eras, moods } = req.body;

      const update: Record<string, unknown> = { onboardingComplete: true };
      if (name) update.name = name;
      if (languages) update["preferences.languages"] = languages;
      if (eras) update["preferences.eras"] = eras;
      if (moods) update["preferences.moods"] = moods;

      const user = await User.findByIdAndUpdate(
        req.userId,
        { $set: update },
        { new: true },
      );
      if (!user) {
        res.status(404).json({ error: "User not found" });
        return;
      }

      // Clear cached dashboard, taste, and recommendations so it rebuilds with new language prefs immediately
      await Promise.allSettled([
        redisDel(`dashboard:${req.userId}`),
        redisDel(`taste:${req.userId}`),
        redisDel(`rec:home:${req.userId}`),
      ]);

      res.json({ user });
    } catch (err) {
      console.error("[User] Update preferences error:", err);
      res.status(500).json({ error: "Failed to update preferences" });
    }
  },
);

// POST /api/user/history — Log a play event
router.post(
  "/history",
  softAuth,
  async (req: SoftAuthRequest, res: Response): Promise<void> => {
    try {
      if (!req.userId) {
        res.json({ success: true, guest: true });
        return;
      }

      const { songId, title, artist, artistId, albumArt, duration, source, language } =
        req.body;

      const cleanSongId = typeof songId === "string" ? songId : String(songId || "");
      const cleanTitle = typeof title === "string" ? title : String(title || "");
      const cleanArtist = typeof artist === "string" ? artist : typeof artist === "object" ? ((artist as any)?.name || String(artist)) : String(artist || "");
      const cleanArtistId = typeof artistId === "string" ? artistId : String(artistId || "");

      let cleanAlbumArt = "";
      if (typeof albumArt === "string") {
        cleanAlbumArt = albumArt;
      } else if (Array.isArray(albumArt)) {
        const lastImg = albumArt[albumArt.length - 1];
        cleanAlbumArt = typeof lastImg === "string" ? lastImg : lastImg?.url || "";
      } else if (albumArt && typeof albumArt === "object") {
        cleanAlbumArt = (albumArt as any).url || String(albumArt);
      }

      const cleanDuration = typeof duration === "number" ? duration : parseInt(String(duration), 10) || 0;

      const validSources = [
        "search",
        "recommendation",
        "playlist",
        "duo",
        "library",
        "player",
        "app",
      ];
      const cleanSource =
        typeof source === "string" && validSources.includes(source)
          ? source
          : "app";

      await ListeningHistory.create({
        userId: req.userId,
        songId: cleanSongId,
        title: cleanTitle,
        artist: cleanArtist,
        artistId: cleanArtistId,
        albumArt: cleanAlbumArt,
        duration: cleanDuration,
        language: typeof language === "string" ? language : "",
        source: cleanSource,
      });

      // Log central event for behavior learning & taste profile weighting
      recordRecommendationEvent({
        userId: req.userId,
        eventType: "song_finished",
        songId: cleanSongId,
        artistId: cleanArtistId,
        artistName: cleanArtist,
        completionPercent: 100,
        listeningDurationSeconds: cleanDuration,
        contextLanguage: typeof language === "string" ? language : "",
      }).catch(() => {});

      // Update persistent cumulative stats (listening time + songs played)
      await User.findByIdAndUpdate(req.userId, {
        $inc: {
          totalSongsPlayed: 1,
          ...(cleanDuration > 0 ? { totalListeningTime: cleanDuration } : {}),
        },
      });

      // Invalidate dashboard & wrapped caches so stats stay fresh
      await Promise.allSettled([
        redisDel(`dashboard:${req.userId}`),
        redisDel(`${WRAPPED_2026_CACHE_PREFIX}${req.userId}`),
      ]);

      // Fire-and-forget: update recommendation signals
      // These run async — don't block the response
      maybeRecomputeTaste(req.userId!).catch(() => {});
      recordCooccurrence(req.userId!, {
        songId: cleanSongId,
        title: cleanTitle,
        artist: cleanArtist,
        artistId: cleanArtistId,
        albumArt: cleanAlbumArt,
        language: typeof language === "string" ? language : "",
      }).catch(() => {});

      res.json({ success: true });
    } catch (err) {
      console.error("[User] History log error:", err);
      res.status(500).json({ error: "Failed to log history" });
    }
  },
);

// GET /api/user/history — Paginated history
router.get(
  "/history",
  softAuth,
  async (req: SoftAuthRequest, res: Response): Promise<void> => {
    try {
      res.setHeader("Cache-Control", "private, no-store");
      if (!req.userId) {
        res.json({ history: [], total: 0, page: 1, limit: 20 });
        return;
      }
      const limit = Math.min(parseInt(req.query.limit as string) || 20, 50);
      const page = parseInt(req.query.page as string) || 1;
      const skip = (page - 1) * limit;

      const [history, total] = await Promise.all([
        ListeningHistory.find({ userId: req.userId })
          .sort({ playedAt: -1 })
          .skip(skip)
          .limit(limit)
          .lean(),
        ListeningHistory.countDocuments({
          userId: req.userId,
        }),
      ]);

      res.json({ history, total, page, limit });
    } catch (err) {
      console.error("[User] History get error:", err);
      res.status(500).json({ error: "Failed to fetch history" });
    }
  },
);

// POST /api/user/liked — Like a song
router.post(
  "/liked",
  authMiddleware,
  async (req: AuthRequest, res: Response): Promise<void> => {
    try {
      const { song } = req.body;
      if (!song || !song.songId) {
        res.status(400).json({ error: "Song data required" });
        return;
      }

      const user = await User.findById(req.userId);
      if (!user) {
        res.status(404).json({ error: "User not found" });
        return;
      }

      const exists = user.likedSongs.some((s) => s.songId === song.songId);
      if (!exists) {
        user.likedSongs.unshift(song);
        await user.save();
        redisDel(`dashboard:${req.userId}`).catch(() => {});
      }

      res.json({ success: true, likedCount: user.likedSongs.length });
    } catch (err) {
      console.error("[User] Like error:", err);
      res.status(500).json({ error: "Failed to like song" });
    }
  },
);

// POST /api/user/liked/shuffle — Persistent shuffle of liked songs
router.post(
  "/liked/shuffle",
  authMiddleware,
  async (req: AuthRequest, res: Response): Promise<void> => {
    try {
      const user = await User.findById(req.userId);
      if (!user || !user.likedSongs.length) {
        res.json({ success: true, likedCount: 0 });
        return;
      }

      // Fisher-Yates shuffle
      const songs = [...user.likedSongs];
      for (let i = songs.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [songs[i], songs[j]] = [songs[j], songs[i]];
      }

      user.likedSongs = songs;
      await user.save();

      res.json({ success: true, likedCount: user.likedSongs.length });
    } catch (err) {
      console.error("[User] Shuffle error:", err);
      res.status(500).json({ error: "Failed to shuffle liked songs" });
    }
  },
);

// PATCH /api/user/liked/reorder — Reorder liked songs manually

router.get(
  "/followed-artists",
  softAuth,
  async (req: SoftAuthRequest, res: Response): Promise<void> => {
    try {
      res.setHeader("Cache-Control", "private, no-store");
      if (!req.userId) {
        res.json({ followedArtists: [] });
        return;
      }
      const user = await User.findById(req.userId)
        .select("followedArtists")
        .lean();
      res.json({ followedArtists: user?.followedArtists || [] });
    } catch (err) {
      console.error("[User] Get followed artists error:", err);
      res.status(500).json({ error: "Failed to fetch followed artists" });
    }
  },
);

router.post(
  "/followed-artists",
  authMiddleware,
  async (req: AuthRequest, res: Response): Promise<void> => {
    try {
      const { artist } = req.body;
      if (!artist || !artist.id) {
        res.status(400).json({ error: "Artist data with id required" });
        return;
      }

      const user = await User.findById(req.userId);
      if (!user) {
        res.status(404).json({ error: "User not found" });
        return;
      }

      const strId = String(artist.id);
      const exists = user.followedArtists.some((a) => String(a.id) === strId);
      if (!exists) {
        user.followedArtists.unshift({
          id: strId,
          name: String(artist.name || "Artist"),
          image: String(artist.image || ""),
          followerCount: String(artist.followerCount || artist.follower_count || artist.followers || ""),
          followedAt: new Date(),
        });
        await user.save();
      }

      res.json({ success: true, followedArtists: user.followedArtists });
    } catch (err) {
      console.error("[User] Follow artist error:", err);
      res.status(500).json({ error: "Failed to follow artist" });
    }
  },
);

router.delete(
  "/followed-artists/:artistId",
  authMiddleware,
  async (req: AuthRequest, res: Response): Promise<void> => {
    try {
      const { artistId } = req.params;
      const user = await User.findById(req.userId);
      if (!user) {
        res.status(404).json({ error: "User not found" });
        return;
      }

      const strId = String(artistId);
      user.followedArtists = user.followedArtists.filter((a) => String(a.id) !== strId);
      await user.save();

      res.json({ success: true, followedArtists: user.followedArtists });
    } catch (err) {
      console.error("[User] Unfollow artist error:", err);
      res.status(500).json({ error: "Failed to unfollow artist" });
    }
  },
);
router.patch(
  "/liked/reorder",
  authMiddleware,
  async (req: AuthRequest, res: Response): Promise<void> => {
    try {
      const { songIds } = req.body;
      if (!Array.isArray(songIds)) {
        res.status(400).json({ error: "songIds array required" });
        return;
      }

      const user = await User.findById(req.userId);
      if (!user) {
        res.status(404).json({ error: "User not found" });
        return;
      }

      const songMap = new Map(user.likedSongs.map((s) => [s.songId, s]));
      const newOrder: any[] = [];
      for (const id of songIds) {
        const s = songMap.get(id);
        if (s) {
          newOrder.push(s);
          songMap.delete(id);
        }
      }
      // Keep any missing ones
      songMap.forEach((s) => newOrder.push(s));

      user.likedSongs = newOrder;
      await user.save();

      res.json({ success: true, likedCount: user.likedSongs.length });
    } catch (err) {
      console.error("[User] Reorder error:", err);
      res.status(500).json({ error: "Failed to reorder liked songs" });
    }
  },
);

// DELETE /api/user/liked/:songId — Unlike
router.delete(
  "/liked/:songId",
  authMiddleware,
  async (req: AuthRequest, res: Response): Promise<void> => {
    try {
      const user = await User.findById(req.userId);
      if (!user) {
        res.status(404).json({ error: "User not found" });
        return;
      }

      const before = user.likedSongs.length;
      user.likedSongs = user.likedSongs.filter(
        (s) => s.songId !== req.params.songId,
      );

      if (user.likedSongs.length === before) {
        res.status(404).json({ error: "Song not found in liked songs" });
        return;
      }

      await user.save();
      redisDel(`dashboard:${req.userId}`).catch(() => {});
      res.json({ success: true, likedCount: user.likedSongs.length });
    } catch (err) {
      console.error("[User] Unlike error:", err);
      res.status(500).json({ error: "Failed to unlike song" });
    }
  },
);

// GET /api/user/liked — All liked songs
router.get(
  "/liked",
  softAuth,
  async (req: SoftAuthRequest, res: Response): Promise<void> => {
    try {
      res.setHeader("Cache-Control", "private, no-store");
      if (!req.userId) {
        res.json({ likedSongs: [] });
        return;
      }
      const user = await User.findById(req.userId).select("likedSongs").lean();
      const liked = await hydrateSongsWithCatalog((user?.likedSongs || []) as any[]);

      res.json({ likedSongs: liked });
    } catch (err) {
      console.error("[User] Get liked error:", err);
      res.status(500).json({ error: "Failed to fetch liked songs" });
    }
  },
);

// GET /api/user/stats — Aggregated listening stats
router.get(
  "/stats",
  softAuth,
  async (req: SoftAuthRequest, res: Response): Promise<void> => {
    try {
      res.setHeader("Cache-Control", "private, no-store");
      if (!req.userId) {
        res.json({
          totalSongsPlayed: 0,
          totalListeningTime: 0,
          likedSongsCount: 0,
          topArtists: [],
          languageBreakdown: [],
        });
        return;
      }
      const userObjId = mongoose.Types.ObjectId.isValid(req.userId)
        ? new mongoose.Types.ObjectId(req.userId)
        : null;

      const [user, totalPlayed, aggFacet] = await Promise.all([
        User.findById(req.userId)
          .select("totalListeningTime totalSongsPlayed likedSongs")
          .lean(),
        ListeningHistory.countDocuments({
          userId: req.userId,
        }),
        userObjId
          ? ListeningHistory.aggregate([
              { $match: { userId: userObjId } },
              {
                $facet: {
                  summary: [
                    {
                      $group: {
                        _id: null,
                        totalSeconds: { $sum: { $ifNull: ["$duration", 0] } },
                      },
                    },
                  ],
                  topArtists: [
                    {
                      $group: {
                        _id: "$artist",
                        count: { $sum: 1 },
                        albumArt: { $first: "$albumArt" },
                      },
                    },
                    { $sort: { count: -1 } },
                    { $limit: 10 },
                  ],
                  topSongs: [
                    {
                      $group: {
                        _id: "$songId",
                        title: { $first: "$title" },
                        artist: { $first: "$artist" },
                        albumArt: { $first: "$albumArt" },
                        count: { $sum: 1 },
                      },
                    },
                    { $sort: { count: -1 } },
                    { $limit: 10 },
                  ],
                  languageBreakdown: [
                    {
                      $match: {
                        language: { $exists: true, $ne: "" },
                      },
                    },
                    { $group: { _id: "$language", count: { $sum: 1 } } },
                    { $sort: { count: -1 } },
                  ],
                },
              },
            ])
          : Promise.resolve([]),
      ]);

      const facets = aggFacet[0] || {};
      const historySeconds = Number(facets.summary?.[0]?.totalSeconds || 0);
      const profileSeconds = Number(user?.totalListeningTime || 0);
      const storedSongsPlayed = Number((user as any)?.totalSongsPlayed || 0);

      // Reconcile historical plays from RecommendationEvent + UserTasteProfile when 90-day history aged out
      const needsRecovery =
        userObjId &&
        (totalPlayed === 0 ||
          (storedSongsPlayed === 0 && profileSeconds > historySeconds + 180) ||
          (profileSeconds > 0 && (!facets.topArtists || facets.topArtists.length === 0)));
      const recovery = needsRecovery
        ? await recoverStatsFromEventsAndTaste(userObjId, user)
        : null;

      const topArtists = user
        ? facets.topArtists?.length > 0
          ? facets.topArtists
          : recovery?.statsTopArtists || []
        : [];
      const topSongs = user
        ? facets.topSongs?.length > 0
          ? facets.topSongs
          : recovery?.statsTopSongs || []
        : [];
      const languageBreakdown = user
        ? facets.languageBreakdown?.length > 0
          ? facets.languageBreakdown
          : recovery?.statsLanguages || []
        : [];
      const totalSongsPlayed = reconcileTracksPlayedCount({
        storedTracksPlayed: storedSongsPlayed,
        historyTracksPlayed: totalPlayed,
        eventTracksPlayed: recovery?.eventTracksPlayed || 0,
        tasteTotalPlays: recovery?.tasteTotalPlays || 0,
        historySeconds,
        eventSeconds: recovery?.eventSeconds || 0,
        profileSeconds,
      });

      res.json({
        totalSongsPlayed,
        totalListeningTime: profileSeconds,
        likedSongsCount: user?.likedSongs?.length || 0,
        topArtists,
        topSongs,
        languageBreakdown,
      });
    } catch (err) {
      console.error("[User] Stats error:", err);
      res.status(500).json({ error: "Failed to fetch stats" });
    }
  },
);

// GET /api/user/wrapped/2026 — 2026 Wrapped listening summary
router.get(
  "/wrapped/2026",
  authMiddleware,
  async (req: AuthRequest, res: Response): Promise<void> => {
    try {
      res.setHeader("Cache-Control", "private, no-store");
      if (!req.userId) {
        res.status(401).json({ error: "Authentication required" });
        return;
      }
      const tz = typeof req.query.tz === "string" ? req.query.tz : undefined;
      const wrapped = await getWrapped2026(req.userId, tz);
      res.json(wrapped);
    } catch (err) {
      console.error("[User] Wrapped 2026 error:", err);
      res.status(500).json({ error: "Failed to fetch 2026 Wrapped" });
    }
  },
);

export default router;
