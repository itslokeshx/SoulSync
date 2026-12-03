import { Suspense, lazy, useEffect } from "react";
import { Routes, Route, Navigate, useNavigate } from "react-router-dom";
import { Capacitor } from "@capacitor/core";
import { ProtectedRoute, OnboardingGate } from "./auth/ProtectedRoute";
import { useNetwork } from "./providers/NetworkProvider";
import { getOfflineSongs } from "./utils/offlineDB";
import { useOfflineStore } from "./store/offlineStore";

import { AppLayout } from "./components/layout/AppLayout";
import HomePage from "./pages/HomePage";
import { PlayerProvider } from "./providers/PlayerProvider";
import { AnalyticsTracker } from "./components/analytics/AnalyticsTracker";

const LoginPage = lazy(() => import("./pages/LoginPage"));
const OnboardingPage = lazy(() => import("./pages/OnboardingPage"));
const ArtistPage = lazy(() =>
  import("./pages/ArtistPage").then((m) => ({ default: m.ArtistPage })),
);
const AlbumPage = lazy(() =>
  import("./pages/AlbumPage").then((m) => ({ default: m.AlbumPage })),
);
const LikedPage = lazy(() =>
  import("./pages/LikedPage").then((m) => ({ default: m.LikedPage })),
);
const SearchPage = lazy(() =>
  import("./pages/SearchPage").then((m) => ({ default: m.SearchPage })),
);
const LibraryPage = lazy(() => import("./pages/LibraryPage"));
const ProfilePage = lazy(() => import("./pages/ProfilePage"));
const PlaylistPage = lazy(() => import("./pages/PlaylistPage"));
const DownloadsPage = lazy(() => import("./pages/DownloadsPage"));
const SoulLinkPage = lazy(() => import("./pages/SoulLinkPage"));
const ImportPage = lazy(() => import("./pages/ImportPage"));
const SongSharePage = lazy(() => import("./pages/SongSharePage"));
const AdminPanel = lazy(() => import("./pages/AdminPanel"));
const AboutPage = lazy(() => import("./pages/AboutPage"));

export default function App() {
  useEffect(() => {
    let active = true;

    const syncOfflineDownloads = async () => {
      try {
        const songs = await getOfflineSongs();
        if (!active) return;
        const store = useOfflineStore.getState();

        // Merge state: Keep existing Zustand data if it exists (for fileSize, etc)
        const hydrated = songs.map((s) => {
          const existing = store.downloads.find((d) => d.songId === s.id);
          return {
            songId: s.id,
            title: s.name,
            artist: s.artist,
            albumArt: s.albumArt,
            duration: s.duration,
            filePath: existing?.filePath || s.downloadUrl?.[0]?.url || "",
            downloadedAt: s.savedAt,
            fileSize: existing?.fileSize || s.fileSize || 0,
            playlistName: s.playlistName,
            songData: existing?.songData || s,
          };
        });

        store.updateDownloadsOrder(hydrated);
      } catch (err) {
        console.warn("[OfflineDB] Failed to sync downloads:", err);
      }
    };

    if (useOfflineStore.persist.hasHydrated()) {
      void syncOfflineDownloads();
      return () => {
        active = false;
      };
    }

    const unsub = useOfflineStore.persist.onFinishHydration(() => {
      void syncOfflineDownloads();
    });

    return () => {
      active = false;
      unsub();
    };
  }, []);

  return (
    <>
      <PlayerProvider>
        <AppRouter />
      </PlayerProvider>
    </>
  );
}

function AppRouter() {
  const { isOnline } = useNetwork();
  const navigate = useNavigate();

  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;

    const openPushTarget = (rawRoute?: string | null) => {
      const target = rawRoute?.trim();
      if (!target) return;
      if (/^https?:\/\//i.test(target)) {
        import("./components/UpdatePopup")
          .then(({ openUpdateLink }) => openUpdateLink(target))
          .catch(() => {
            window.open(target, "_blank", "noopener,noreferrer");
          });
        return;
      }
      navigate(target.startsWith("/") ? target : `/${target}`);
    };

    const handlePushNavigate = (e: Event) => {
      openPushTarget((e as CustomEvent<{ route?: string }>).detail?.route);
    };

    window.addEventListener("soulsync:push_navigate", handlePushNavigate);

    import("./capacitor/pushAnnouncements")
      .then(({ consumePendingPushRoute }) => {
        openPushTarget(consumePendingPushRoute());
      })
      .catch(() => {});

    return () => {
      window.removeEventListener("soulsync:push_navigate", handlePushNavigate);
    };
  }, [navigate]);

  return (
    <>
      <AnalyticsTracker />
      <Suspense fallback={null}>
        <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route path="/onboarding" element={<OnboardingPage />} />
      <Route path="/panel-m8u3p9" element={<AdminPanel />} />

      <Route path="/" element={<OnboardingGate><AppLayout /></OnboardingGate>}>
        {/* These work ALWAYS — online or offline */}
        <Route index element={<HomePage />} />
        <Route path="downloads" element={<DownloadsPage />} />
        <Route path="library" element={<LibraryPage />} />
        <Route path="liked" element={<LikedPage />} />
        <Route path="artist/:id" element={<ArtistPage />} />
        <Route path="album/:id" element={<AlbumPage />} />
        <Route path="playlist/:slug/:id" element={<PlaylistPage />} />
        <Route path="playlist/:id" element={<PlaylistPage />} />
        <Route path="song/:slug/:id" element={<SongSharePage />} />
        <Route path="song/:id" element={<SongSharePage />} />
        <Route
          path="soullink"
          element={
            <ProtectedRoute>
              <SoulLinkPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="import"
          element={
            <ProtectedRoute>
              <ImportPage />
            </ProtectedRoute>
          }
        />

        {/* Online only — redirect to downloads if offline */}
        <Route
          path="search"
          element={
            isOnline ? <SearchPage /> : <Navigate to="/downloads" replace />
          }
        />

        <Route path="profile" element={<ProfilePage />} />
        <Route path="about" element={<AboutPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
      </Suspense>
  </>
  );
}
