import mongoose from "mongoose";

/**
 * Ensure the googleId index is sparse so multiple docs with no
 * googleId (email/password users) can coexist without E11000 errors.
 * The old index was created non-sparse; we drop it and let Mongoose
 * recreate it correctly on next sync.
 */
async function fixGoogleIdIndex(): Promise<void> {
  try {
    const col = mongoose.connection.collection("users");
    const indexes = await col.indexes();
    const bad = indexes.find(
      (idx) => idx.name === "googleId_1" && idx.unique === true && !idx.sparse,
    );
    if (bad) {
      await col.dropIndex("googleId_1");
      console.log(
        "[MongoDB] Dropped non-sparse googleId_1 index — will be recreated as sparse",
      );
    }
  } catch (err) {
    // Non-fatal: index may not exist yet
    console.warn("[MongoDB] fixGoogleIdIndex skipped:", (err as Error).message);
  }
}

/**
 * Remove the legacy 90-day TTL index on listeninghistories.playedAt so users'
 * full listening history, Profile stats, and 2026 Wrapped data are preserved.
 */
async function fixListeningHistoryTTLIndex(): Promise<void> {
  try {
    const col = mongoose.connection.collection("listeninghistories");
    const indexes = await col.indexes();
    const ttlIdx = indexes.find(
      (idx) =>
        idx.name === "playedAt_1" &&
        typeof idx.expireAfterSeconds === "number",
    );
    if (ttlIdx) {
      await col.dropIndex("playedAt_1");
      console.log(
        "[MongoDB] Dropped legacy 90-day TTL index on listeninghistories.playedAt",
      );
    }
  } catch (err) {
    console.warn(
      "[MongoDB] fixListeningHistoryTTLIndex skipped:",
      (err as Error).message,
    );
  }
}

let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

export function stopMongoReconnect(): void {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

export async function connectMongoDB(attempt = 0): Promise<void> {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.warn("[MongoDB] MONGODB_URI not set — skipping connection");
    return;
  }

  stopMongoReconnect();

  try {
    await mongoose.connect(uri, {
      dbName: "soulsync",
      maxPoolSize: 25,
      minPoolSize: 2,
      maxIdleTimeMS: 60000,
      serverSelectionTimeoutMS: 5000,
      connectTimeoutMS: 5000,
      socketTimeoutMS: 20000,
    });
    console.log("[MongoDB] Connected successfully");
    await Promise.all([fixGoogleIdIndex(), fixListeningHistoryTTLIndex()]);
  } catch (err) {
    console.error("[MongoDB] Connection error:", err);
    const delayMs = Math.min(5000 * Math.pow(2, Math.min(attempt, 3)), 30000);
    reconnectTimer = setTimeout(() => {
      connectMongoDB(attempt + 1).catch(() => {});
    }, delayMs);
    reconnectTimer.unref?.();
  }
}

mongoose.connection.on("error", (err) => {
  console.error("[MongoDB] Runtime error:", err);
});

mongoose.connection.on("disconnected", () => {
  console.warn("[MongoDB] Disconnected");
});
