import React, {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useCallback,
} from "react";
import { usePlayerStore } from "../store/playerStore";
import { useQueueStore } from "../store/queueStore";
import { useOfflineStore } from "../store/offlineStore";
import {
  logHistory,
  getAutoplaySongs,
  getLosslessStream,
  resolveStreamUrl,
} from "../api/backend";
import { bestImg, getArtists } from "../lib/helpers";
import { normalizeSongs } from "../utils/normalizeSong";
import {
  registerMediaControls,
  updateMediaMetadata,
  clearMediaMetadata,
  updatePositionState,
} from "../capacitor/musicControls";
import { getBestAudioUrl, getBestImageUrl } from "../utils/getBestAudioUrl";
import {
  initBackgroundAudio,
  registerPlayerGetters,
} from "../capacitor/lifecycle";
import { Capacitor } from "@capacitor/core";
import { isNative } from "../utils/platform";
import { analytics } from "../services/analytics";
import { useDuo } from "../duo/useDuo";
import { useDuoStore } from "../duo/duoStore";
import { getOfflineBlob } from "../utils/offlineDB";
import toast from "react-hot-toast";

interface PlayerContextType {
  audioRef: React.RefObject<HTMLAudioElement>;
  handleSeek: (time: number) => void;
  duo: {
    createSession: (name: string) => Promise<string | null>;
    joinSession: (code: string, name: string) => Promise<boolean>;
    endSession: () => void;
    sendMessage: (text: string) => void;
  };
}

const PlayerContext = createContext<PlayerContextType | null>(null);

