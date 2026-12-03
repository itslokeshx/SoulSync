import { useState, useEffect, useCallback, useMemo, lazy, Suspense } from "react";
import { Outlet, useNavigate, useLocation } from "react-router-dom";
import { AnimatePresence } from "framer-motion";
import { Search, Music2, ChevronLeft, WifiOff, Download, Sparkles, X } from "lucide-react";
import { useAuth } from "../../auth/AuthContext";
import { hasSeenWrapped2026, markWrapped2026Seen } from "../../utils/wrappedNotice";
import { useNetwork } from "../../providers/NetworkProvider";
import { usePlayerStore } from "../../store/playerStore";
import { useQueueStore } from "../../store/queueStore";
import { useUIStore } from "../../store/uiStore";
import { Sidebar } from "./Sidebar";
import { MobileNav } from "./MobileNav";
import { PlayerBar } from "../player/PlayerBar";
import { AuthGateModal } from "../ui/AuthGateModal";
import { ContextMenu } from "../ui/ContextMenu";
import { ErrorBoundary } from "../ErrorBoundary";

const NowPlayingView = lazy(() =>
  import("../player/NowPlayingView").then((m) => ({ default: m.NowPlayingView })),
);
const QueuePanel = lazy(() =>
  import("../player/QueuePanel").then((m) => ({ default: m.QueuePanel })),
);
const AIPlaylistModal = lazy(() =>
  import("../ui/AIPlaylistModal").then((m) => ({ default: m.AIPlaylistModal })),
);
const AnnouncementModal = lazy(() =>
  import("../ui/AnnouncementModal").then((m) => ({ default: m.AnnouncementModal })),
);
const AnnouncementPanel = lazy(() =>
  import("../ui/AnnouncementPanel").then((m) => ({ default: m.AnnouncementPanel })),
);
import { AppContext } from "../../context/AppContext";
import { useAuthGate } from "../../hooks/useAuthGate";
import { useLikedSongs } from "../../hooks";
import { usePlayer } from "../../providers/PlayerProvider";
import {
  bestImg,
  extractColor,
  hashColor,
  getArtists,
} from "../../lib/helpers";
import * as api from "../../api/backend";
import { normalizeSongs } from "../../utils/normalizeSong";
import toast from "react-hot-toast";
import { useAnnouncements } from "../../hooks/useAnnouncements";

function QueuePanelContainer({ onClose }: { onClose: () => void }) {
  const currentSong = usePlayerStore((s) => s.currentSong);
  const playSong = usePlayerStore((s) => s.playSong);
  const queue = useQueueStore((s) => s.queue);
  const queueIndex = useQueueStore((s) => s.queueIndex);
  const setQueue = useQueueStore((s) => s.setQueue);
  const move = useQueueStore((s) => s.move);
  const remove = useQueueStore((s) => s.remove);

  if (!currentSong) return null;

  return (
    <QueuePanel
      queue={queue}
      queueIndex={queueIndex}
      currentSong={currentSong}
      onClose={onClose}
      onJump={(idx) => {
        const s = queue[idx];
        if (s) {
          setQueue(queue, idx);
          playSong(s);
        }
      }}
      onMove={move}
      onRemove={remove}
    />
  );
}

function PlayerBarContainer({
  likedSongs,
  onLike,
  onNext,
  onPrev,
  onOpenFullscreen,
  onToggleQueue,
  queueOpen,
}: {
  likedSongs: Record<string, any>;
  onLike: (song: any) => void;
  onNext: () => void;
  onPrev: () => void;
  onOpenFullscreen: () => void;
  onToggleQueue: () => void;
  queueOpen: boolean;
}) {
  const { handleSeek } = usePlayer();
  const currentSong = usePlayerStore((s) => s.currentSong);
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const currentTime = usePlayerStore((s) => s.currentTime);
  const duration = usePlayerStore((s) => s.duration);
  const volume = usePlayerStore((s) => s.volume);
  const isShuffle = usePlayerStore((s) => s.isShuffle);
  const repeatMode = usePlayerStore((s) => s.repeatMode);
  const togglePlay = usePlayerStore((s) => s.togglePlay);
  const setVolume = usePlayerStore((s) => s.setVolume);
  const toggleShuffle = usePlayerStore((s) => s.toggleShuffle);
  const cycleRepeat = usePlayerStore((s) => s.cycleRepeat);

  return (
    <PlayerBar
      currentSong={currentSong}
      isPlaying={isPlaying}
      currentTime={currentTime}
      duration={duration}
      volume={volume}
      shuffle={isShuffle}
      repeat={repeatMode}
      likedSongs={likedSongs}
      onPlayPause={togglePlay}
      onSeek={handleSeek}
      onSeekStart={() => {}}
      onSeekEnd={() => {}}
      onVolume={setVolume}
      onPrev={onPrev}
      onNext={onNext}
      onShuffle={toggleShuffle}
      onRepeat={cycleRepeat}
      onLike={onLike}
      onOpenFullscreen={onOpenFullscreen}
      onToggleQueue={onToggleQueue}
      queueOpen={queueOpen}
    />
  );
}

