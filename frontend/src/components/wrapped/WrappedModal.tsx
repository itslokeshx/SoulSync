import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion } from "framer-motion";
import {
  X,
  Play,
  Pause,
  Download,
  Share2,
  RotateCcw,
  Check,
  Sparkles,
  ChevronLeft,
  ChevronRight,
  Maximize2,
  Minimize2,
  Flame,
  Clock,
  Heart,
  Disc3,
  Radio,
} from "lucide-react";
import { User, Wrapped2026Data, WrappedTrack } from "../../types/user";
import { usePlayerStore } from "../../store/playerStore";
import { FALLBACK_IMG } from "../../lib/constants";
import { extractColor, onImgErr } from "../../lib/helpers";
import { EqBars } from "../ui/EqBars";
import { OrbFallback } from "./OrbFallback";
import {
  saveWrappedReceiptImage,
  shareWrappedSummary,
} from "./wrappedReceipt";
import type { Song } from "../../types/song";

const SonicOrb3D = lazy(() => import("./SonicOrb3D"));

interface WrappedModalProps {
  isOpen: boolean;
  onClose: () => void;
  data: Wrapped2026Data | null;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  user: User | null;
}

const TOTAL_SLIDES = 6;
const SLIDE_DURATIONS_MS = [8500, 7500, 8000, 8000, 8000, 0];
const EDITORIAL_EASE: [number, number, number, number] = [0.22, 1, 0.36, 1];

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState<boolean>(() => {
    if (typeof window === "undefined" || !window.matchMedia) return false;
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  });

  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onChange = (e: MediaQueryListEvent) => setReduced(e.matches);
    setReduced(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  return reduced;
}

function useCountUp(
  target: number,
  active: boolean,
  durationMs = 1050,
  reducedMotion = false,
): number {
  const [value, setValue] = useState(0);

  useEffect(() => {
    if (!active) {
      setValue(0);
      return;
    }
    if (reducedMotion || target <= 0) {
      setValue(target);
      return;
    }

    let rafId = 0;
    const start = performance.now();
    const step = (now: number) => {
      const progress = Math.min((now - start) / durationMs, 1);
      const eased = 1 - Math.pow(1 - progress, 3);
      setValue(Math.round(target * eased));
      if (progress < 1) {
        rafId = requestAnimationFrame(step);
      }
    };
    rafId = requestAnimationFrame(step);
    return () => cancelAnimationFrame(rafId);
  }, [target, active, durationMs, reducedMotion]);

  return value;
}

function wrappedTrackToPlayerSong(track: WrappedTrack): Song {
  return {
    id: track.id,
    name: track.title,
    primaryArtists: track.artist,
    image: track.coverUrl ? [{ quality: "500x500", url: track.coverUrl }] : [],
    album: { id: "", name: "" },
    duration: track.duration || 0,
    language: "",
    year: "2026",
    streamUrl: track.previewUrl || null,
    downloadUrl: track.previewUrl
      ? [{ quality: "320kbps", url: track.previewUrl }]
      : [],
  };
}

function fireConfettiBurst(reducedMotion: boolean) {
  if (reducedMotion) return;
  void import("canvas-confetti")
    .then((m) => {
      const confetti = m.default;
      confetti({
        particleCount: 55,
        spread: 68,
        origin: { y: 0.62 },
        colors: ["#1db954", "#a855f7", "#ffffff", "#6366f1"],
        disableForReducedMotion: true,
      });
    })
    .catch(() => {});
}

