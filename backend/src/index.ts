import "dotenv/config";
import express, { NextFunction, Request, Response } from "express";
import { createServer } from "http";
import cors from "cors";
import helmet from "helmet";
import cookieParser from "cookie-parser";
import compression from "compression";
import mongoose from "mongoose";
import winston from "winston";
import { connectMongoDB, stopMongoReconnect } from "./services/mongodb.js";
import { initializeSocket } from "./socket/index.js";
import { stopRoomCleanup } from "./socket/roomHandlers.js";
import { isAllowedOrigin } from "./utils/cors.js";
import authRoutes from "./routes/auth.js";
import searchRoutes from "./routes/search.js";
import playlistRoutes from "./routes/playlist.js";
import userRoutes from "./routes/user.js";
import aiRoutes from "./routes/ai.js";
import sessionRoutes from "./routes/session.js";
import dashboardRoutes from "./routes/dashboard.js";
import mixesRoutes from "./routes/mixes.js";
import importRoutes from "./routes/import.js";
import recommendationRoutes from "./routes/recommendations.js";
import announcementRoutes from "./routes/announcements.js";
import radioRoutes from "./routes/radio.js";
import feedbackRoutes from "./routes/feedback.js";
import adminRoutes from "./routes/admin.js";
import dailyMixRoutes from "./routes/dailyMix.js";
import losslessRoutes from "./routes/lossless.js";
import appUpdateRoutes from "./routes/appUpdate.js";
import { rateLimiter } from "./middleware/rateLimiter.js";
import { enhancedSearch } from "./services/searchEnhancer.js";
import { getProviderHealth } from "./services/jiosaavn.js";

// Logger
export const logger = winston.createLogger({
  level: "info",
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.json(),
  ),
  transports: [
    new winston.transports.Console({
      format: winston.format.combine(
        winston.format.colorize(),
        winston.format.simple(),
      ),
    }),
  ],
});

const app = express();
app.set("trust proxy", 1); // Respect X-Forwarded-For behind Render/Vercel reverse proxies
const httpServer = createServer(app);

const FRONTEND_URL = (
  process.env.FRONTEND_URL || "http://localhost:5173"
).replace(/\/+$/, "");

// Middleware
app.use((_req, res, next) => {
  // Fix Google OAuth COOP issue — must be before cors()
  res.setHeader("Cross-Origin-Opener-Policy", "unsafe-none");
  res.setHeader("Cross-Origin-Embedder-Policy", "unsafe-none");
  next();
});
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" },
    crossOriginOpenerPolicy: false, // disabled — interferes with postMessage & Vite HMR
  }),
);
app.use(
  cors({
    origin: (origin, callback) => {
      if (isAllowedOrigin(origin, FRONTEND_URL)) {
        return callback(null, true);
      }

      console.warn(`[CORS] Blocked origin: ${origin}`);
      callback(new Error("Not allowed by CORS"));
    },
    credentials: true,
    allowedHeaders: ["Content-Type", "Authorization", "Accept"],
  }),
);
app.use(express.json({ limit: "5mb" }));
app.use(cookieParser());
app.use(
  compression({
    threshold: 1024,
    filter: (req, res) => {
      if (req.headers["x-no-compression"]) return false;
      const accept = String(req.headers.accept || "");
      if (accept.includes("text/event-stream")) return false;
      return compression.filter(req, res);
    },
  }),
);

// Health check runs before global rate limiter so keep-alive pings & platform probes never count against quota
app.get("/health", (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json({
    status: "ok",
    timestamp: new Date().toISOString(),
    dbReady: mongoose.connection.readyState === 1,
    musicProvider: getProviderHealth(),
  });
});

// React StrictMode in dev mounts every component twice, triggering 4-6 requests
// per page navigation.  Use a generous limit in dev so you never hit the ceiling
// during normal work; production keeps the tight security limit.
const RATE_LIMIT = process.env.NODE_ENV === "production" ? 300 : 1000;
app.use(rateLimiter(RATE_LIMIT, 60000));