function NowPlayingContainer({
  isOpen,
  onOpen,
  onClose,
  likedSongs,
  onLike,
  onNext,
  onPrev,
}: {
  isOpen: boolean;
  onOpen: () => void;
  onClose: () => void;
  likedSongs: Record<string, any>;
  onLike: (song: any) => void;
  onNext: () => void;
  onPrev: () => void;
}) {
  const { handleSeek } = usePlayer();
  const currentSong = usePlayerStore((s) => s.currentSong);
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const currentTime = usePlayerStore((s) => s.currentTime);
  const duration = usePlayerStore((s) => s.duration);
  const volume = usePlayerStore((s) => s.volume);
  const isShuffle = usePlayerStore((s) => s.isShuffle);
  const repeatMode = usePlayerStore((s) => s.repeatMode);
  const togglePlay = usePlayerStore((s) => s.togglePlay);
  const setVolume = usePlayerStore((s) => s.setVolume);
  const toggleShuffle = usePlayerStore((s) => s.toggleShuffle);
  const cycleRepeat = usePlayerStore((s) => s.cycleRepeat);
  const playSong = usePlayerStore((s) => s.playSong);

  const queue = useQueueStore((s) => s.queue);
  const queueIndex = useQueueStore((s) => s.queueIndex);
  const setQueue = useQueueStore((s) => s.setQueue);
  const move = useQueueStore((s) => s.move);
  const remove = useQueueStore((s) => s.remove);
  const shuffle = useQueueStore((s) => s.shuffle);

  if (!currentSong) return null;

  return (
    <NowPlayingView
      isOpen={isOpen}
      onOpen={onOpen}
      currentSong={currentSong}
      isPlaying={isPlaying}
      currentTime={currentTime}
      duration={duration}
      volume={volume}
      shuffle={isShuffle}
      repeat={repeatMode}
      liked={!!likedSongs[currentSong.id]}
      onClose={onClose}
      onPlayPause={togglePlay}
      onSeek={handleSeek}
      onSeekStart={() => {}}
      onSeekEnd={() => {}}
      onVolume={setVolume}
      onPrev={onPrev}
      onNext={onNext}
      onShuffle={toggleShuffle}
      onRepeat={cycleRepeat}
      onLike={onLike}
      onPlaySong={(song) => playSong(song)}
      queue={queue}
      queueIndex={queueIndex}
      onJump={(idx) => {
        const s = queue[idx];
        if (s) {
          setQueue(queue, idx);
          playSong(s);
        }
      }}
      onMove={move}
      onRemove={remove}
      onShuffleQueue={shuffle}
    />
  );
}

