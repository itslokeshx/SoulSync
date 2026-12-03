/**
 * Shared origin validation for HTTP CORS and Socket.IO handshake.
 */
export function isAllowedOrigin(
  origin: string | undefined,
  frontendUrl: string,
): boolean {
  if (!origin) return true;

  if (
    origin === "https://localhost" ||
    origin === "capacitor://localhost" ||
    origin === "http://localhost" ||
    origin === "file://" ||
    origin === frontendUrl ||
    /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin) ||
    /^https:\/\/soul-?sync[a-z0-9-]*\.vercel\.app$/i.test(origin)
  ) {
    return true;
  }

  const extraOrigins = (process.env.CORS_ORIGINS || "")
    .split(",")
    .map((o) => o.trim().replace(/\/+$/, ""))
    .filter(Boolean);

  return extraOrigins.includes(origin);
}