// Routes
app.use("/api/auth", authRoutes);
app.use("/api/search", searchRoutes);
app.use("/api/playlists", playlistRoutes);
app.use("/api/user", userRoutes);
app.use("/api/ai", aiRoutes);
app.use("/api/session", sessionRoutes);
app.use("/api/dashboard", dashboardRoutes);
app.use("/api/mixes", mixesRoutes);
app.use("/api/import", importRoutes);
app.use("/api/recommendations", recommendationRoutes);
app.use("/api/announcements", announcementRoutes);
app.use("/api/radio", radioRoutes);
app.use("/api/feedback", feedbackRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api/daily-mix", dailyMixRoutes);
app.use("/api/lossless", losslessRoutes);
app.use("/api/app", appUpdateRoutes);

// Global error middleware (handles sync throws, CORS errors, and invalid JSON/payload sizes)
app.use((err: any, _req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) {
    next(err);
    return;
  }
  if (err?.message === "Not allowed by CORS") {
    res.status(403).json({ error: "Origin not allowed by CORS" });
    return;
  }
  if (err?.type === "entity.too.large") {
    res.status(413).json({ error: "Request payload too large" });
    return;
  }
  if (err instanceof SyntaxError && (err as any)?.status === 400) {
    res.status(400).json({ error: "Malformed JSON request body" });
    return;
  }
  logger.error("[Express] Unhandled route error:", err);
  res.status(500).json({ error: "Internal server error" });
});

let keepAliveTimer: ReturnType<typeof setInterval> | null = null;
let warmTimer: ReturnType<typeof setTimeout> | null = null;
let isShuttingDown = false;

// ── Keep-alive self-ping to prevent Render free-tier sleep ───────────────
function startKeepAlive() {
  const raw = process.env.RENDER_EXTERNAL_URL || process.env.BACKEND_URL;
  if (!raw) {
    logger.info("[KeepAlive] No RENDER_EXTERNAL_URL set — skipping self-ping");
    return;
  }
  // render.yaml property:host gives bare hostname without scheme — add it
  const base = raw.startsWith("http") ? raw : `https://${raw}`;
  const url = `${base.replace(/\/+$/, "")}/health`;
  const INTERVAL = 13 * 60 * 1000; // every 13 minutes (Render sleeps after 15)

  keepAliveTimer = setInterval(async () => {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
      logger.info(`[KeepAlive] Pinged ${url} → ${res.status}`);
    } catch (err) {
      logger.warn(`[KeepAlive] Ping failed: ${(err as Error).message}`);
    }
  }, INTERVAL);
  keepAliveTimer.unref?.();

  logger.info(`[KeepAlive] Self-ping active every 13 min → ${url}`);
}

// Initialize Socket.io
const io = initializeSocket(httpServer);

function validateEnv(): void {
  const requiredInProd = [
    "JWT_SECRET",
    "MONGODB_URI",
    "ADMIN_SECRET",
    "ADMIN_JWT_SECRET",
  ];
  const missing = requiredInProd.filter((k) => !process.env[k]?.trim());
  if (missing.length === 0) return;

  if (process.env.NODE_ENV === "production") {
    logger.error(
      `[Startup] Missing required production env vars: ${missing.join(", ")}`,
    );
    process.exit(1);
  } else {
    logger.warn(`[Startup] Missing env vars in dev: ${missing.join(", ")}`);
  }
}

