# SoulSync

Free, open-source music streaming platform with natural-language search, AI-generated playlists, real-time shared listening rooms, 2026 Wrapped analytics, offline downloads, and cross-platform Android, Desktop (Windows/Linux), and Web clients.

[![Stars](https://img.shields.io/github/stars/itslokeshx/SoulSync)](https://github.com/itslokeshx/SoulSync/stargazers)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](https://github.com/itslokeshx/SoulSync/blob/main/LICENSE)
[![Live Demo](https://img.shields.io/badge/demo-live-blue)](https://soul-sync-beta.vercel.app)
[![Version](https://img.shields.io/badge/version-5.2.0-1db954)](https://github.com/itslokeshx/SoulSync/releases)

[Live Demo](https://soul-sync-beta.vercel.app) · [Report a Bug](https://github.com/itslokeshx/SoulSync/issues) · [Request a Feature](https://github.com/itslokeshx/SoulSync/issues)

---

## Overview

SoulSync is a full-stack music streaming platform engineered as an ad-free, subscription-free alternative to commercial streaming services. It runs on a React + Vite frontend packaged for **Web (Vercel)**, **Android (Capacitor 8.1 APK with Capgo OTA live updates)**, and **Desktop (Electron 35 for Windows `.exe` and Debian/Ubuntu `.deb`)**, backed by a Node.js / Express / Socket.io API deployed on Render with MongoDB Atlas and Upstash Redis.

---

## Downloads & Access

| Platform                             | Download Link                                                                                            | Requirement              |
| :----------------------------------- | :------------------------------------------------------------------------------------------------------- | :----------------------- |
| **Web Application**                  | [soul-sync-beta.vercel.app](https://soul-sync-beta.vercel.app)                                           | Modern Browser           |
| **Android Client (OTA-enabled)**     | [SoulSync_5.2.0.apk](https://sourceforge.net/projects/soulsync/files/v5.2.0/SoulSync_5.2.0.apk/download) | Android 7.0+ (API 24+)   |
| **Windows Desktop(unstable)**        | [SoulSync_5.2.0.exe](https://sourceforge.net/projects/soulsync/files/v5.2.0/SoulSync_5.2.0.exe/download) | Windows 10/11 (64-bit)   |
| **Linux (Debian/Ubuntu)-(unstable)** | [SoulSync_5.2.0.deb](https://sourceforge.net/projects/soulsync/files/v5.2.0/SoulSync_5.2.0.deb/download) | Debian / Ubuntu (x86_64) |

---

## Core Capabilities

### 1. Intent-Aware, Language-Accurate Search Engine

- **Natural-Language Intent Parsing (`searchEnhancer.ts`, `entityDictionary.ts`)**: Classifies queries into `specific_song`, `artist_songs`, `movie_songs`, `director_songs`, `actor_songs`, `mood_playlist`, `genre_songs`, `era_songs`, `language_top`, and `bgm_search`. Resolves director/composer/movie graphs (e.g., _Christopher Nolan_ → _Oppenheimer_, _Interstellar_, _Hans Zimmer_, _Ludwig Goransson_; _Lokesh Kanagaraj_ → _Coolie_, _Leo_, _Vikram_, _Anirudh_).
- **Explicit Language Isolation & Global Coverage**: Explicit query languages (`"english songs"`, `"english sad songs"`, `"90s english"`, `"tamil love songs"`, `"punjabi hits"`, `"kpop"`, `"rock"`, `"hip hop"`) override onboarding profile preferences, pull from `MOOD_QUERIES_BY_LANG` / `LANGUAGE_TOP_SEEDS` / `GENRE_ANCHOR_QUERIES`, and filter out off-language leakage.
- **Title-First Ranking & Compilation Gating (`searchRanker.ts`, `scoringUtils.ts`)**: Exact normalized song titles (`+180`) outrank unrelated compilation album hits (`titleMatchScore === 0`, penalized `-220`), backed by upstream search-rank tiebreakers, canonical `KNOWN_SONG_IDS` pin injection (bypassing cloud-host geo-filtering), canonical variant deduplication (`(From "...")`, swapped artist order, `- Language`), and spam/cover/tribute artist filtering (`isSpamOrLabelArtist`).
- **Safe Typo Correction & CTR Learning**: Word-boundary phonetic maps + Damerau-Levenshtein matching guarded by `SAFE_MUSIC_WORDS` (preventing false rewrites like `"english"` → `"eilish"` or `"arabian"` → `"arabic kuthuian"`), combined with live click telemetry (`POST /api/search/click`).

### 2. High-Throughput Music Provider & SWR Dashboard

- **In-House Decryption & Catalog Persistence (`jiosaavn.ts`, `SongCatalog`)**: Direct JioSaavn API calls with DES-ECB encrypted media URL decryption (`node-forge`), circuit-broken wrapper fallbacks, strict HTTP timeouts (`AbortController`), and fire-and-forget writes into MongoDB `SongCatalog` (text-indexed across `name`, `primaryArtists`, `album`).
- **Sub-Second Dashboard (`dashboardEngine.ts`, `useDashboard.ts`)**: Two-layer caching — persisted client SWR `localStorage` cache (`0ms` revisit render) + single-flight coalesced L1 memory & Upstash Redis caching (`cache.ts`, `redis.ts`), with `getTopCatalogSongsByLanguages` / `SongCatalog` fallbacks if upstream providers stall.

### 3. Resilient 180-Day Sliding Auth (`auth.ts`, `AuthContext.tsx`, `backend.ts`)

- **Cross-Platform Auth**: Google OAuth 2.0 on Web, Chrome Custom Tab deep-link flow (`soulsync://auth-callback?token=...`) on Android APK, and email/username + bcrypt credentials with Zod validation and password reset (Resend / SMTP).
- **Zero-Race Dual Storage & Rolling Renewal**: Tokens are dual-persisted to both `localStorage` (`auth_token_web`) and Android `@capacitor/preferences` (`auth_token`). Axios request interceptors await `ensureTokenLoaded()` before firing frame-1 calls, retry once if a token hydrates concurrently, verify via single-flight `/api/auth/me` before clearing sessions (never logging out on offline/5xx timeouts or Render cold boots), and silently renew 180-day JWTs older than `24h` (`GET /api/auth/me` & `POST /api/auth/refresh`).

### 4. Personalization, Mixes, AI Playlists & Importer

- **Behavioral Taste Engine (`tasteEngine.ts`, `recommendationEngine.ts`, `upNextEngine.ts`)**: Tracks `RecommendationEvent` signals (play completion, replay, like, skip), `SongCooccurrence`, `ArtistRelation`, and `BucketEngagement` to power personalized feeds, Radio/Up-Next autoplay, and Daily Mixes (`dailyMixService.ts`, `mixEngine.ts`).
- **AI Generator & Multi-Platform Import**: Open-weight LLMs via Groq Cloud SDK (`groq.ts`) with automatic multi-key rotation, plus playlist importing from Spotify, Apple Music, YouTube Music, or plain text (`importers/`).

### 5. SoulLink — Real-Time Shared Listening Rooms

- **Synchronized WebSocket Rooms (`socket/`, `duo/`)**: 6-character room codes backed by `DuoSession` models, Socket.io 4.8 live sync for play/pause/seek/track/queue state, in-room chat, heartbeat monitoring, and automatic memory/timer cleanup on disconnect or shutdown.

### 6. Profile Stats & 2026 Wrapped (`wrappedService.ts`, `WrappedModal.tsx`)

- **Persistent Tracking + Historical Recovery**: Tracks permanent `ListeningHistory` plays alongside cumulative `User.totalListeningTime` and `User.totalSongsPlayed`. Older accounts whose legacy 90-day TTL expired are automatically reconciled from deduplicated `RecommendationEvent`, `UserTasteProfile`, `SongCatalog` / live JioSaavn hydration, and `likedSongs`.
- **Interactive Story Deck**: 6-slide responsive Wrapped experience featuring a lazy-loaded Three.js `SonicOrb3D` centerpiece, listening persona classification, peak month/hour/day/streak insights, achievements, vinyl liner notes, and downloadable/shareable Wrapped receipts.

### 7. Offline Downloads, Desktop Builds, Push & Silent OTA Updates

- **Native Android & Desktop**: Local offline audio caching via Capacitor Filesystem (`offlineStore.ts`) / Electron shell (`electron/main.cjs`), native lock-screen media controls, FCM push announcements (`firebaseAdmin.ts`), and self-hosted `@capgo/capacitor-updater` OTA live updates (`POST /api/app/update`).

---

## System Architecture

```
┌───────────────────────────┐   ┌───────────────────────────┐   ┌───────────────────────────┐
│     Web Client (Vercel)   │   │   Android APK (Capacitor) │   │  Desktop (Electron 35)    │
│  React 18.3 + Zustand 5   │   │  Capgo OTA + Preferences  │   │  Windows (.exe) & .deb    │
└─────────────┬─────────────┘   └─────────────┬─────────────┘   └─────────────┬─────────────┘
              │                               │                               │
              └───────────────────────────────┼───────────────────────────────┘
                                              │ REST (Axios + Bearer/Cookie) + Socket.io 4.8
                                              ▼
                       ┌──────────────────────────────────────────────┐
                       │       Express 4 + Node.js API (Render)       │
                       │  Compression · Helmet · CORS · Rate Limiter  │
                       ├──────────────────────────────────────────────┤
                       │ • Search Engine (NL Parser, Ranker, Catalog) │
                       │ • Auth Engine (180d Sliding JWT, OAuth 2.0)  │
                       │ • Dashboard / Recs / Mixes / UpNext / Radio  │
                       │ • Wrapped 2026 & Event Recovery Pipeline     │
                       │ • Groq AI Generator & Playlist Importers     │
                       │ • SoulLink Socket.io Room State Manager      │
                       │ • Self-Hosted OTA Update Manifest (/api/app) │
                       └───┬──────────────┬──────────────┬────────┬───┘
                           │              │              │        │
            ┌──────────────▼──┐   ┌───────▼──────┐  ┌────▼─────┐ ┌▼────────────┐
            │  MongoDB Atlas  │   │ Upstash Redis│  │JioSaavn  │ │ Groq Cloud  │
            │(Catalog, Users, │   │+ L1 Cache &  │  │Direct +  │ │ SDK (LLM) & │
            │ History, Events)│   │ SingleFlight │  │Wrappers  │ │ Firebase FCM│
            └─────────────────┘   └──────────────┘  └──────────┘ └─────────────┘
```

### Key Runtime Flows

#### A. Search Flow (`GET /api/search` & `/api/search/suggestions`)

1. `frontend/src/hooks/useSearch.ts` debounces input (`280ms` full search, `150ms` suggestions), cancels stale requests with `AbortController`, and forwards the user's primary language preference (`lang`).
2. `parseQuery()` runs `correctTypoEnhanced` (guarded by `SAFE_MUSIC_WORDS`) and classifies intent + entities (`language`, `mood`, `genre`, `director`, `actor`, `movie`, `yearRange`). Explicit query language/international artists override background user profile language.
3. Backend fires parallel single-flight queries: pinned `KNOWN_SONG_IDS` (`fetchSongsByIds`), `SongCatalog` (`$text` prioritized by `name`/`primaryArtists` before `album`), `getTopCatalogSongsByLanguages` (for language charts), JioSaavn direct/wrapper search (`searchSongsHybrid` + semantic expansions), and artist/album lookups.
4. `dedupSongs` collapses duplicate soundtrack/language variants, `rankSongs` scores title dominance + intent alignment + off-topic gating (`-220`) + strict language enforcement + CTR telemetry, and `routes/search.ts` extracts top artists **after** song ranking.

#### B. Auth & Session Persistence Flow

1. Login/Register/OAuth issues a **180-day** JWT returned both as an `httpOnly` `SameSite=None` cookie (`saavn_token`) and in JSON (`token`).
2. Frontend stores `token` redundantly in `localStorage` (frame-0 synchronous read) and Capacitor `Preferences` on native Android.
3. Every outgoing Axios request awaits `ensureTokenLoaded()` before dispatching. Any `401` retries once if tokens updated mid-flight, otherwise verifies session validity via single-flight `/api/auth/me` — clearing local session state only on confirmed auth failure (`401`/`404`/`tokenInvalid: true`), never on offline state or upstream cold-start timeouts.
4. `GET /api/auth/me` automatically issues a sliding renewal token/cookie whenever the active token is `>= 24h` old (or cookie-only).

#### C. Listening History, Stats & 2026 Wrapped Flow

1. `PlayerProvider.tsx` logs completed plays to `POST /api/user/history`, inserting a permanent `ListeningHistory` record, incrementing `User.totalListeningTime` and `User.totalSongsPlayed`, updating `SongCooccurrence` / `UserTasteProfile`, emitting `RecommendationEvent` (`song_finished`), and busting `dashboard` / `wrapped:v3:2026` Redis caches.
2. `GET /api/user/stats` and `GET /api/user/wrapped/2026` serve `ListeningHistory` metrics directly and seamlessly recover missing historical counts/tracks/artists/months from `RecommendationEvent`, `UserTasteProfile`, `SongCatalog`, and `likedSongs` whenever historical logs are absent.

#### D. Android APK OTA Update Flow

1. Base APKs (`>= v5.2.0`) launch `@capgo/capacitor-updater` with `autoUpdate: true` targeting `POST /api/app/update`.
2. Backend reads `LATEST_WEB_VERSION` or root `version.json`, compares semver against the client's `version_name`/`version_build`, and responds with `{ version, url: "https://github.com/itslokeshx/SoulSync/releases/download/v<version>/dist.zip" }` whenever a newer release exists.
3. Client downloads `dist.zip` silently and calls `CapacitorUpdater.notifyAppReady()` on mount so rollbacks trigger automatically if a bundle fails to boot.

---

## REST API Surface

| Module                     | Route Prefix                                                    | Primary Operations                                                                                                                          |
| :------------------------- | :-------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------ |
| **Health**                 | `/health`                                                       | Service readiness, MongoDB connection state, music provider health (bypasses rate limit)                                                    |
| **Authentication**         | `/api/auth`                                                     | Email/username login & register, Google OAuth 2.0 + `/google/native` callback, password reset, `/me` sliding renewal, `/refresh`, `/logout` |
| **Search**                 | `/api/search`                                                   | NL-parsed unified search, `/smart`, `/suggestions`, `/related`, `/stream-url`, `/song`, `/artist`, `/album`, `/click` & `/telemetry`        |
| **Dashboard**              | `/api/dashboard`                                                | Personalized Home feed & `/guest` cold-boot feed with L1/Redis + SWR alignment                                                              |
| **Recommendations**        | `/api/recommendations`                                          | Personalized track feed, infinite scroll, Up-Next queue generation                                                                          |
| **Mixes & Radio**          | `/api/mixes`, `/api/daily-mix`, `/api/radio`                    | Personalized mood/artist mixes, Daily Mixes, station seed radio                                                                             |
| **AI & Importer**          | `/api/ai`, `/api/import`                                        | Groq LLM prompt-to-playlist, Spotify/Apple Music/YT Music/text importers                                                                    |
| **Playlists & Lossless**   | `/api/playlists`, `/api/lossless`                               | Playlist CRUD, track ordering, sharing links, lossless stream lookup                                                                        |
| **SoulLink Sessions**      | `/api/session`                                                  | Duo listening room creation, joining, status sync                                                                                           |
| **User Profile & Wrapped** | `/api/user`                                                     | Preferences, `/history` logging & pagination, `/liked`, `/followed-artists`, `/stats`, `/wrapped/2026`                                      |
| **Updates & Engagement**   | `/api/app`, `/api/announcements`, `/api/feedback`, `/api/admin` | Capgo OTA `/update`, in-app announcements + FCM registration, user feedback, admin console                                                  |

---

## Technology Stack

| Layer                | Technologies                                                                                                                                                                               |
| :------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Frontend**         | React 18.3, TypeScript 5.7, Vite 6.1, Tailwind CSS 3.4, Zustand 5, React Query 5, Framer Motion 12, Three.js, Lucide Icons, `use-debounce`                                                 |
| **Mobile & Desktop** | Capacitor 8.1 (`@capacitor/preferences`, `filesystem`, `browser`, `app`, `network`, `local-notifications`), `@capgo/capacitor-updater`, Firebase Messaging, Electron 35 + electron-builder |
| **Backend**          | Node.js 18+, Express 4.21, Socket.io 4.8, TypeScript 5.7, Compression, Helmet, CORS, Zod 3, Winston                                                                                        |
| **Data & Caching**   | MongoDB / Mongoose 8.9, Upstash Redis (`redis.ts`) + in-process L1/Single-Flight coalescing (`cache.ts`), `node-forge`                                                                     |
| **AI & Auth**        | Groq Cloud SDK (multi-key failover), Google Auth Library, JWT (`jsonwebtoken`), `bcryptjs`, `firebase-admin`, Nodemailer / Resend                                                          |
| **Hosting**          | Vercel (Web), Render (Backend), MongoDB Atlas (Database), Upstash (Redis), GitHub Releases / SourceForge (Binaries & OTA `dist.zip`)                                                       |

---

## Repository Structure

```
SoulSync/
├── version.json                  # Release version & APK/EXE/DEB download manifest
├── package.json                  # Root concurrently dev & workspace scripts
├── backend/
│   ├── scripts/                  # Provider verification & benchmark utilities
│   └── src/
│       ├── index.ts              # Express app, middleware, /health, Socket.io, graceful shutdown
│       ├── data/                 # Entity & artist relationship graphs, phonetic maps
│       ├── middleware/           # auth (JWT/Bearer/cookie), softAuth, adminAuth, rateLimiter
│       ├── models/               # User, SongCatalog, ListeningHistory, RecommendationEvent, UserTasteProfile, DuoSession, Playlist, Feedback, etc.
│       ├── routes/               # 17 modular REST route groups + /health
│       ├── services/             # jiosaavn, searchEnhancer, searchRanker, wrappedService, dashboardEngine, recommendationEngine, cache, groq, etc.
│       └── socket/               # SoulLink real-time Socket.io room handlers & cleanup
└── frontend/
    ├── electron/                 # Desktop main process shell
    ├── android/                  # Capacitor Android native project
    ├── scripts/                  # Build guards (check-fetch.js)
    └── src/
        ├── api/                  # Axios client, dual-backed token manager, API helpers
        ├── auth/                 # AuthContext (180d session + offline resilience) & ProtectedRoute
        ├── capacitor/            # Push announcements, music controls, native lifecycle
        ├── components/           # UI, player, layout, and 2026 Wrapped story components
        ├── duo/                  # SoulLink sync hooks & Zustand store
        ├── hooks/                # useDashboard, useSearch, useMixes, useAnnouncements, useLikedSongs
        ├── pages/                # Home, Search, Library, Liked, Downloads, Profile, SoulLink, Import, Playlist, Album, Artist, Login, Admin
        ├── providers/            # PlayerProvider, NetworkProvider
        └── store/                # Zustand slices (playerStore, queueStore, offlineStore, searchStore, uiStore, etc.)
```

---

## Development Setup

### Prerequisites

- Node.js ≥ 18.0.0 and npm ≥ 9.0.0
- MongoDB Atlas connection string (`MONGODB_URI`)
- Upstash Redis credentials (optional fallback to in-memory cache)
- Groq Cloud API key(s) and Google OAuth credentials

### Installation & Local Run

1. Clone and install dependencies:

   ```bash
   git clone https://github.com/itslokeshx/SoulSync.git
   cd SoulSync
   npm run install:all
   ```

2. Configure environment variables (`backend/.env` and `frontend/.env`).

3. Start backend (`http://localhost:4000`) and frontend (`http://localhost:5173`):

   ```bash
   # Both together from repo root:
   npm run dev

   # Or separately:
   npm run dev:backend
   npm run dev:frontend
   ```

### Build & Verification Commands

```bash
# Typecheck + compile backend
cd backend && npm run typecheck && npm run build

# Verify API fetch hygiene, typecheck, and production Vite bundle
cd frontend && npm run build

# Build Capacitor Android OTA zip (frontend/dist.zip)
cd frontend && npm run build:ota

# Build Android debug APK / Desktop installers (.exe & .deb)
cd frontend && npm run apk
cd frontend && npm run electron:build
```

---

## Contribution Workflow

1. Fork the repository and create a feature branch (`git checkout -b feat/feature-name`).
2. Follow project conventions and run verification (`cd backend && npm run typecheck`, `cd frontend && npm run build`).
3. Commit using Conventional Commits (`feat:`, `fix:`, `docs:`, `perf:`, `refactor:`).
4. Push to your branch and open a Pull Request.

---

## License

Distributed under the [MIT License](https://github.com/itslokeshx/SoulSync/blob/main/LICENSE).