export default function WrappedModal({
  isOpen,
  onClose,
  data,
  loading,
  error,
  onRetry,
  user,
}: WrappedModalProps) {
  const reducedMotion = usePrefersReducedMotion();

  const currentSong = usePlayerStore((s) => s.currentSong);
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const playSong = usePlayerStore((s) => s.playSong);
  const togglePlay = usePlayerStore((s) => s.togglePlay);

  const [activeSlide, setActiveSlide] = useState(0);
  const [slideProgress, setSlideProgress] = useState(0);
  const [isHolding, setIsHolding] = useState(false);
  const [manualPaused, setManualPaused] = useState(false);
  const [orbInteracting, setOrbInteracting] = useState(false);
  const [isBrowserFullscreen, setIsBrowserFullscreen] = useState(false);
  const [docHidden, setDocHidden] = useState(
    typeof document !== "undefined" ? document.hidden : false,
  );
  const [ambientCoverColor, setAmbientCoverColor] = useState<string>(
    "rgba(29, 185, 84, 0.28)",
  );
  const [savingImg, setSavingImg] = useState(false);
  const [savedImg, setSavedImg] = useState(false);
  const [sharing, setSharing] = useState(false);

  // Easter Eggs State
  const [overdriveUnlocked, setOverdriveUnlocked] = useState(false);
  const [kickerTaps, setKickerTaps] = useState(0);
  const [studioModeOpen, setStudioModeOpen] = useState(false);
  const [sleeveFlipped, setSleeveFlipped] = useState(false);
  const [activeBadgeId, setActiveBadgeId] = useState<string | null>(null);
  const [receiptStamped, setReceiptStamped] = useState(false);

  const pointerDownRef = useRef<{
    x: number;
    y: number;
    time: number;
    interactive: boolean;
    isOrb: boolean;
  } | null>(null);
  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const holdTriggeredRef = useRef(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const finaleBurstFiredRef = useRef(false);

  const topTrack = data?.topTracks?.[0] || null;
  const isTopTrackActive = Boolean(
    topTrack && currentSong?.id === topTrack.id && isPlaying,
  );
  const insights = data?.insights;

  // Lock body scroll while fullscreen overlay is open
  useEffect(() => {
    if (!isOpen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prevOverflow;
      if (document.fullscreenElement === containerRef.current) {
        document.exitFullscreen?.().catch(() => {});
      }
    };
  }, [isOpen]);

  // Sync browser fullscreen state
  useEffect(() => {
    const onFsChange = () => {
      setIsBrowserFullscreen(
        Boolean(document.fullscreenElement && document.fullscreenElement === containerRef.current),
      );
    };
    document.addEventListener("fullscreenchange", onFsChange);
    return () => document.removeEventListener("fullscreenchange", onFsChange);
  }, []);

  // Reset state whenever modal opens
  useEffect(() => {
    if (isOpen) {
      setActiveSlide(0);
      setSlideProgress(0);
      setIsHolding(false);
      setManualPaused(false);
      setOrbInteracting(false);
      setSavedImg(false);
      setSleeveFlipped(false);
      setActiveBadgeId(null);
      setReceiptStamped(false);
      finaleBurstFiredRef.current = false;
    }
  }, [isOpen]);

  useEffect(() => {
    setSlideProgress(activeSlide === TOTAL_SLIDES - 1 ? 1 : 0);
    setSleeveFlipped(false);
    if (activeSlide === TOTAL_SLIDES - 1 && data?.hasData && !finaleBurstFiredRef.current) {
      finaleBurstFiredRef.current = true;
      fireConfettiBurst(reducedMotion);
    }
  }, [activeSlide, data?.hasData, reducedMotion]);

  useEffect(() => {
    const onVisibility = () => setDocHidden(document.hidden);
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  useEffect(() => {
    if (!topTrack?.coverUrl) {
      setAmbientCoverColor("rgba(29, 185, 84, 0.25)");
      return;
    }
    let cancelled = false;
    extractColor(topTrack.coverUrl).then((color) => {
      if (!cancelled && color) {
        setAmbientCoverColor(color);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [topTrack?.coverUrl]);

  const goNext = useCallback(() => {
    setActiveSlide((prev) => (prev < TOTAL_SLIDES - 1 ? prev + 1 : prev));
  }, []);

  const goPrev = useCallback(() => {
    setActiveSlide((prev) => (prev > 0 ? prev - 1 : 0));
  }, []);

  const toggleBrowserFullscreen = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    if (document.fullscreenElement) {
      document.exitFullscreen?.().catch(() => {});
    } else {
      el.requestFullscreen?.().catch(() => {});
    }
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        if (document.fullscreenElement) {
          document.exitFullscreen?.().catch(() => {});
        } else {
          onClose();
        }
      } else if (e.key === "ArrowRight") {
        e.stopPropagation();
        goNext();
      } else if (e.key === "ArrowLeft") {
        e.stopPropagation();
        goPrev();
      } else if (e.code === "Space") {
        e.preventDefault();
        e.stopPropagation();
        setManualPaused((p) => !p);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [isOpen, onClose, goNext, goPrev]);

  const isAutoPaused =
    !isOpen ||
    loading ||
    !!error ||
    !data ||
    isHolding ||
    manualPaused ||
    orbInteracting ||
    studioModeOpen ||
    docHidden ||
    activeSlide === TOTAL_SLIDES - 1;

  const progressRef = useRef(0);
  useEffect(() => {
    progressRef.current = 0;
  }, [activeSlide, isOpen]);

  useEffect(() => {
    if (isAutoPaused) return;
    const duration = SLIDE_DURATIONS_MS[activeSlide];
    if (!duration) return;

    let rafId = 0;
    let last = performance.now();

    const tick = (now: number) => {
      const dt = Math.min(now - last, 100);
      last = now;
      progressRef.current = Math.min(progressRef.current + dt / duration, 1);
      setSlideProgress(progressRef.current);

      if (progressRef.current >= 1) {
        goNext();
        return;
      }
      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [isAutoPaused, activeSlide, goNext]);

  const handleOrbInteraction = useCallback((interacting: boolean) => {
    setOrbInteracting(interacting);
  }, []);

  const handleOverdriveUnlock = useCallback(() => {
    setOverdriveUnlocked(true);
    fireConfettiBurst(reducedMotion);
  }, [reducedMotion]);

  const handleKickerEasterEgg = (e: React.MouseEvent) => {
    e.stopPropagation();
    const next = kickerTaps + 1;
    if (next >= 5) {
      setKickerTaps(0);
      setStudioModeOpen((prev) => !prev);
      if (!studioModeOpen) fireConfettiBurst(reducedMotion);
    } else {
      setKickerTaps(next);
    }
  };

  const handleTrackPlay = useCallback(
    (track: WrappedTrack) => {
      if (currentSong?.id === track.id) {
        togglePlay();
      } else {
        playSong(wrappedTrackToPlayerSong(track));
      }
    },
    [currentSong?.id, togglePlay, playSong],
  );

  const handleSaveImage = async () => {
    if (!data || savingImg) return;
    setSavingImg(true);
    try {
      await saveWrappedReceiptImage(data, user);
      setSavedImg(true);
      setTimeout(() => setSavedImg(false), 2600);
    } finally {
      setSavingImg(false);
    }
  };

  const handleShare = async () => {
    if (!data || sharing) return;
    setSharing(true);
    try {
      await shareWrappedSummary(data, user);
    } finally {
      setSharing(false);
    }
  };

  const clearHoldTimer = () => {
    if (holdTimerRef.current) {
      clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
  };

  const handleDeckPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement | null;
    const isOrb = Boolean(target?.closest('[data-orb="true"]'));
    const isInteractive = Boolean(
      target?.closest('button, a, input, textarea, [data-interactive="true"]'),
    );
    holdTriggeredRef.current = false;
    pointerDownRef.current = {
      x: e.clientX,
      y: e.clientY,
      time: performance.now(),
      interactive: isInteractive,
      isOrb,
    };

    if (!isInteractive) {
      clearHoldTimer();
      holdTimerRef.current = setTimeout(() => {
        holdTriggeredRef.current = true;
        setIsHolding(true);
      }, 340);
    }
  };

  const handleDeckPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const down = pointerDownRef.current;
    if (!down) return;
    // Cancel pending hold timer if user starts swiping/scrolling
    if (Math.hypot(e.clientX - down.x, e.clientY - down.y) > 12) {
      clearHoldTimer();
    }
  };

  const handleDeckPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    clearHoldTimer();
    const down = pointerDownRef.current;
    pointerDownRef.current = null;

    const wasHolding = holdTriggeredRef.current;
    holdTriggeredRef.current = false;
    setIsHolding(false);
    if (!down || loading || !!error || !data) return;

    const dx = e.clientX - down.x;
    const dy = e.clientY - down.y;
    const dist = Math.hypot(dx, dy);
    const elapsed = performance.now() - down.time;

    // Horizontal swipe works across all non-orb surfaces (even over cards/lists)
    if (!down.isOrb && Math.abs(dx) > 38 && Math.abs(dx) > Math.abs(dy) * 1.15) {
      if (dx < 0) goNext();
      else goPrev();
      return;
    }

    if (down.interactive) return;

    // Quick click/tap to move: left 32% = prev, right 68% = next
    if (!wasHolding && elapsed < 380 && dist < 24) {
      const rect = containerRef.current?.getBoundingClientRect();
      const leftBound = rect ? rect.left + rect.width * 0.32 : window.innerWidth * 0.32;
      if (e.clientX < leftBound) {
        goPrev();
      } else {
        goNext();
      }
    }
  };

  const handleDeckPointerCancel = () => {
    clearHoldTimer();
    holdTriggeredRef.current = false;
    pointerDownRef.current = null;
    setIsHolding(false);
  };

  const animatedMinutes = useCountUp(
    data?.totalMinutes ?? 0,
    isOpen && activeSlide === 1 && !loading && !!data,
    1100,
    reducedMotion,
  );
  const animatedTracks = useCountUp(
    data?.totalTracksPlayed ?? 0,
    isOpen && activeSlide === 1 && !loading && !!data,
    950,
    reducedMotion,
  );
  const animatedLiked = useCountUp(
    insights?.likedSongsCount ?? 0,
    isOpen && activeSlide === 1 && !loading && !!data,
    900,
    reducedMotion,
  );
  const animatedPeakMins = useCountUp(
    data?.peakMonth?.minutes ?? 0,
    isOpen && activeSlide === 1 && !loading && !!data,
    950,
    reducedMotion,
  );

  const totalHoursDisplay = useMemo(() => {
    if (insights?.totalHoursFormatted) return insights.totalHoursFormatted;
    const mins = data?.totalMinutes || 0;
    const hrs = Math.floor(mins / 60);
    const rem = mins % 60;
    return hrs > 0 ? `${hrs}h ${rem}m` : `${rem}m`;
  }, [insights?.totalHoursFormatted, data?.totalMinutes]);

  const topTrackPct = useMemo(() => {
    if (!topTrack || !data?.totalTracksPlayed) return 0;
    return Math.max(
      1,
      Math.round((topTrack.playCount / data.totalTracksPlayed) * 100),
    );
  }, [topTrack, data?.totalTracksPlayed]);

  if (!isOpen || typeof document === "undefined") return null;

  const modalContent = (
    <div
      ref={containerRef}
      role="dialog"
      aria-modal="true"
      aria-label="SoulSync 2026 Wrapped"
      onPointerDown={handleDeckPointerDown}
      onPointerMove={handleDeckPointerMove}
      onPointerUp={handleDeckPointerUp}
      onPointerCancel={handleDeckPointerCancel}
      className="fixed inset-0 z-[9999] w-screen h-[100dvh] bg-sp-black text-white flex flex-col overflow-hidden select-none touch-pan-y"
      style={{
        paddingTop: "max(0.85rem, env(safe-area-inset-top, 0px))",
        paddingBottom: "max(1rem, env(safe-area-inset-bottom, 0px))",
        touchAction: "pan-y",
      }}
    >
      {/* SoulSync Native Ambient Mesh Aura */}
      <div className="pointer-events-none absolute inset-0 overflow-hidden">
        <div
          className="absolute -top-28 -left-24 w-[32rem] h-[32rem] rounded-full blur-3xl opacity-40 transition-colors duration-700"
          style={{
            background:
              activeSlide === 2 && topTrack
                ? `radial-gradient(circle, ${ambientCoverColor} 0%, transparent 70%)`
                : overdriveUnlocked
                  ? "radial-gradient(circle, rgba(29,185,84,0.34) 0%, rgba(168,85,247,0.22) 55%, transparent 75%)"
                  : "radial-gradient(circle, rgba(29,185,84,0.22) 0%, transparent 70%)",
          }}
        />
        <div
          className="absolute -bottom-32 -right-24 w-[34rem] h-[34rem] rounded-full blur-3xl opacity-35"
          style={{
            background:
              "radial-gradient(circle, rgba(168,85,247,0.22) 0%, rgba(99,102,241,0.14) 55%, transparent 75%)",
          }}
        />
      </div>

      {/* Desktop Edge Hover Click Zones for Effortless PC Navigation */}
      {activeSlide > 0 && (
        <button
          type="button"
          data-interactive="true"
          onClick={(e) => {
            e.stopPropagation();
            goPrev();
          }}
          aria-label="Previous slide"
          className="hidden lg:flex items-center justify-center fixed left-4 top-1/2 -translate-y-1/2 z-30 w-11 h-11 rounded-full bg-white/[0.04] hover:bg-white/[0.1] border border-white/[0.08] text-white/60 hover:text-white transition-all active:scale-95"
        >
          <ChevronLeft size={20} />
        </button>
      )}
      {activeSlide < TOTAL_SLIDES - 1 && (
        <button
          type="button"
          data-interactive="true"
          onClick={(e) => {
            e.stopPropagation();
            goNext();
          }}
          aria-label="Next slide"
          className="hidden lg:flex items-center justify-center fixed right-4 top-1/2 -translate-y-1/2 z-30 w-11 h-11 rounded-full bg-white/[0.04] hover:bg-white/[0.1] border border-white/[0.08] text-white/60 hover:text-white transition-all active:scale-95"
        >
          <ChevronRight size={20} />
        </button>
      )}

      {/* Top Story Chrome: Segmented Progress Bars + Header Controls */}
      <div className="relative z-20 w-full max-w-4xl mx-auto px-4 sm:px-8 pt-1">
        <div className="grid grid-cols-6 gap-1.5 sm:gap-2 mb-3">
          {Array.from({ length: TOTAL_SLIDES }).map((_, idx) => {
            const fillPct =
              idx < activeSlide
                ? 100
                : idx === activeSlide
                  ? slideProgress * 100
                  : 0;
            return (
              <button
                key={idx}
                type="button"
                data-interactive="true"
                onClick={(e) => {
                  e.stopPropagation();
                  setActiveSlide(idx);
                }}
                aria-label={`Go to slide ${idx + 1}`}
                className="py-1.5 group focus:outline-none"
              >
                <div className="h-[2.5px] w-full rounded-full bg-white/15 overflow-hidden">
                  <div
                    className="h-full bg-sp-green rounded-full transition-opacity"
                    style={{ width: `${fillPct}%` }}
                  />
                </div>
              </button>
            );
          })}
        </div>

        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <button
              type="button"
              data-interactive="true"
              onClick={handleKickerEasterEgg}
              title="Tap 5x for Studio Telemetry"
              className="font-mono text-[10px] sm:text-[11px] tracking-[0.2em] uppercase text-sp-green font-bold hover:opacity-80 transition-opacity text-left"
            >
              YEAR IN SOUND · 2026
            </button>
            {(isHolding || manualPaused) && (
              <span className="font-mono text-[10px] px-2 py-0.5 rounded-full bg-white/[0.08] border border-white/15 text-white/80">
                PAUSED
              </span>
            )}
            {overdriveUnlocked && (
              <span className="hidden sm:inline-flex items-center gap-1 font-mono text-[10px] px-2.5 py-0.5 rounded-full bg-sp-green/15 border border-sp-green/35 text-sp-green">
                ⚡ HYPER-SYNC
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            {/* Pause / Play Story Toggle */}
            {activeSlide < TOTAL_SLIDES - 1 && (
              <button
                type="button"
                data-interactive="true"
                onClick={(e) => {
                  e.stopPropagation();
                  setManualPaused((p) => !p);
                }}
                className="w-8 h-8 rounded-full bg-white/[0.04] border border-white/[0.08] hover:border-white/20 hover:bg-white/[0.08] text-white/70 hover:text-white flex items-center justify-center transition-colors"
                aria-label={manualPaused ? "Resume story" : "Pause story"}
                title={manualPaused ? "Resume (Space)" : "Pause (Space or Hold)"}
              >
                {manualPaused ? <Play size={13} className="ml-0.5" /> : <Pause size={13} />}
              </button>
            )}

            {/* Desktop Prev/Next compact */}
            <div className="hidden sm:flex lg:hidden items-center gap-1">
              <button
                type="button"
                data-interactive="true"
                disabled={activeSlide === 0}
                onClick={(e) => {
                  e.stopPropagation();
                  goPrev();
                }}
                className="w-8 h-8 rounded-full bg-white/[0.04] border border-white/[0.08] flex items-center justify-center text-white/60 hover:text-white hover:bg-white/[0.08] disabled:opacity-30 transition-colors"
                aria-label="Previous slide"
              >
                <ChevronLeft size={15} />
              </button>
              <button
                type="button"
                data-interactive="true"
                disabled={activeSlide === TOTAL_SLIDES - 1}
                onClick={(e) => {
                  e.stopPropagation();
                  goNext();
                }}
                className="w-8 h-8 rounded-full bg-white/[0.04] border border-white/[0.08] flex items-center justify-center text-white/60 hover:text-white hover:bg-white/[0.08] disabled:opacity-30 transition-colors"
                aria-label="Next slide"
              >
                <ChevronRight size={15} />
              </button>
            </div>

            {/* PC Native Fullscreen Toggle */}
            {typeof document !== "undefined" && document.fullscreenEnabled && (
              <button
                type="button"
                data-interactive="true"
                onClick={(e) => {
                  e.stopPropagation();
                  toggleBrowserFullscreen();
                }}
                className="hidden md:flex w-8 h-8 rounded-full bg-white/[0.04] border border-white/[0.08] hover:border-white/20 hover:bg-white/[0.08] text-white/70 hover:text-white items-center justify-center transition-colors"
                aria-label={isBrowserFullscreen ? "Exit fullscreen" : "Enter fullscreen"}
                title={isBrowserFullscreen ? "Exit fullscreen" : "True fullscreen"}
              >
                {isBrowserFullscreen ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
              </button>
            )}

            <button
              type="button"
              data-interactive="true"
              onClick={(e) => {
                e.stopPropagation();
                onClose();
              }}
              className="w-9 h-9 rounded-full bg-white/[0.04] border border-white/[0.08] hover:border-white/20 hover:bg-white/[0.08] text-white/70 hover:text-white flex items-center justify-center transition-colors active:scale-95"
              aria-label="Close 2026 Wrapped"
            >
              <X size={16} />
            </button>
          </div>
        </div>

        {/* Secret Studio Telemetry Easter Egg Drawer (5 taps on YEAR IN SOUND · 2026) */}
        <AnimatePresence>
          {studioModeOpen && insights && (
            <motion.div
              data-interactive="true"
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: "auto" }}
              exit={{ opacity: 0, height: 0 }}
              onClick={(e) => e.stopPropagation()}
              className="mt-3 overflow-hidden"
            >
              <div className="rounded-2xl bg-white/[0.04] border border-sp-green/30 px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-[11px] font-mono">
                <span className="text-sp-green font-bold">
                  🎛️ STUDIO TELEMETRY UNLOCKED
                </span>
                <div className="flex flex-wrap gap-x-4 gap-y-1 text-white/70">
                  <span>RAW_SEC: {insights.totalListeningSeconds.toLocaleString()}s</span>
                  <span>UNIQUE_TRACKS: {insights.uniqueTracksCount}</span>
                  <span>UNIQUE_ARTISTS: {insights.uniqueArtistsCount}</span>
                  <span>REPEAT_RATE: {insights.repeatRatePercent}%</span>
                  <span>ACTIVE_DAYS: {insights.activeDaysCount}</span>
                </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      {/* Main Responsive Content Area */}
      <div
        className="relative z-10 flex-1 w-full max-w-4xl mx-auto px-5 sm:px-8 flex flex-col justify-center overflow-y-auto hide-scrollbar py-4 touch-pan-y"
        style={{ touchAction: "pan-y" }}
      >
        {loading ? (
          <div className="flex flex-col items-center justify-center text-center gap-5 py-12">
            <OrbFallback className="w-44 h-44 opacity-80" />
            <div className="space-y-2">
              <p className="font-mono text-[11px] uppercase tracking-[0.22em] text-sp-green font-bold">
                SYNTHESIZING YOUR 2026
              </p>
              <p className="font-serif text-2xl text-white">
                Gathering your year in frequencies…
              </p>
            </div>
          </div>
        ) : error ? (
          <div
            data-interactive="true"
            className="mx-auto w-full max-w-sm rounded-[24px] bg-white/[0.03] border border-white/[0.08] backdrop-blur-md p-6 text-center space-y-4"
          >
            <p className="font-mono text-[11px] uppercase tracking-[0.18em] text-white/40">
              CONNECTION INTERRUPTED
            </p>
            <h2 className="font-serif text-2xl text-white">
              Could not load your 2026 Wrapped
            </h2>
            <p className="text-xs text-white/50 leading-relaxed">{error}</p>
            <button
              type="button"
              onClick={onRetry}
              className="inline-flex items-center gap-2 px-5 py-2.5 rounded-full bg-sp-green text-black text-xs font-bold hover:bg-sp-green/90 transition-colors"
            >
              <RotateCcw size={13} /> Retry
            </button>
          </div>
        ) : data ? (
          <AnimatePresence mode="wait">
            {/* SLIDE 1 — Intro & Interactive 3D Centerpiece */}
            {activeSlide === 0 && (
              <motion.div
                key="slide-0"
                initial={{ opacity: 0, y: 16 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -12 }}
                transition={{ duration: 0.45, ease: EDITORIAL_EASE }}
                className="flex flex-col items-center text-center"
              >
                <div className="relative flex items-center justify-center my-1 sm:my-2">
                  <div
                    className={`absolute w-72 h-72 rounded-full blur-3xl pointer-events-none transition-opacity duration-500 ${
                      overdriveUnlocked ? "opacity-75" : "opacity-45"
                    }`}
                    style={{
                      background: overdriveUnlocked
                        ? "radial-gradient(circle, rgba(29,185,84,0.34) 0%, rgba(168,85,247,0.28) 50%, transparent 75%)"
                        : "radial-gradient(circle, rgba(29,185,84,0.22) 0%, rgba(168,85,247,0.18) 50%, transparent 75%)",
                    }}
                  />
                  <Suspense
                    fallback={
                      <OrbFallback
                        isPlaying={isPlaying}
                        reducedMotion={reducedMotion}
                        className="w-64 h-64 sm:w-72 sm:h-72"
                      />
                    }
                  >
                    <SonicOrb3D
                      isActive={isOpen && activeSlide === 0}
                      isPlaying={isPlaying}
                      overdrive={overdriveUnlocked}
                      onInteractionChange={handleOrbInteraction}
                      onOverdriveUnlock={handleOverdriveUnlock}
                    />
                  </Suspense>
                </div>

                <span className="font-mono text-[10px] tracking-[0.2em] uppercase text-white/60 px-3 py-1 rounded-full bg-white/[0.04] border border-white/[0.08] mb-4">
                  {overdriveUnlocked
                    ? "⚡ SECRET FREQUENCY UNLOCKED · HYPER-SYNC"
                    : reducedMotion
                      ? "SOULSYNC · 2026 EDITION"
                      : "SPIN ORB FAST FOR SECRET MODE · AUDIO REACTIVE"}
                </span>

                <motion.h1
                  initial={{ opacity: 0, y: 14 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.6, delay: 0.1, ease: EDITORIAL_EASE }}
                  className="font-serif text-4xl sm:text-6xl md:text-7xl font-normal tracking-[-0.02em] text-white leading-[1.05]"
                >
                  2026 in <span className="italic text-sp-green">Sound</span>
                </motion.h1>

                <motion.p
                  initial={{ opacity: 0, y: 10 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.55, delay: 0.2, ease: EDITORIAL_EASE }}
                  className="mt-3 text-sm sm:text-base text-white/55 max-w-md leading-relaxed"
                >
                  {data.hasData
                    ? `Curated for ${user?.name || "you"} — ${totalHoursDisplay} of pure sound, ${data.totalTracksPlayed.toLocaleString()} plays, and your sonic DNA.`
                    : `Welcome, ${user?.name || "listener"}. Press play across SoulSync to start etching your 2026 archive.`}
                </motion.p>
              </motion.div>
            )}

            {/* SLIDE 2 — Time Synced + Deep Listening Insights */}
            {activeSlide === 1 && (
              <motion.div
                key="slide-1"
                initial={{ opacity: 0, y: 18 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -12 }}
                transition={{ duration: 0.45, ease: EDITORIAL_EASE }}
                className="w-full max-w-3xl mx-auto space-y-5"
              >
                <div>
                  <p className="font-mono text-[11px] uppercase tracking-[0.2em] text-sp-green font-bold mb-2">
                    TEMPORAL FOOTPRINT · 2026
                  </p>
                  <div className="flex items-baseline gap-3 sm:gap-4 flex-wrap">
                    <span className="font-serif text-5xl sm:text-7xl tracking-[-0.03em] text-white tabular-nums leading-none">
                      {totalHoursDisplay}
                    </span>
                    <span className="font-serif italic text-xl sm:text-3xl text-white/60 tabular-nums">
                      ({animatedMinutes.toLocaleString()} mins synced)
                    </span>
                  </div>
                  {insights && insights.recentWindowMinutes > 0 && insights.recentWindowMinutes < data.totalMinutes && (
                    <p className="mt-2 font-mono text-[11px] text-white/40">
                      {insights.recentWindowMinutes.toLocaleString()} mins in active 90-day detail log · {totalHoursDisplay} total synced
                    </p>
                  )}
                </div>

                {/* Primary 3-Stat Row matching Profile */}
                <div className="grid grid-cols-3 gap-3 sm:gap-4">
                  <div className="rounded-[22px] bg-white/[0.02] border border-white/[0.06] backdrop-blur-md p-4 sm:p-5">
                    <div className="flex items-center gap-1.5 text-sp-green mb-1.5">
                      <Disc3 size={14} />
                      <span className="font-mono text-[9px] sm:text-[10px] uppercase tracking-[0.16em] text-white/45">
                        Songs Played
                      </span>
                    </div>
                    <p className="font-serif text-2xl sm:text-4xl text-white tabular-nums leading-none">
                      {animatedTracks.toLocaleString()}
                    </p>
                  </div>

                  <div className="rounded-[22px] bg-white/[0.02] border border-white/[0.06] backdrop-blur-md p-4 sm:p-5">
                    <div className="flex items-center gap-1.5 text-red-400 mb-1.5">
                      <Heart size={14} />
                      <span className="font-mono text-[9px] sm:text-[10px] uppercase tracking-[0.16em] text-white/45">
                        Liked Songs
                      </span>
                    </div>
                    <p className="font-serif text-2xl sm:text-4xl text-white tabular-nums leading-none">
                      {animatedLiked.toLocaleString()}
                    </p>
                  </div>

                  <div className="rounded-[22px] bg-gradient-to-br from-sp-green/[0.1] via-white/[0.02] to-transparent border border-sp-green/25 backdrop-blur-md p-4 sm:p-5">
                    <div className="flex items-center gap-1.5 text-sp-green mb-1.5">
                      <Flame size={14} />
                      <span className="font-mono text-[9px] sm:text-[10px] uppercase tracking-[0.16em] text-sp-green font-bold">
                        Best Streak
                      </span>
                    </div>
                    <p className="font-serif text-2xl sm:text-4xl text-white tabular-nums leading-none">
                      {insights?.longestStreakDays || 0}d
                    </p>
                  </div>
                </div>

                {/* Secondary Pure Insights Grid */}
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 sm:gap-4">
                  <div className="rounded-[22px] bg-white/[0.02] border border-white/[0.06] p-4 sm:p-5">
                    <p className="font-mono text-[10px] uppercase tracking-[0.16em] text-white/40 mb-1.5">
                      PEAK MONTH
                    </p>
                    <p className="font-serif text-2xl sm:text-3xl text-white leading-none truncate">
                      {data.peakMonth?.month || "—"}
                    </p>
                    <p className="font-mono text-[11px] text-white/50 mt-2 tabular-nums">
                      {animatedPeakMins.toLocaleString()} mins logged
                    </p>
                  </div>

                  <div className="rounded-[22px] bg-white/[0.02] border border-white/[0.06] p-4 sm:p-5">
                    <p className="font-mono text-[10px] uppercase tracking-[0.16em] text-white/40 mb-1.5">
                      LOUDEST HOUR & DAY
                    </p>
                    <p className="font-serif text-xl sm:text-2xl text-white leading-tight truncate">
                      {insights?.favoriteDay?.day || "—"}
                    </p>
                    <p className="font-mono text-[11px] text-purple-300/80 mt-2 flex items-center gap-1.5">
                      <Clock size={11} />
                      {insights?.peakHour?.label || "—"}
                    </p>
                  </div>

                  <div className="rounded-[22px] bg-white/[0.02] border border-white/[0.06] p-4 sm:p-5">
                    <p className="font-mono text-[10px] uppercase tracking-[0.16em] text-white/40 mb-1.5">
                      MARATHON DAY
                    </p>
                    <p className="font-serif text-2xl sm:text-3xl text-white leading-none truncate">
                      {insights?.marathonDay ? insights.marathonDay.date : "—"}
                    </p>
                    <p className="font-mono text-[11px] text-white/50 mt-2 tabular-nums">
                      {insights?.marathonDay
                        ? `${insights.marathonDay.plays} plays (${insights.marathonDay.minutes}m)`
                        : `${insights?.activeDaysCount || 0} active days`}
                    </p>
                  </div>
                </div>
              </motion.div>
            )}

            {/* SLIDE 3 — Your #1 Track (Tap Cover Easter Egg -> Vinyl Liner Notes!) */}
            {activeSlide === 2 && (
              <motion.div
                key="slide-2"
                initial={{ opacity: 0, y: 18 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -12 }}
                transition={{ duration: 0.45, ease: EDITORIAL_EASE }}
                className="w-full max-w-lg mx-auto text-center flex flex-col items-center"
              >
                <p className="font-mono text-[11px] uppercase tracking-[0.2em] text-sp-green font-bold mb-4">
                  MOST REPLAYED · #01 TRACK
                </p>

                {topTrack ? (
                  <>
                    <div
                      data-interactive="true"
                      onClick={(e) => {
                        e.stopPropagation();
                        setSleeveFlipped((f) => !f);
                      }}
                      className="relative mb-5 cursor-pointer group"
                      style={{ perspective: "1000px" }}
                      title="Tap cover to flip for Liner Notes"
                    >
                      <div
                        className="absolute -inset-6 rounded-3xl blur-3xl opacity-60 pointer-events-none transition-colors duration-700"
                        style={{ backgroundColor: ambientCoverColor }}
                      />
                      <motion.div
                        animate={{ rotateY: sleeveFlipped ? 180 : 0 }}
                        transition={{ duration: 0.6, ease: EDITORIAL_EASE }}
                        style={{ transformStyle: "preserve-3d" }}
                        className="relative w-52 h-52 sm:w-64 sm:h-64"
                      >
                        {/* Front Cover */}
                        <div
                          style={{ backfaceVisibility: "hidden" }}
                          className="absolute inset-0 rounded-2xl overflow-hidden border border-white/15 bg-white/[0.03] shadow-2xl"
                        >
                          <img
                            src={topTrack.coverUrl || FALLBACK_IMG}
                            onError={onImgErr}
                            alt={topTrack.title}
                            className="w-full h-full object-cover"
                          />
                          <span className="absolute bottom-2.5 right-2.5 px-2 py-0.5 rounded-full bg-black/70 backdrop-blur-md border border-white/15 font-mono text-[9px] uppercase tracking-wider text-white/80">
                            TAP TO FLIP
                          </span>
                        </div>

                        {/* Back Cover Easter Egg: Liner Notes */}
                        <div
                          style={{
                            backfaceVisibility: "hidden",
                            transform: "rotateY(180deg)",
                          }}
                          className="absolute inset-0 rounded-2xl border border-sp-green/35 bg-[#0b0b0e] p-5 flex flex-col justify-between text-left shadow-2xl"
                        >
                          <div>
                            <p className="font-mono text-[10px] uppercase tracking-[0.18em] text-sp-green font-bold">
                              💿 LINER NOTES
                            </p>
                            <p className="font-serif text-xl text-white mt-2 leading-snug line-clamp-2">
                              {topTrack.title}
                            </p>
                          </div>
                          <div className="space-y-1.5 font-mono text-[11px] text-white/75">
                            <p>• {topTrack.playCount} total loops logged</p>
                            {insights?.topTrackMinutes ? (
                              <p>• ~{insights.topTrackMinutes.toLocaleString()} mins on this track</p>
                            ) : null}
                            <p>• {topTrackPct}% of your 2026 queue</p>
                          </div>
                          <p className="font-mono text-[9px] uppercase tracking-wider text-white/40">
                            TAP AGAIN TO RETURN
                          </p>
                        </div>
                      </motion.div>
                    </div>

                    <h2 className="font-serif text-3xl sm:text-4xl text-white tracking-[-0.02em] leading-tight line-clamp-2 max-w-md">
                      {topTrack.title}
                    </h2>
                    <p className="text-sm text-white/50 mt-1.5 truncate max-w-xs">
                      {topTrack.artist}
                    </p>

                    <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
                      <span className="font-mono text-[11px] uppercase tracking-[0.16em] text-white/70 px-3 py-1 rounded-full bg-white/[0.04] border border-white/[0.08]">
                        {topTrack.playCount}{" "}
                        {topTrack.playCount === 1 ? "PLAY" : "PLAYS"}
                      </span>
                      {insights?.topTrackMinutes ? (
                        <span className="font-mono text-[11px] uppercase tracking-[0.16em] text-sp-green px-3 py-1 rounded-full bg-sp-green/10 border border-sp-green/25">
                          ~{insights.topTrackMinutes} MINS OBSESSED
                        </span>
                      ) : null}
                    </div>

                    <button
                      type="button"
                      data-interactive="true"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleTrackPlay(topTrack);
                      }}
                      className="mt-6 inline-flex items-center gap-2.5 px-6 py-3 rounded-full bg-sp-green hover:bg-sp-green/90 text-black text-xs sm:text-sm font-bold tracking-tight transition-all active:scale-95 shadow-lg shadow-sp-green/20"
                    >
                      {isTopTrackActive ? (
                        <>
                          <Pause size={15} className="fill-black" />
                          <span>Pause Preview</span>
                          <EqBars />
                        </>
                      ) : (
                        <>
                          <Play size={15} className="fill-black ml-0.5" />
                          <span>Play Preview</span>
                        </>
                      )}
                    </button>
                  </>
                ) : (
                  <div className="rounded-[24px] bg-white/[0.02] border border-white/[0.06] p-8 max-w-sm w-full space-y-2">
                    <p className="font-serif text-2xl text-white">
                      Your #1 slot is open
                    </p>
                    <p className="text-xs text-white/50 leading-relaxed">
                      Play a few songs in SoulSync and your most replayed track
                      of 2026 will anchor here.
                    </p>
                  </div>
                )}
              </motion.div>
            )}

            {/* SLIDE 4 — Top 5 Tracks & Top 5 Artists (Responsive 2-Col on Desktop!) */}
            {activeSlide === 3 && (
              <motion.div
                key="slide-3"
                initial={{ opacity: 0, y: 16 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -12 }}
                transition={{ duration: 0.4, ease: EDITORIAL_EASE }}
                className="w-full max-w-4xl mx-auto space-y-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="font-mono text-[11px] uppercase tracking-[0.2em] text-sp-green font-bold">
                    HEAVY ROTATION · 2026
                  </p>
                  {insights && (
                    <div className="flex flex-wrap items-center gap-2 font-mono text-[10px] text-white/60">
                      <span className="px-2.5 py-0.5 rounded-full bg-white/[0.04] border border-white/[0.08]">
                        {insights.uniqueTracksCount.toLocaleString()} UNIQUE TRACKS
                      </span>
                      <span className="px-2.5 py-0.5 rounded-full bg-white/[0.04] border border-white/[0.08]">
                        {insights.uniqueArtistsCount.toLocaleString()} ARTISTS
                      </span>
                      <span className="px-2.5 py-0.5 rounded-full bg-sp-green/10 border border-sp-green/25 text-sp-green">
                        {insights.repeatRatePercent}% REPLAY RATE
                      </span>
                    </div>
                  )}
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {/* Top 5 Tracks */}
                  <div className="rounded-[22px] bg-white/[0.02] border border-white/[0.06] backdrop-blur-md overflow-hidden">
                    <div className="px-4 py-2.5 border-b border-white/[0.06] flex items-center justify-between">
                      <span className="font-mono text-[10px] uppercase tracking-[0.18em] text-white/50">
                        Top Tracks
                      </span>
                      <span className="font-mono text-[10px] text-white/35">
                        PLAYS
                      </span>
                    </div>
                    {data.topTracks.length === 0 ? (
                      <p className="px-4 py-5 text-xs text-white/40 text-center">
                        No tracks played yet in 2026.
                      </p>
                    ) : (
                      <div className="divide-y divide-white/[0.06]">
                        {data.topTracks.slice(0, 5).map((track, idx) => {
                          const active =
                            currentSong?.id === track.id && isPlaying;
                          return (
                            <motion.button
                              key={track.id || idx}
                              type="button"
                              data-interactive="true"
                              initial={{ opacity: 0, y: 12 }}
                              animate={{ opacity: 1, y: 0 }}
                              transition={{
                                duration: 0.42,
                                delay: idx * 0.055,
                                ease: EDITORIAL_EASE,
                              }}
                              onClick={(e) => {
                                e.stopPropagation();
                                handleTrackPlay(track);
                              }}
                              className="w-full px-4 py-2.5 flex items-center gap-3 hover:bg-white/[0.04] transition-colors text-left"
                            >
                              <span className="font-mono text-[11px] text-white/35 w-5 tabular-nums shrink-0">
                                0{idx + 1}
                              </span>
                              <img
                                src={track.coverUrl || FALLBACK_IMG}
                                onError={onImgErr}
                                alt={track.title}
                                className="w-9 h-9 rounded-lg object-cover shrink-0 bg-white/[0.04]"
                              />
                              <div className="min-w-0 flex-1">
                                <p
                                  className={`text-xs sm:text-sm font-semibold truncate ${
                                    active ? "text-sp-green" : "text-white"
                                  }`}
                                >
                                  {track.title}
                                </p>
                                <p className="text-[11px] text-white/45 truncate">
                                  {track.artist}
                                </p>
                              </div>
                              <span className="font-mono text-[11px] text-white/55 tabular-nums shrink-0">
                                {active ? <EqBars /> : track.playCount}
                              </span>
                            </motion.button>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {/* Top 5 Artists */}
                  <div className="rounded-[22px] bg-white/[0.02] border border-white/[0.06] backdrop-blur-md overflow-hidden">
                    <div className="px-4 py-2.5 border-b border-white/[0.06] flex items-center justify-between">
                      <span className="font-mono text-[10px] uppercase tracking-[0.18em] text-white/50">
                        Top Artists
                      </span>
                      <span className="font-mono text-[10px] text-white/35">
                        ROTATION
                      </span>
                    </div>
                    {data.topArtists.length === 0 ? (
                      <p className="px-4 py-5 text-xs text-white/40 text-center">
                        No artist stats logged yet in 2026.
                      </p>
                    ) : (
                      <div className="divide-y divide-white/[0.06]">
                        {data.topArtists.slice(0, 5).map((artist, idx) => (
                          <motion.div
                            key={`${artist.name}-${idx}`}
                            initial={{ opacity: 0, y: 12 }}
                            animate={{ opacity: 1, y: 0 }}
                            transition={{
                              duration: 0.42,
                              delay: 0.14 + idx * 0.055,
                              ease: EDITORIAL_EASE,
                            }}
                            className="px-4 py-2.5 flex items-center gap-3"
                          >
                            <span className="font-mono text-[11px] text-white/35 w-5 tabular-nums shrink-0">
                              0{idx + 1}
                            </span>
                            <img
                              src={artist.imageUrl || FALLBACK_IMG}
                              onError={onImgErr}
                              alt={artist.name}
                              className="w-9 h-9 rounded-full object-cover shrink-0 bg-white/[0.04] border border-white/10"
                            />
                            <p className="text-xs sm:text-sm font-semibold text-white truncate flex-1">
                              {artist.name}
                            </p>
                            <span className="font-mono text-[11px] text-white/55 tabular-nums shrink-0">
                              {artist.playCount}
                            </span>
                          </motion.div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              </motion.div>
            )}

            {/* SLIDE 5 — Your 2026 Sound DNA + Daily Rhythm + Secret Achievement Badges */}
            {activeSlide === 4 && (
              <motion.div
                key="slide-4"
                initial={{ opacity: 0, y: 18 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -12 }}
                transition={{ duration: 0.45, ease: EDITORIAL_EASE }}
                className="w-full max-w-3xl mx-auto space-y-4"
              >
                <div>
                  <p className="font-mono text-[11px] uppercase tracking-[0.2em] text-sp-green font-bold mb-1.5">
                    SONIC SIGNATURE · 2026 DNA
                  </p>
                  <h2 className="font-serif text-3xl sm:text-4xl text-white tracking-[-0.02em]">
                    Your Sound <span className="italic text-purple-300">DNA</span>
                  </h2>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {/* Top Languages Breakdown */}
                  <div className="rounded-[24px] bg-white/[0.02] border border-white/[0.06] backdrop-blur-md p-5 space-y-4">
                    <p className="font-mono text-[10px] uppercase tracking-[0.18em] text-white/45">
                      LANGUAGE SPECTRUM
                    </p>
                    {data.topLanguages.length === 0 ? (
                      <p className="text-xs text-white/45 leading-relaxed">
                        Language tags will appear automatically as you stream
                        across SoulSync.
                      </p>
                    ) : (
                      <div className="space-y-3.5">
                        {data.topLanguages.slice(0, 3).map((lang, idx) => {
                          const barColors = [
                            "from-sp-green to-emerald-400",
                            "from-purple-500 to-violet-400",
                            "from-indigo-400 to-blue-400",
                          ];
                          return (
                            <div key={lang.language} className="space-y-1.5">
                              <div className="flex items-center justify-between text-xs">
                                <span className="font-semibold text-white">
                                  {lang.language}
                                </span>
                                <span className="font-mono text-white/55 tabular-nums">
                                  {lang.percentage}%
                                </span>
                              </div>
                              <div className="h-2 w-full rounded-full bg-white/[0.04] border border-white/[0.06] overflow-hidden">
                                <motion.div
                                  initial={{ width: 0 }}
                                  animate={{
                                    width: `${Math.max(lang.percentage, 6)}%`,
                                  }}
                                  transition={{
                                    duration: 0.8,
                                    delay: idx * 0.1,
                                    ease: EDITORIAL_EASE,
                                  }}
                                  className={`h-full rounded-full bg-gradient-to-r ${
                                    barColors[idx % barColors.length]
                                  }`}
                                />
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {/* Daily Listening Clock Rhythm */}
                  <div className="rounded-[24px] bg-white/[0.02] border border-white/[0.06] backdrop-blur-md p-5 space-y-3.5">
                    <div className="flex items-center justify-between">
                      <p className="font-mono text-[10px] uppercase tracking-[0.18em] text-white/45 flex items-center gap-1.5">
                        <Radio size={12} className="text-purple-400" />
                        CLOCK RHYTHM
                      </p>
                      <span className="font-mono text-[10px] text-white/40">
                        {insights?.peakHour?.label || ""}
                      </span>
                    </div>
                    {insights?.timeOfDayBreakdown?.length ? (
                      <div className="grid grid-cols-4 gap-2 pt-1">
                        {insights.timeOfDayBreakdown.map((slot) => (
                          <div
                            key={slot.period}
                            className="rounded-xl bg-white/[0.025] border border-white/[0.05] p-2.5 text-center flex flex-col justify-between"
                          >
                            <div className="h-14 flex items-end justify-center mb-2">
                              <motion.div
                                initial={{ height: 4 }}
                                animate={{
                                  height: `${Math.max(12, Math.min(56, slot.percentage * 1.15))}%`,
                                }}
                                transition={{ duration: 0.7, ease: EDITORIAL_EASE }}
                                className={`w-3.5 rounded-full ${
                                  slot.period === "After Dark"
                                    ? "bg-purple-400"
                                    : slot.period === "Evening"
                                      ? "bg-sp-green"
                                      : "bg-white/60"
                                }`}
                              />
                            </div>
                            <p className="font-mono text-xs text-white font-semibold tabular-nums">
                              {slot.percentage}%
                            </p>
                            <p className="text-[10px] text-white/40 truncate mt-0.5">
                              {slot.period}
                            </p>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <p className="text-xs text-white/45">
                        Daily rhythm populates as you stream.
                      </p>
                    )}
                  </div>
                </div>

                {/* Listening Persona Badge */}
                <div className="relative rounded-[24px] bg-gradient-to-r from-sp-green/[0.1] via-white/[0.02] to-purple-500/[0.1] border border-sp-green/20 backdrop-blur-md p-5 overflow-hidden">
                  <div className="flex items-center gap-2 mb-1.5">
                    <Sparkles size={13} className="text-sp-green" />
                    <span className="font-mono text-[10px] uppercase tracking-[0.2em] text-sp-green font-bold">
                      2026 LISTENING PERSONA
                    </span>
                  </div>
                  <h3 className="font-serif text-2xl sm:text-3xl text-white tracking-[-0.01em]">
                    {data.listeningPersona.title}
                  </h3>
                  <p className="mt-1.5 text-xs sm:text-sm text-white/55 leading-relaxed">
                    {data.listeningPersona.description}
                  </p>
                </div>

                {/* Interactive Achievement Easter Egg Badges */}
                {insights?.achievements && insights.achievements.length > 0 && (
                  <div data-interactive="true" className="space-y-2">
                    <div className="flex flex-wrap gap-2">
                      {insights.achievements.map((ach) => {
                        const isOpenAch = activeBadgeId === ach.id;
                        return (
                          <button
                            key={ach.id}
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setActiveBadgeId(isOpenAch ? null : ach.id);
                            }}
                            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold transition-all border ${
                              isOpenAch
                                ? "bg-sp-green/20 border-sp-green/45 text-sp-green"
                                : "bg-white/[0.04] border-white/[0.08] text-white/75 hover:border-white/25"
                            }`}
                          >
                            <span>{ach.icon}</span>
                            <span>{ach.title}</span>
                          </button>
                        );
                      })}
                    </div>
                    {activeBadgeId && (
                      <p className="font-mono text-[11px] text-sp-green/90 px-1">
                        {
                          insights.achievements.find((a) => a.id === activeBadgeId)
                            ?.detail
                        }
                      </p>
                    )}
                  </div>
                )}
              </motion.div>
            )}

            {/* SLIDE 6 — Shareable 2026 Receipt / Summary Card */}
            {activeSlide === 5 && (
              <motion.div
                key="slide-5"
                initial={{ opacity: 0, y: 18 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -12 }}
                transition={{ duration: 0.45, ease: EDITORIAL_EASE }}
                className="w-full max-w-md mx-auto space-y-4"
              >
                {/* SoulSync Native Dark Receipt Card (Tap header/barcode to stamp!) */}
                <div
                  data-interactive="true"
                  onClick={(e) => {
                    e.stopPropagation();
                    setReceiptStamped((s) => !s);
                    if (!receiptStamped) fireConfettiBurst(reducedMotion);
                  }}
                  title="Tap receipt to stamp!"
                  className="relative rounded-[28px] bg-gradient-to-br from-white/[0.04] via-white/[0.02] to-purple-500/[0.06] border border-white/[0.08] backdrop-blur-xl p-5 sm:p-6 shadow-2xl overflow-hidden cursor-pointer"
                >
                  <div
                    className="pointer-events-none absolute -top-16 -right-16 w-48 h-48 rounded-full blur-3xl opacity-35"
                    style={{
                      background:
                        "radial-gradient(circle, rgba(29,185,84,0.35), rgba(168,85,247,0.22), transparent 70%)",
                    }}
                  />

                  {receiptStamped && (
                    <motion.div
                      initial={{ scale: 1.4, opacity: 0, rotate: -14 }}
                      animate={{ scale: 1, opacity: 1, rotate: -8 }}
                      className="absolute top-12 right-5 z-20 px-3 py-1 rounded-lg border-2 border-sp-green/70 bg-sp-green/15 font-mono text-[10px] font-bold tracking-[0.2em] text-sp-green uppercase pointer-events-none"
                    >
                      {data.totalMinutes >= 30000
                        ? "500H+ CERTIFIED"
                        : "VERIFIED 2026"}
                    </motion.div>
                  )}

                  <div className="flex items-center justify-between pb-3 border-b border-white/[0.06]">
                    <span className="font-mono text-[10px] tracking-[0.2em] uppercase text-white/50">
                      SOULSYNC // 2026
                    </span>
                    <span className="font-mono text-[10px] tracking-[0.14em] uppercase text-white/35 truncate max-w-[140px]">
                      {user?.username ? `@${user.username}` : user?.name || "ARCHIVE"}
                    </span>
                  </div>

                  <div className="py-4 flex items-center justify-between gap-3">
                    <div>
                      <h2 className="font-serif text-3xl text-white leading-none">
                        2026 Wrapped
                      </h2>
                      <p className="font-mono text-[10px] uppercase tracking-[0.16em] text-sp-green font-bold mt-2">
                        {data.listeningPersona.title}
                      </p>
                    </div>
                    {topTrack?.coverUrl && (
                      <img
                        src={topTrack.coverUrl}
                        onError={onImgErr}
                        alt={topTrack.title}
                        className="w-12 h-12 rounded-xl object-cover border border-white/10 shrink-0"
                      />
                    )}
                  </div>

                  <div className="grid grid-cols-2 gap-2.5 py-2">
                    <div className="rounded-2xl bg-black/50 border border-white/[0.06] p-3">
                      <p className="font-mono text-[9px] uppercase tracking-[0.16em] text-white/40">
                        LISTEN TIME
                      </p>
                      <p className="font-serif text-2xl text-white mt-1 tabular-nums">
                        {totalHoursDisplay}
                      </p>
                    </div>
                    <div className="rounded-2xl bg-black/50 border border-white/[0.06] p-3">
                      <p className="font-mono text-[9px] uppercase tracking-[0.16em] text-white/40">
                        PEAK MONTH
                      </p>
                      <p className="font-serif text-2xl text-white mt-1 truncate">
                        {data.peakMonth?.month || "—"}
                      </p>
                    </div>
                    <div className="rounded-2xl bg-black/50 border border-white/[0.06] p-3">
                      <p className="font-mono text-[9px] uppercase tracking-[0.16em] text-white/40">
                        #1 TRACK
                      </p>
                      <p className="text-xs font-semibold text-white mt-1.5 truncate">
                        {topTrack?.title || "—"}
                      </p>
                    </div>
                    <div className="rounded-2xl bg-black/50 border border-white/[0.06] p-3">
                      <p className="font-mono text-[9px] uppercase tracking-[0.16em] text-white/40">
                        #1 ARTIST
                      </p>
                      <p className="text-xs font-semibold text-white mt-1.5 truncate">
                        {data.topArtists[0]?.name || "—"}
                      </p>
                    </div>
                  </div>

                  {/* Receipt Barcode & Footer */}
                  <div className="mt-3 pt-3 border-t border-dashed border-white/10 space-y-2.5">
                    <div className="flex items-center justify-between font-mono text-[9px] uppercase tracking-[0.16em] text-white/45">
                      <span>
                        {data.totalTracksPlayed.toLocaleString()} PLAYS · {insights?.likedSongsCount ?? 0} LIKED
                      </span>
                      <span>
                        {data.topLanguages[0]
                          ? `${data.topLanguages[0].language} · ${data.topLanguages[0].percentage}%`
                          : "TAP TO STAMP"}
                      </span>
                    </div>
                    {/* Decorative Receipt Barcode */}
                    <div className="flex items-center gap-[2px] h-5 opacity-30 justify-center">
                      {[2, 1, 3, 1, 2, 4, 1, 1, 3, 2, 1, 2, 3, 1, 4, 1, 2, 1, 3, 2, 1, 2, 1, 3].map(
                        (w, idx) => (
                          <span
                            key={idx}
                            className="h-full bg-white rounded-[0.5px]"
                            style={{ width: `${w * 1.5}px` }}
                          />
                        ),
                      )}
                    </div>
                  </div>
                </div>

                {/* Save & Share Actions */}
                <div data-interactive="true" className="grid grid-cols-2 gap-3">
                  <button
                    type="button"
                    disabled={savingImg}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleSaveImage();
                    }}
                    className="flex items-center justify-center gap-2 px-4 py-3 rounded-full bg-sp-green hover:bg-sp-green/90 text-black text-xs sm:text-sm font-bold transition-all active:scale-95 disabled:opacity-60 shadow-lg shadow-sp-green/20"
                  >
                    {savedImg ? <Check size={15} /> : <Download size={15} />}
                    <span>
                      {savingImg
                        ? "Rendering…"
                        : savedImg
                          ? "Saved"
                          : "Save Image"}
                    </span>
                  </button>

                  <button
                    type="button"
                    disabled={sharing}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleShare();
                    }}
                    className="flex items-center justify-center gap-2 px-4 py-3 rounded-full bg-white/[0.05] hover:bg-white/[0.1] border border-white/[0.1] text-white text-xs sm:text-sm font-bold transition-all active:scale-95 disabled:opacity-60"
                  >
                    <Share2 size={15} />
                    <span>{sharing ? "Sharing…" : "Share"}</span>
                  </button>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        ) : null}
      </div>

      {/* Bottom Navigation & Hint Bar (works cleanly on mobile & desktop) */}
      <div
        data-interactive="true"
        className="relative z-20 w-full max-w-4xl mx-auto px-4 sm:px-8 pt-1 pb-1 flex items-center justify-between gap-3"
      >
        <button
          type="button"
          disabled={activeSlide === 0}
          onClick={(e) => {
            e.stopPropagation();
            goPrev();
          }}
          className="inline-flex items-center gap-1 px-3 py-1.5 rounded-full bg-white/[0.05] hover:bg-white/[0.1] border border-white/[0.08] text-white/75 hover:text-white disabled:opacity-25 font-mono text-[10px] tracking-[0.14em] uppercase transition-all active:scale-95"
          aria-label="Previous slide"
        >
          <ChevronLeft size={13} />
          <span>Back</span>
        </button>

        <span className="font-mono text-[10px] tracking-[0.16em] uppercase text-white/40 text-center">
          0{activeSlide + 1} / 0{TOTAL_SLIDES}
          <span className="hidden sm:inline">
            {" · "}
            {activeSlide < TOTAL_SLIDES - 1
              ? "TAP SIDES · HOLD TO PAUSE"
              : "TAP RECEIPT TO STAMP"}
          </span>
        </span>

        <button
          type="button"
          disabled={activeSlide === TOTAL_SLIDES - 1}
          onClick={(e) => {
            e.stopPropagation();
            goNext();
          }}
          className="inline-flex items-center gap-1 px-3 py-1.5 rounded-full bg-white/[0.05] hover:bg-white/[0.1] border border-white/[0.08] text-white/75 hover:text-white disabled:opacity-25 font-mono text-[10px] tracking-[0.14em] uppercase transition-all active:scale-95"
          aria-label="Next slide"
        >
          <span>Next</span>
          <ChevronRight size={13} />
        </button>
      </div>
    </div>
  );

  return createPortal(modalContent, document.body);
}