async function shutdown(signal: string, exitCode = 0): Promise<void> {
  if (isShuttingDown) return;
  isShuttingDown = true;
  logger.info(`[Shutdown] Received ${signal}, shutting down gracefully...`);

  const forceTimer = setTimeout(() => {
    logger.error("[Shutdown] Forced exit after 10s timeout");
    process.exit(exitCode || 1);
  }, 10_000);
  forceTimer.unref?.();

  if (keepAliveTimer) clearInterval(keepAliveTimer);
  if (warmTimer) clearTimeout(warmTimer);
  stopRoomCleanup();
  stopMongoReconnect();

  await new Promise<void>((resolve) => {
    io.close(() => resolve());
  });
  httpServer.closeIdleConnections?.();
  await new Promise<void>((resolve) => {
    httpServer.close(() => resolve());
  });
  await mongoose.disconnect().catch(() => {});

  process.exit(exitCode);
}

process.on("SIGTERM", () => void shutdown("SIGTERM", 0));
process.on("SIGINT", () => void shutdown("SIGINT", 0));
process.on("unhandledRejection", (reason) => {
  logger.error("[Process] Unhandled Promise Rejection:", reason);
});
process.on("uncaughtException", (err) => {
  logger.error("[Process] Uncaught Exception:", err);
  void shutdown("uncaughtException", 1);
});

// Connect to MongoDB and start server
const PORT = Number.parseInt(process.env.PORT || "4000", 10);

function handleListenError(error: NodeJS.ErrnoException) {
  if (error.code === "EADDRINUSE") {
    logger.error(
      `[Startup] Port ${PORT} is already in use. Stop the existing process or start this app with a different PORT value.`,
    );
    process.exit(1);
  }

  throw error;
}

async function start() {
  validateEnv();
  await connectMongoDB();

  httpServer.once("error", handleListenError);

  httpServer.listen(PORT, () => {
    console.log(`\n🚀 SoulSync Backend running on port ${PORT}`);
    console.log(`   Health: http://localhost:${PORT}/health`);
    console.log(`   Frontend: ${FRONTEND_URL}`);
    console.log(`   JioSaavn API Config:`);
    console.log(`     - JIOSAAVN_API: ${process.env.JIOSAAVN_API || "Not Set (using default/fallback)"}`);
    console.log(`     - JIOSAAVN_API_PRIMARY: ${process.env.JIOSAAVN_API_PRIMARY || "Not Set"}`);
    console.log(`     - JIOSAAVN_API_FALLBACK: ${process.env.JIOSAAVN_API_FALLBACK || "Not Set"}\n`);

    // Start keep-alive after server boots
    startKeepAlive();

    // Non-blocking light pre-warm of guest dashboard & chart releases after startup
    const guestWarmTimer = setTimeout(() => {
      if (isShuttingDown) return;
      import("./services/dashboardEngine.js")
        .then(({ buildDashboard }) => buildDashboard("guest", "there"))
        .catch(() => {});
    }, 1500);
    guestWarmTimer.unref?.();

    // Opt-in search cache warm-up so cold boots stay lightweight on free-tier hosts
    if (process.env.ENABLE_CACHE_WARM === "true") {
      const WARM_QUERIES = [
        "arijit singh",
        "ar rahman",
        "anirudh ravichander",
        "shreya ghoshal",
        "diljit dosanjh",
        "ap dhillon",
        "atif aslam",
        "badshah",
        "trending songs 2024",
        "bollywood hits",
        "punjabi songs",
        "sad songs",
        "party songs",
        "chill lofi songs",
        "romantic songs",
        "tamil hits",
        "telugu songs",
        "english hits 2024",
        "gym workout songs",
        "devotional songs",
      ];
      warmTimer = setTimeout(async () => {
        logger.info("[CacheWarm] Starting background search cache warm-up…");
        for (const q of WARM_QUERIES) {
          if (isShuttingDown) break;
          try {
            await enhancedSearch(q, "all", 20);
            await new Promise((r) => setTimeout(r, 400)); // gentle pacing
          } catch {
            // Non-fatal – silently skip
          }
        }
        logger.info("[CacheWarm] Done warming search cache.");
      }, 10_000);
      warmTimer.unref?.();
    }
  });
}

start().catch(console.error);