export function AppLayout() {
  const navigate = useNavigate();
  const location = useLocation();
  const { user } = useAuth();
  const { gate, isAuthenticated } = useAuthGate();
  useAnnouncements();

  const { isOnline } = useNetwork();
  const isSearchPage = location.pathname === "/search";
  const isDownloadsPage = location.pathname === "/downloads";
  const showOfflineOverlay = !isOnline && !isDownloadsPage;
  const [liveQuery, setLiveQuery] = useState("");
  const [npOpen, setNpOpen] = useState(false);
  const [queueOpen, setQueueOpen] = useState(false);
  const [bgColor, setBgColor] = useState("#121212");

  // Close fullscreen player when navigating to a different page
  useEffect(() => {
    setNpOpen(false);
  }, [location.pathname]);

  // Notify authenticated users once on app entry if they haven't explored 2026 Wrapped yet
  useEffect(() => {
    if (!isAuthenticated || !user?._id) return;
    if (location.pathname === "/profile") return;
    if (hasSeenWrapped2026(user._id)) return;
    try {
      if (sessionStorage.getItem("ss_wrapped_2026_prompted") === "1") return;
    } catch {
      return;
    }

    const userId = user._id;
    const timer = setTimeout(() => {
      if (hasSeenWrapped2026(userId)) return;
      try {
        sessionStorage.setItem("ss_wrapped_2026_prompted", "1");
      } catch {}

      toast.custom(
        (t) => (
          <div
            className={`pointer-events-auto flex items-center gap-3 px-4 py-3 rounded-2xl bg-[#0c0c0e]/95 backdrop-blur-xl border border-sp-green/35 shadow-[0_12px_36px_rgba(0,0,0,0.65)] max-w-sm w-full transition-all duration-300 ${
              t.visible ? "opacity-100 translate-y-0" : "opacity-0 -translate-y-2"
            }`}
          >
            <div className="w-9 h-9 rounded-xl bg-sp-green/15 border border-sp-green/30 flex items-center justify-center shrink-0">
              <Sparkles size={16} className="text-sp-green" />
            </div>
            <div className="min-w-0 flex-1">
              <p className="text-xs font-extrabold text-white truncate">
                Your 2026 Wrapped is ready
              </p>
              <p className="text-[11px] text-white/50 truncate">
                Tap to view in your Profile
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                toast.dismiss(t.id);
                markWrapped2026Seen(userId);
                navigate("/profile?wrapped=1");
              }}
              className="px-3 py-1.5 rounded-full bg-sp-green hover:bg-sp-green/90 text-black text-[11px] font-extrabold transition-all active:scale-95 shrink-0"
            >
              Open
            </button>
            <button
              type="button"
              onClick={() => {
                toast.dismiss(t.id);
                markWrapped2026Seen(userId);
              }}
              aria-label="Dismiss Wrapped notification"
              className="p-1 text-white/40 hover:text-white transition-colors shrink-0"
            >
              <X size={14} />
            </button>
          </div>
        ),
        { id: "wrapped-2026-notify", duration: 7500 },
      );
    }, 1100);

    return () => clearTimeout(timer);
  }, [isAuthenticated, user?._id, location.pathname, navigate]);

  const currentSong = usePlayerStore((s) => s.currentSong);
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const repeatMode = usePlayerStore((s) => s.repeatMode);
  const togglePlay = usePlayerStore((s) => s.togglePlay);
  const playSong = usePlayerStore((s) => s.playSong);
  const pause = usePlayerStore((s) => s.pause);
  const setPlayerExpanded = usePlayerStore((s) => s.setPlayerExpanded);

  // Sync local npOpen to store isPlayerExpanded
  useEffect(() => {
    setPlayerExpanded(npOpen);
  }, [npOpen, setPlayerExpanded]);

  const next = useQueueStore((s) => s.next);
  const prev = useQueueStore((s) => s.prev);
  const setQueue = useQueueStore((s) => s.setQueue);
  const addBatch = useQueueStore((s) => s.addBatch);

  const [likedSongs, toggleLike, setAllLiked] = useLikedSongs(isAuthenticated);
  const sidebarCollapsed = useUIStore((s) => s.sidebarCollapsed);
  const aiPlaylistOpen = useUIStore((s) => s.aiPlaylistOpen);

  // Dynamic bg color from current song
  useEffect(() => {
    if (!currentSong) return;
    const img = bestImg(currentSong.image);
    if (img) extractColor(img).then((c) => c && setBgColor(c));
    else setBgColor(hashColor(currentSong.id));
  }, [currentSong?.id]);

  // Keyboard shortcuts
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const tag = (document.activeElement as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA") return;
      if (e.code === "Space") {
        e.preventDefault();
        togglePlay();
      }
      if (e.key === "q" || e.key === "Q") setQueueOpen((p) => !p);
      if ((e.ctrlKey || e.metaKey) && e.key === "k") {
        e.preventDefault();
        navigate("/search");
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [togglePlay, navigate]);

  const handleLike = useCallback(
    (song: any) => {
      gate(() => {
        const wasLiked = !!likedSongs[song.id];
        toggleLike(song);
        toast(
          wasLiked ? "Removed from Liked Songs" : "Added to Liked Songs ♥",
          {
            icon: wasLiked ? "💔" : "❤️",
            duration: 2000,
          },
        );
        if (wasLiked) api.unlikeSong(song.id).catch(() => {});
        else {
          const dlList = (song.downloadUrl || song.download_url || [])
            .map((u: any) => ({
              quality: u.quality || "",
              url: u.url || u.link || "",
            }))
            .filter((u: any) => u.url);
          if (
            dlList.length === 0 &&
            typeof song.streamUrl === "string" &&
            song.streamUrl.startsWith("http")
          ) {
            dlList.push({ quality: "320kbps", url: song.streamUrl });
          }
          api
            .likeSong({
              songId: song.id,
              title: song.name || "",
              artist: getArtists(song),
              albumArt: bestImg(song.image) || "",
              duration: Number(song.duration) || 0,
              downloadUrl: dlList,
            })
            .catch(() => {});
        }
      }, "Sign in to save this song to your library");
    },
    [likedSongs, toggleLike, gate],
  );

  const handleNext = useCallback(() => {
    const n = next(repeatMode);
    if (n) {
      playSong(n);
    } else {
      const { autoplay: ap, currentSong: song } = usePlayerStore.getState();
      if (ap && song && !song._isOffline && !song.id?.startsWith("local_")) {
        toast("Finding up next...");
        api.getAutoplaySongs(song.id)
          .then((data) => {
            const songs: any[] = data?.songs ?? [];
            if (!songs.length) {
              pause();
              return;
            }
            const normalized = normalizeSongs(songs);
            if (!normalized.length) {
              pause();
              return;
            }
            addBatch(normalized);
            const nextSong = useQueueStore.getState().next(repeatMode);
            if (nextSong) {
              playSong(nextSong);
            } else {
              pause();
            }
          })
          .catch((err) => {
            console.error("[Player] Autoplay fetch failed:", err);
            pause();
          });
      } else {
        pause();
      }
    }
  }, [next, repeatMode, playSong, addBatch, pause]);

  const handlePrev = useCallback(() => {
    const p = prev();
    if (p) playSong(p);
  }, [prev, playSong]);

  const appContextValue = useMemo(
    () => ({
      currentSong,
      isPlaying,
      playSong: (song: any, songs?: any[]) => {
        if (songs)
          setQueue(
            songs,
            songs.findIndex((s) => s.id === song.id),
          );
        playSong(song);
      },
      likedSongs,
      handleLike,
      setLikedSongs: setAllLiked,
      recentlyPlayed: [], // Could bridge to queueStore.history if needed
      handlePlayPause: togglePlay,
      addToQueue: (song: any) => useQueueStore.getState().addLast(song),
      playNext: (song: any) => useQueueStore.getState().addNext(song),
    }),
    [
      currentSong,
      isPlaying,
      playSong,
      setQueue,
      likedSongs,
      handleLike,
      setAllLiked,
      togglePlay,
    ],
  );

  return (
    <AppContext.Provider value={appContextValue}>
      <div className="flex h-screen bg-sp-black overflow-hidden font-sans">
        <AuthGateModal />
        <Sidebar />

        <div
          className={`flex-1 transition-all duration-300 flex flex-col overflow-hidden relative
          ${sidebarCollapsed ? "md:ml-[4.5rem]" : "md:ml-[17rem]"} 
          ${queueOpen ? "md:mr-80" : ""}`}
        >
          {/* Top Header */}
          {!isSearchPage && (
            <header
              className="flex-shrink-0 flex items-center gap-4 px-4 md:px-6 py-3 sticky top-0 z-20 backdrop-blur-3xl"
              style={{
                background: `linear-gradient(to bottom, ${bgColor}40 0%, transparent 100%)`,
              }}
            >
              <button
                onClick={() => navigate("/")}
                className="flex items-center gap-2 md:hidden"
              >
                <div className="w-8 h-8 rounded-xl bg-sp-green flex items-center justify-center shadow-lg shadow-sp-green/20">
                  <Music2 size={16} className="text-black" />
                </div>
                <span className="text-lg font-bold text-white tracking-tight">
                  SoulSync
                </span>
              </button>

              <div className="hidden md:flex gap-2">
                <button
                  onClick={() => navigate(-1)}
                  className="w-8 h-8 rounded-full bg-white/5 flex items-center justify-center hover:bg-white/10 transition-colors"
                >
                  <ChevronLeft size={18} />
                </button>
              </div>

              <div
                className="flex-1 relative max-w-xl cursor-text"
                onClick={() => navigate("/search")}
              >
                <Search
                  size={16}
                  className="absolute left-3.5 top-1/2 -translate-y-1/2 text-white/30 pointer-events-none"
                />
                <input
                  type="text"
                  value={liveQuery}
                  onClick={() => navigate("/search")}
                  onChange={(e) => {
                    setLiveQuery(e.target.value);
                    navigate(
                      e.target.value.trim()
                        ? `/search?q=${encodeURIComponent(e.target.value)}`
                        : "/search",
                    );
                  }}
                  onFocus={() => navigate("/search")}
                  placeholder="Search songs, artists, albums..."
                  className="w-full bg-white/5 border border-white/5 hover:bg-white/10 focus:bg-white/10 focus:border-white/20 rounded-full pl-10 pr-4 py-2 text-sm transition-all outline-none cursor-pointer"
                />
              </div>
            </header>
          )}

          {/* Main Content */}
          <main
            className={`flex-1 overflow-y-auto ${!isSearchPage ? "px-4 md:px-8 pb-48 md:pb-24" : ""}`}
          >
            <ErrorBoundary scope="route" resetKey={`${location.pathname}${location.search}`}>
              <Outlet />
            </ErrorBoundary>
          </main>

          {/* ── Offline Overlay — covers content, NOT PlayerBar/MobileNav ── */}
          <div
            className={`absolute inset-0 z-30 bg-sp-black/95 backdrop-blur-xl flex flex-col items-center justify-center gap-5 px-6 transition-all duration-500 ${
              showOfflineOverlay
                ? "opacity-100 pointer-events-auto"
                : "opacity-0 pointer-events-none"
            }`}
          >
            {/* Pulse ring */}
            <div className="relative">
              <div
                className="absolute inset-0 rounded-full bg-white/5 animate-ping"
                style={{ animationDuration: "3s" }}
              />
              <div className="relative w-20 h-20 sm:w-24 sm:h-24 rounded-full bg-white/[0.04] border border-white/[0.06] flex items-center justify-center">
                <WifiOff className="w-8 h-8 sm:w-10 sm:h-10 text-white/30" />
              </div>
            </div>

            <div className="text-center">
              <h2 className="text-xl sm:text-2xl font-bold text-white">
                You're Offline
              </h2>
              <p className="text-xs sm:text-sm text-white/40 mt-2 max-w-xs mx-auto leading-relaxed">
                No worries — your downloaded songs are still available
              </p>
            </div>

            <button
              onClick={() => navigate("/downloads")}
              className="flex items-center gap-2.5 px-6 py-3 rounded-full bg-sp-green text-black font-bold text-sm hover:scale-105 active:scale-95 transition-all duration-200 shadow-lg shadow-sp-green/20"
            >
              <Download size={18} strokeWidth={2.5} />
              Go to Downloads
            </button>

            <p className="text-[10px] text-white/20 mt-2">
              Player controls still work below ↓
            </p>
          </div>
        </div>

        {/* Overlays & Player */}
        {queueOpen && currentSong && (
          <Suspense fallback={null}>
            <QueuePanelContainer onClose={() => setQueueOpen(false)} />
          </Suspense>
        )}

        <PlayerBarContainer
          likedSongs={likedSongs}
          onLike={handleLike}
          onPrev={handlePrev}
          onNext={handleNext}
          onOpenFullscreen={() => setNpOpen(true)}
          onToggleQueue={() => setQueueOpen((q) => !q)}
          queueOpen={queueOpen}
        />

        <AnimatePresence>
          {currentSong && npOpen && (
            <Suspense fallback={null}>
              <NowPlayingContainer
                isOpen={npOpen}
                onOpen={() => setNpOpen(true)}
                onClose={() => setNpOpen(false)}
                likedSongs={likedSongs}
                onLike={handleLike}
                onPrev={handlePrev}
                onNext={handleNext}
              />
            </Suspense>
          )}
        </AnimatePresence>

        <MobileNav />
        <ContextMenu />
        {aiPlaylistOpen && (
          <Suspense fallback={null}>
            <AIPlaylistModal />
          </Suspense>
        )}
        <Suspense fallback={null}>
          <AnnouncementModal />
          <AnnouncementPanel />
        </Suspense>
      </div>
    </AppContext.Provider>
  );
}