export const PlayerProvider: React.FC<{ children: React.ReactNode }> = ({
  children,
}) => {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const currentSong = usePlayerStore((s) => s.currentSong);
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const volume = usePlayerStore((s) => s.volume);
  const isMuted = usePlayerStore((s) => s.isMuted);
  const repeatMode = usePlayerStore((s) => s.repeatMode);
  const autoplay = usePlayerStore((s) => s.autoplay);
  const setCurrentTime = usePlayerStore((s) => s.setCurrentTime);
  const setDuration = usePlayerStore((s) => s.setDuration);
  const playSong = usePlayerStore((s) => s.playSong);
  const updateCurrentSongMedia = usePlayerStore((s) => s.updateCurrentSongMedia);
  const pause = usePlayerStore((s) => s.pause);
  const resume = usePlayerStore((s) => s.resume);
  const seekTo = usePlayerStore((s) => s.seekTo);
  const setIsPlaying = usePlayerStore((s) => s.setIsPlaying);
  const sleepTimerActive = usePlayerStore((s) => s.sleepTimerActive);
  const hasSleepTimerSeconds = usePlayerStore((s) => s.sleepTimerSecondsLeft !== null);
  const sleepTimerEndOnTrack = usePlayerStore((s) => s.sleepTimerEndOnTrack);

  const queue = useQueueStore((s) => s.queue);
  const queueIndex = useQueueStore((s) => s.queueIndex);
  const next = useQueueStore((s) => s.next);
  const prev = useQueueStore((s) => s.prev);
  const addBatch = useQueueStore((s) => s.addBatch);

  // ── Refs & Synchronization Flags ──────────────────────────────────
  const isRemoteActionRef = useRef(false);
  // Tracks src transitions — browser fires spurious 'pause' events when src changes.
  // We must ignore those to avoid consuming isRemoteActionRef and falsely setting isPlaying=false.
  const srcJustChangedRef = useRef(false);
  // Safety timer: clear srcJustChangedRef after a timeout so pause isn't blocked forever
  const srcChangedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Separate flag for remote song changes so the song-sync effect doesn't echo them back.
  const isRemoteSongChangeRef = useRef(false);

  // Stable actions for useDuo to call
  const playSongRef = useRef<
    ((song: any, queue: any[], fromDuo?: boolean) => void) | null
  >(null);
  useEffect(() => {
    playSongRef.current = (song) => {
      playSong(song);
    };
  }, [playSong]);

  const currentSongRef = useRef(currentSong);
  useEffect(() => {
    currentSongRef.current = currentSong;
  }, [currentSong]);

  const queueRef = useRef(queue);
  useEffect(() => {
    queueRef.current = queue;
  }, [queue]);

  const isPlayingRef = useRef(isPlaying);
  useEffect(() => {
    isPlayingRef.current = isPlaying;
  }, [isPlaying]);

  const addToast = useCallback((msg: string, type: string = "info") => {
    if (type === "success") toast.success(msg);
    else if (type === "error") toast.error(msg);
    else toast(msg);
  }, []);

  const duo = useDuo({
    playSongRef,
    audioRef: audioRef as React.RefObject<HTMLAudioElement>,
    currentSongRef,
    queueRef,
    setIsPlaying,
    setCurrentTime,
    addToast,
    isRemoteActionRef,
    isPlayingRef,
    isRemoteSongChangeRef,
  });

  // ── Flag: has the very first audio source been loaded yet? ────────
  // This prevents syncing the initial empty/null state to partner.
  const hasEverLoadedRef = useRef(false);

  // ── Log play history + bust dashboard cache on every new song ────────
  const loggedSongRef = useRef<string | null>(null);
  useEffect(() => {
    if (!currentSong) return;
    if (loggedSongRef.current === currentSong.id) return; // already logged this song
    if (currentSong._isOffline || currentSong.id?.startsWith("local_")) return;
    loggedSongRef.current = currentSong.id;

    // Log to backend — invalidates Redis dashboard cache server-side
    logHistory({
      songId: currentSong.id,
      title: currentSong.name || "",
      artist: getArtists(currentSong),
      artistId: (currentSong.artists as any)?.primary?.[0]?.id || currentSong.artist_map?.primary_artists?.[0]?.id || "",
      albumArt: bestImg(currentSong.image) || "",
      duration: Number(currentSong.duration) || 0,
      source: "player",
      language: currentSong.language || "",
    }).catch(() => {});

    // Bust frontend sessionStorage dashboard cache so HomePage re-fetches
    try {
      for (let i = sessionStorage.length - 1; i >= 0; i--) {
        const key = sessionStorage.key(i);
        if (key?.startsWith("ss_dashboard")) sessionStorage.removeItem(key);
      }
    } catch {}
  }, [currentSong?.id]);

  // ── Seek handler: updates BOTH audio element AND state ──────────────
  const handleSeek = useCallback(
    (time: number) => {
      if (audioRef.current) {
        audioRef.current.currentTime = time;
      }
      seekTo(time);
      duo.syncSeek(time);
    },
    [seekTo, duo],
  );

  // Tracks which song ID already attempted an onError stream refresh so we never loop.
  const retriedStreamIdRef = useRef<string | null>(null);
  const loadedSongIdRef = useRef<string | null>(null);
  const activeBlobUrlRef = useRef<string | null>(null);
  const errorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoplayTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prefetchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const errorAbortRef = useRef<AbortController | null>(null);

  const revokeActiveBlobUrl = useCallback(() => {
    if (activeBlobUrlRef.current) {
      URL.revokeObjectURL(activeBlobUrlRef.current);
      activeBlobUrlRef.current = null;
    }
  }, []);

  const clearPendingPlaybackTimers = useCallback(() => {
    if (errorTimerRef.current) {
      clearTimeout(errorTimerRef.current);
      errorTimerRef.current = null;
    }
    if (autoplayTimerRef.current) {
      clearTimeout(autoplayTimerRef.current);
      autoplayTimerRef.current = null;
    }
    if (prefetchTimerRef.current) {
      clearTimeout(prefetchTimerRef.current);
      prefetchTimerRef.current = null;
    }
    if (errorAbortRef.current) {
      errorAbortRef.current.abort();
      errorAbortRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      clearPendingPlaybackTimers();
      if (srcChangedTimerRef.current) {
        clearTimeout(srcChangedTimerRef.current);
        srcChangedTimerRef.current = null;
      }
      revokeActiveBlobUrl();
    };
  }, [clearPendingPlaybackTimers, revokeActiveBlobUrl]);

  // ── Consolidated Audio Source Control (runs ONLY when track changes) ─
  useEffect(() => {
    clearPendingPlaybackTimers();
    loadedSongIdRef.current = null;
    retriedStreamIdRef.current = null;

    if (!audioRef.current || !currentSong) {
      revokeActiveBlobUrl();
      if (audioRef.current && !currentSong) {
        audioRef.current.pause();
      }
      return;
    }

    let isCancelled = false;
    const loadAbort = new AbortController();

    // Stop previous track immediately while resolving async media URLs
    if (!audioRef.current.paused) {
      srcJustChangedRef.current = true;
      if (srcChangedTimerRef.current) clearTimeout(srcChangedTimerRef.current);
      srcChangedTimerRef.current = setTimeout(() => {
        srcJustChangedRef.current = false;
        srcChangedTimerRef.current = null;
      }, 3000);
      audioRef.current.pause();
    }

    const resolveAndHandle = async () => {
      let targetSrc = "";
      let createdBlobUrl: string | null = null;

      if (currentSong._isOffline || currentSong.id?.startsWith("local_")) {
        // For downloaded/local songs, try to load the blob from IndexedDB first
        const blob = await getOfflineBlob(currentSong.id);
        if (blob) {
          createdBlobUrl = URL.createObjectURL(blob);
          targetSrc = createdBlobUrl;
        } else {
          // Fallback to the known URL if fetching the blob failed
          const rawUrl = currentSong.downloadUrl?.[0]?.url || "";
          if (rawUrl && (rawUrl.startsWith("file://") || rawUrl.startsWith("content://") || rawUrl.startsWith("/"))) {
            targetSrc = Capacitor.convertFileSrc(rawUrl);
          } else {
            targetSrc = rawUrl;
          }
        }
      } else {
        const audioSourceSetting = localStorage.getItem("ss_audio_source") || "default";
        if (audioSourceSetting === "lossless" && currentSong.name) {
          try {
            const title = currentSong.name || "";
            const artist = getArtists(currentSong);
            const data = await getLosslessStream(title, artist, loadAbort.signal);
            if (data?.streamUrl) {
              targetSrc = data.streamUrl;
            }
          } catch {}
        }

        if (!targetSrc && !isCancelled) {
          targetSrc =
            getBestAudioUrl(currentSong.downloadUrl) ||
            (typeof currentSong.streamUrl === "string" &&
            currentSong.streamUrl.startsWith("http")
              ? currentSong.streamUrl
              : "");
        }

        // Fallback: if no URL available (expired or missing), re-fetch from API
        if (
          !isCancelled &&
          !targetSrc &&
          currentSong.id &&
          !currentSong.id.startsWith("local_")
        ) {
          try {
            const data = await resolveStreamUrl(currentSong.id, loadAbort.signal);
            if (data?.streamUrl) {
              targetSrc = data.streamUrl.replace(/&amp;/g, "&");
            } else if (data?.downloadUrl?.length) {
              targetSrc = getBestAudioUrl(data.downloadUrl) || "";
            }
            if (data?.downloadUrl?.length) {
              updateCurrentSongMedia(
                currentSong.id,
                data.downloadUrl,
                targetSrc || data.streamUrl || null,
              );
            }
          } catch (e: any) {
            if (e?.name !== "CanceledError" && e?.code !== "ERR_CANCELED") {
              console.warn("[Player] Stream URL re-fetch failed:", e);
            }
          }
        }
      }

      if (isCancelled) {
        if (createdBlobUrl) URL.revokeObjectURL(createdBlobUrl);
        return;
      }

      // Safety net: decode any remaining HTML entities
      if (targetSrc && targetSrc.includes("&amp;")) {
        targetSrc = targetSrc.replace(/&amp;/g, "&");
      }

      if (!targetSrc) {
        if (createdBlobUrl) URL.revokeObjectURL(createdBlobUrl);
        console.warn("[Player] No playable stream URL resolved for:", currentSong.id, currentSong.name);
        pause();
        return;
      }

      if (activeBlobUrlRef.current && activeBlobUrlRef.current !== createdBlobUrl) {
        URL.revokeObjectURL(activeBlobUrlRef.current);
      }
      activeBlobUrlRef.current = createdBlobUrl;

      // Only update src if it's actually different (avoid unnecessary reloads)
      if (audioRef.current!.src !== targetSrc) {
        // Mark that we're swapping src — the browser will fire a spurious
        // 'pause' event that must NOT update isPlaying or consume isRemoteActionRef.
        srcJustChangedRef.current = true;
        if (srcChangedTimerRef.current)
          clearTimeout(srcChangedTimerRef.current);
        srcChangedTimerRef.current = setTimeout(() => {
          srcJustChangedRef.current = false;
          srcChangedTimerRef.current = null;
        }, 3000);

        // IMPORTANT: Must set crossOrigin BEFORE setting src, otherwise the browser will abort playback.
        if (
          targetSrc.startsWith("blob:") ||
          targetSrc.startsWith("file:") ||
          targetSrc.startsWith("ms-appdata:") ||
          targetSrc.includes("_capacitor_file_")
        ) {
          audioRef.current!.removeAttribute("crossOrigin");
        } else {
          audioRef.current!.crossOrigin = "anonymous";
        }
        audioRef.current!.src = targetSrc;
      } else {
        srcJustChangedRef.current = false;
        if (srcChangedTimerRef.current) {
          clearTimeout(srcChangedTimerRef.current);
          srcChangedTimerRef.current = null;
        }
      }

      loadedSongIdRef.current = currentSong.id;

      // Check fresh store state to avoid closure staleness on rapid clicks
      const currentState = usePlayerStore.getState();
      if (
        currentState.isPlaying &&
        currentState.currentSong?.id === currentSong.id
      ) {
        audioRef.current!.play().catch(() => {});
      } else {
        audioRef.current!.pause();
      }

      hasEverLoadedRef.current = true;
    };

    resolveAndHandle();

    return () => {
      isCancelled = true;
      loadAbort.abort();
    };
  }, [currentSong?.id, clearPendingPlaybackTimers, revokeActiveBlobUrl, pause, updateCurrentSongMedia]);

  // ── Separate Play / Pause Effect (never re-fetches sources or resets blobs) ─
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio || !currentSong) return;
    if (loadedSongIdRef.current !== currentSong.id) return;

    if (isPlaying) {
      audio.play().catch(() => {});
    } else {
      audio.pause();
    }
  }, [isPlaying, currentSong?.id]);

  // ── Consolidated SoulLink Sync ────────────────────────────────────
  // Prevents infinite loops by checking isRemoteActionRef.

  // 1. DEDUPLICATED: Sync Play/Pause state is now handled natively via the <audio> element's onPlay/onPause events (bottom of file)
  // to avoid React state race conditions.

  // 2. Sync Song/Queue changes — only for locally-initiated changes
  useEffect(() => {
    const isDuoActive = useDuoStore.getState().active;
    if (!isDuoActive) return;

    // If this song change was triggered by the partner (remote), skip the echo.
    if (isRemoteSongChangeRef.current) {
      isRemoteSongChangeRef.current = false;
      return;
    }

    if (currentSong) {
      const q = queue.length ? queue : [currentSong];
      const idx = Math.max(
        q.findIndex((s) => s.id === currentSong.id),
        0,
      );
      duo.syncSongChange(currentSong, q, idx);
    }
  }, [currentSong?.id, queue, duo]);

  // ── Volume & Media Controls ──────────────────────────────────────
  useEffect(() => {
    if (audioRef.current) audioRef.current.volume = isMuted ? 0 : volume;
  }, [volume, isMuted]);

  useEffect(() => {
    registerMediaControls({
      onPlay: resume,
      onPause: pause,
      onNext: () => {
        const n = next(repeatMode);
        if (n) {
          analytics.track("song_skip", { direction: "next", from_song_id: currentSong?.id, to_song_id: n.id });
          playSong(n);
        }
      },
      onPrev: () => {
        const p = prev();
        if (p) {
          analytics.track("song_skip", { direction: "prev", from_song_id: currentSong?.id, to_song_id: p.id });
          playSong(p);
        }
      },
      onSeek: (v) => {
        if (audioRef.current) audioRef.current.currentTime = v;
        seekTo(v);
      },
    });
  }, [resume, pause, next, prev, repeatMode, playSong, seekTo, currentSong?.id]);

  useEffect(() => {
    if (currentSong) {
      updateMediaMetadata(currentSong, isPlaying);
    } else {
      clearMediaMetadata();
    }
  }, [currentSong?.id, isPlaying]);

  useEffect(() => {
    if (!isNative()) return;
    registerPlayerGetters(
      () => usePlayerStore.getState().currentSong,
      () => usePlayerStore.getState().isPlaying,
    );
    initBackgroundAudio();
  }, []);

  // Pre-fetch autoplay suggestions when approaching the end of the queue (remaining <= 4)
  const lastAutoplayFetchedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!autoplay || !currentSong) return;
    if (currentSong._isOffline || currentSong.id?.startsWith("local_")) return;

    const remaining = queue.length - queueIndex - 1;
    if (remaining <= 4 && queue.length > 0) {
      const targetAnchorSong = queue[queue.length - 1] || currentSong;
      if (!targetAnchorSong || targetAnchorSong._isOffline || targetAnchorSong.id?.startsWith("local_")) return;

      const fetchKey = `${targetAnchorSong.id}_${queue.length}`;
      if (lastAutoplayFetchedRef.current === fetchKey) return;
      lastAutoplayFetchedRef.current = fetchKey;

      const queueIds = queue.map((s: any) => s.id).filter(Boolean);

      const fetchWithRetry = (retriesLeft = 1) => {
        getAutoplaySongs(targetAnchorSong.id, "similar", queueIds)
          .then((data) => {
            const songs: any[] = data?.songs ?? [];
            if (!songs.length) {
              lastAutoplayFetchedRef.current = null;
              return;
            }
            const normalized = normalizeSongs(songs);
            const existingIds = new Set(useQueueStore.getState().queue.map((s: any) => s.id));
            const newSongs = normalized.filter((s: any) => s.id && !existingIds.has(s.id));
            if (newSongs.length > 0) addBatch(newSongs);
          })
          .catch((err) => {
            lastAutoplayFetchedRef.current = null;
            if (retriesLeft > 0) {
              console.warn("[Player] Autoplay pre-fetch failed, retrying in 2s...", err);
              if (prefetchTimerRef.current) clearTimeout(prefetchTimerRef.current);
              prefetchTimerRef.current = setTimeout(() => {
                if (currentSongRef.current?.id === currentSong.id) {
                  fetchWithRetry(retriesLeft - 1);
                }
              }, 2000);
            } else {
              console.warn("[Player] Autoplay pre-fetch failed after retry:", err);
            }
          });
      };

      fetchWithRetry();
    }
  }, [autoplay, currentSong?.id, queue, queueIndex, addBatch]);

  // ── Sleep Timer Countdown Logic ────────────────────────────────────
  useEffect(() => {
    if (!sleepTimerActive || sleepTimerEndOnTrack || !hasSleepTimerSeconds) {
      return;
    }

    const timer = setInterval(() => {
      const {
        sleepTimerActive: active,
        sleepTimerSecondsLeft: seconds,
        sleepTimerEndOnTrack: endOnTrack,
        setSleepTimer: updateTimer,
        pause: pausePlayer,
      } = usePlayerStore.getState();

      if (!active || endOnTrack || seconds === null) return;

      if (seconds <= 1) {
        pausePlayer();
        updateTimer(null);
        toast("Sleep timer finished — playback stopped 🌙");
      } else {
        updateTimer(seconds - 1, false);
      }
    }, 1000);

    return () => clearInterval(timer);
  }, [sleepTimerActive, sleepTimerEndOnTrack, hasSleepTimerSeconds]);

  // ── Audio Element Handlers ──────────────────────────────────────
  const handleTimeUpdate = () => {
    if (audioRef.current) setCurrentTime(audioRef.current.currentTime);
  };

  const handleLoadedMetadata = () => {
    // New src is now loaded — any future pause events are real user actions.
    srcJustChangedRef.current = false;
    if (srcChangedTimerRef.current) {
      clearTimeout(srcChangedTimerRef.current);
      srcChangedTimerRef.current = null;
    }
    if (audioRef.current) {
      const dur = audioRef.current.duration;
      if (dur && isFinite(dur)) {
        setDuration(dur);
        updatePositionState(audioRef.current.currentTime || 0, dur);
      }
    }
  };

  const handleEnded = () => {
    if (currentSong) {
      analytics.track("song_complete", {
        song_id: currentSong.id,
        song_title: currentSong.name,
        artist: getArtists(currentSong),
      });
    }

    const {
      sleepTimerActive: timerActive,
      sleepTimerEndOnTrack: endTrack,
      setSleepTimer: updateTimer,
    } = usePlayerStore.getState();

    if (timerActive && endTrack) {
      pause();
      updateTimer(null);
      toast("Sleep timer finished — playback stopped 🌙");
      return;
    }

    if (repeatMode === "one") {
      if (audioRef.current) {
        audioRef.current.currentTime = 0;
        audioRef.current.play();
      }
    } else {
      const n = next(repeatMode);
      if (n) {
        playSong(n);
      } else {
        // Queue exhausted — fetch autoplay suggestions if enabled
        const { autoplay: ap, currentSong: song } = usePlayerStore.getState();
        if (ap && song && !song._isOffline && !song.id?.startsWith("local_")) {
          const originSongId = song.id;
          toast("Finding similar songs...");
          const fetchWithRetry = (retriesLeft = 1) => {
            getAutoplaySongs(originSongId)
              .then((data) => {
                if (currentSongRef.current?.id !== originSongId) return;
                const songs: any[] = data?.songs ?? [];
                if (!songs.length) { pause(); return; }
                const normalized = normalizeSongs(songs);
                const existingIds = new Set(useQueueStore.getState().queue.map((s: any) => s.id));
                const newSongs = normalized.filter((s: any) => s.id && !existingIds.has(s.id));
                if (!newSongs.length) { pause(); return; }
                addBatch(newSongs);
                // Advance past the now-extended queue
                const nextSong = useQueueStore.getState().next(usePlayerStore.getState().repeatMode);
                if (nextSong) playSong(nextSong);
                else pause();
              })
              .catch((err) => {
                if (currentSongRef.current?.id !== originSongId) return;
                if (retriesLeft > 0) {
                  console.warn("[Player] Queue exhausted autoplay fetch failed, retrying in 2.5s...", err);
                  if (autoplayTimerRef.current) clearTimeout(autoplayTimerRef.current);
                  autoplayTimerRef.current = setTimeout(() => {
                    if (currentSongRef.current?.id === originSongId) {
                      fetchWithRetry(retriesLeft - 1);
                    }
                  }, 2500);
                } else {
                  console.error("[Player] Queue exhausted autoplay fetch failed after retry:", err);
                  toast.error("Couldn't load more songs — check your connection");
                  pause();
                }
              });
          };

          fetchWithRetry();
        } else {
          pause();
        }
      }
    }
  };

  // ── FIX: prevent random pauses from buffering/browser events ──────
  const handlePause = () => {
    const audio = audioRef.current;
    if (!audio) return;
    if (srcJustChangedRef.current) return;
    if (!audio.seeking && !audio.ended) {
      setIsPlaying(false);
      if (currentSong) {
        analytics.track("song_pause", {
          song_id: currentSong.id,
          song_title: currentSong.name,
          current_time: audio.currentTime,
        });
      }
    }
  };

  const handlePlay = () => {
    setIsPlaying(true);
    if (currentSong) {
      analytics.track("song_play", {
        song_id: currentSong.id,
        song_title: currentSong.name,
        artist: getArtists(currentSong),
        duration: currentSong.duration,
      });
    }
  };

  const handleError = async () => {
    const failedSong = currentSongRef.current;
    console.error("[AudioEngine] Playback error for:", failedSong?.name);

    // Self-heal stale/expired stored URLs once per song before giving up
    if (
      failedSong?.id &&
      !failedSong._isOffline &&
      !failedSong.id.startsWith("local_") &&
      retriedStreamIdRef.current !== failedSong.id &&
      audioRef.current
    ) {
      retriedStreamIdRef.current = failedSong.id;
      errorAbortRef.current?.abort();
      const errCtrl = new AbortController();
      errorAbortRef.current = errCtrl;
      try {
        const data = await resolveStreamUrl(failedSong.id, errCtrl.signal);
        if (errCtrl.signal.aborted || currentSongRef.current?.id !== failedSong.id) return;
        const freshSrc = (
          data?.streamUrl ||
          getBestAudioUrl(data?.downloadUrl) ||
          ""
        ).replace(/&amp;/g, "&");

        if (
          freshSrc &&
          freshSrc !== audioRef.current.src &&
          currentSongRef.current?.id === failedSong.id
        ) {
          if (data?.downloadUrl?.length) {
            updateCurrentSongMedia(failedSong.id, data.downloadUrl, freshSrc);
          }
          srcJustChangedRef.current = true;
          if (srcChangedTimerRef.current) clearTimeout(srcChangedTimerRef.current);
          srcChangedTimerRef.current = setTimeout(() => {
            srcJustChangedRef.current = false;
            srcChangedTimerRef.current = null;
          }, 3000);
          audioRef.current.crossOrigin = "anonymous";
          audioRef.current.src = freshSrc;
          if (usePlayerStore.getState().isPlaying) {
            audioRef.current.play().catch(() => {});
          }
          return;
        }
      } catch (e: any) {
        if (e?.name === "CanceledError" || e?.code === "ERR_CANCELED") return;
        console.warn("[AudioEngine] Recovery stream lookup failed:", e);
      }
    }

    if (currentSongRef.current?.id !== failedSong?.id) return;

    analytics.logError(`Playback error for ${failedSong?.name || "Unknown"}`, false, {
      song_id: failedSong?.id,
    });
    setIsPlaying(false);

    // Do not cascade through online queues when offline or if the user switched tracks
    const isOffline =
      (typeof navigator !== "undefined" && !navigator.onLine) ||
      useOfflineStore.getState().isOfflineMode;
    if (isOffline && !failedSong?._isOffline) return;

    const failedSongId = failedSong?.id;
    if (errorTimerRef.current) clearTimeout(errorTimerRef.current);
    // Auto-skip on error after 2s delay only if still on the failed track
    errorTimerRef.current = setTimeout(() => {
      if (currentSongRef.current?.id !== failedSongId) return;
      const freshRepeat = usePlayerStore.getState().repeatMode;
      if (freshRepeat !== "one") {
        const n = next(freshRepeat);
        if (n) playSong(n);
      }
    }, 2000);
  };

  const contextValue = useMemo(
    () => ({
      audioRef: audioRef as React.RefObject<HTMLAudioElement>,
      handleSeek,
      duo: {
        createSession: duo.createSession,
        joinSession: duo.joinSession,
        endSession: duo.endSession,
        sendMessage: duo.sendMessage,
      },
    }),
    [handleSeek, duo.createSession, duo.joinSession, duo.endSession, duo.sendMessage],
  );

  return (
    <PlayerContext.Provider value={contextValue}>
      {children}
      <audio
        ref={audioRef}
        onTimeUpdate={handleTimeUpdate}
        onEnded={handleEnded}
        onLoadedMetadata={handleLoadedMetadata}
        onPlay={(e) => {
          handlePlay();
          const isDuoActive = useDuoStore.getState().active;
          if (isDuoActive) {
            if (isRemoteActionRef.current) {
              isRemoteActionRef.current = false; // Consume the remote action
            } else {
              duo.syncPlay(e.currentTarget.currentTime, currentSong?.id || "");
            }
          }
        }}
        onPause={(e) => {
          // Skip spurious pause events fired by the browser during src changes
          if (srcJustChangedRef.current) return;
          handlePause();
          const isDuoActive = useDuoStore.getState().active;
          if (isDuoActive) {
            if (isRemoteActionRef.current) {
              isRemoteActionRef.current = false; // Consume the remote action
            } else {
              duo.syncPause(e.currentTarget.currentTime);
            }
          }
        }}
        className="hidden"
        crossOrigin="anonymous"
        preload="auto"
        onError={handleError}
      />
    </PlayerContext.Provider>
  );
};

export const usePlayer = () => {
  const context = useContext(PlayerContext);
  if (!context) throw new Error("usePlayer must be used within PlayerProvider");
  return context;
};
