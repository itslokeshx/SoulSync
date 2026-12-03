import { Router, Request, Response } from "express";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const router = Router();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RELEASES_BASE = (
  process.env.OTA_RELEASES_BASE_URL ||
  "https://github.com/itslokeshx/SoulSync/releases/download"
).replace(/\/+$/, "");

const VERSION_CACHE_TTL_MS = 30_000;
let cachedVersion: { value: string; expiresAt: number } | null = null;

function normalizeVersion(value: unknown): string {
  if (typeof value !== "string" && typeof value !== "number") return "";
  return String(value).trim().replace(/^v/i, "");
}

function compareSemver(a: string, b: string): number {
  const partsA = a.split("-")[0].split(".").map((n) => Number.parseInt(n, 10) || 0);
  const partsB = b.split("-")[0].split(".").map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(partsA.length, partsB.length);

  for (let i = 0; i < len; i++) {
    const diff = (partsA[i] || 0) - (partsB[i] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

function resolveLatestVersion(): string {
  const envVersion = normalizeVersion(process.env.LATEST_WEB_VERSION);
  if (envVersion) return envVersion;

  const now = Date.now();
  if (cachedVersion && now < cachedVersion.expiresAt) {
    return cachedVersion.value;
  }

  const candidatePaths = [
    path.resolve(__dirname, "../../../version.json"),
    path.resolve(process.cwd(), "../version.json"),
    path.resolve(process.cwd(), "version.json"),
    path.resolve(__dirname, "../../package.json"),
    path.resolve(process.cwd(), "package.json"),
  ];

  for (const filePath of candidatePaths) {
    try {
      if (!fs.existsSync(filePath)) continue;
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf-8"));
      const version = normalizeVersion(parsed?.version);
      if (version) {
        cachedVersion = { value: version, expiresAt: now + VERSION_CACHE_TTL_MS };
        return version;
      }
    } catch {
      // Try next candidate path
    }
  }

  return "";
}

/**
 * POST /api/app/update
 * Self-hosted OTA endpoint compatible with @capgo/capacitor-updater.
 * Unauthenticated so native app launches can check for bundle updates before login.
 */
router.post("/update", (req: Request, res: Response): void => {
  try {
    const rawVersionName = normalizeVersion(req.body?.version_name);
    const rawVersionBuild = normalizeVersion(req.body?.version_build);

    // Fresh native APKs report version_name="builtin" alongside version_build="<apkVersion>"
    const currentVersion =
      !rawVersionName ||
      rawVersionName.toLowerCase() === "builtin" ||
      rawVersionName.toLowerCase() === "unknown"
        ? rawVersionBuild
        : rawVersionName;

    const latestVersion = resolveLatestVersion();

    if (
      !currentVersion ||
      !latestVersion ||
      compareSemver(currentVersion, latestVersion) >= 0
    ) {
      res.status(200).json({ message: "Up to date" });
      return;
    }

    res.status(200).json({
      version: latestVersion,
      url: `${RELEASES_BASE}/v${latestVersion}/dist.zip`,
    });
  } catch (err) {
    console.error("[OTA] Failed to evaluate update check:", err);
    res.status(200).json({ message: "Up to date" });
  }
});

export default router;
