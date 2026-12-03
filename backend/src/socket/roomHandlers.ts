import { Server, Socket } from "socket.io";
import { DuoSessionService } from "../services/duoSessionService.js";

const debugLog = (..._args: any[]): void => {};

interface RoomData {
  host: { name: string; socketId: string; connected: boolean };
  guest: { name: string | null; socketId: string | null; connected: boolean };
  currentSong: unknown;
  isPlaying: boolean;
  currentTime: number;
  messages: { text: string; from: string; fromName: string; at: number }[];
  songHistory: unknown[];
  stats: {
    duration: number;
    songsPlayed: number;
    reactionsCount: number;
    messagesCount: number;
  };
  createdAt: number;
  lastActivity: number;
  lastSongChangeAt?: number;
  lastSongChangeSongId?: string;
}

const MAX_ROOM_MESSAGES = 200;
const MAX_ROOM_SONG_HISTORY = 100;
const MAX_QUEUE_LENGTH = 200;
const MAX_ROOMS = 5000;
const IDLE_ROOM_TTL_MS = 2 * 60 * 60 * 1000;
const DISCONNECTED_ROOM_TTL_MS = 10 * 60 * 1000;

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function asValidRoomCode(val: unknown): string | null {
  if (typeof val !== "string") return null;
  const trimmed = val.trim().toUpperCase();
  return /^[A-Z0-9]{4,12}$/.test(trimmed) ? trimmed : null;
}

function asFiniteTime(val: unknown): number | null {
  return typeof val === "number" && Number.isFinite(val) && val >= 0
    ? val
    : null;
}

function wrapSocketHandler<T extends unknown[]>(
  socket: Socket,
  event: string,
  handler: (...args: T) => unknown,
): (...args: T) => void {
  return (...args: T) => {
    try {
      const result = handler(...args);
      if (result && typeof (result as Promise<unknown>).catch === "function") {
        (result as Promise<unknown>).catch((err) => {
          console.error(`[Duo] Unhandled async error in ${event} (${socket.id}):`, err);
        });
      }
    } catch (err) {
      console.error(`[Duo] Sync error in ${event} (${socket.id}):`, err);
    }
  };
}

const rooms = new Map<string, RoomData>();
const socketToRoom = new Map<string, string>();

function deleteRoom(code: string): void {
  const room = rooms.get(code);
  if (room) {
    if (room.host.socketId) socketToRoom.delete(room.host.socketId);
    if (room.guest.socketId) socketToRoom.delete(room.guest.socketId);
    rooms.delete(code);
  }
}

function setRoom(code: string, room: RoomData): void {
  if (!rooms.has(code) && rooms.size >= MAX_ROOMS) {
    const oldestCode = rooms.keys().next().value;
    if (oldestCode) deleteRoom(oldestCode);
  }
  rooms.set(code, room);
}

// Clean up stale rooms periodically (inactive >2h, or both peers disconnected >10m)
const roomCleanupTimer = setInterval(
  () => {
    const now = Date.now();
    for (const [code, room] of rooms) {
      const bothDisconnected = !room.host.connected && !room.guest.connected;
      const stale =
        now - room.lastActivity >
        (bothDisconnected ? DISCONNECTED_ROOM_TTL_MS : IDLE_ROOM_TTL_MS);
      if (stale) {
        deleteRoom(code);
        debugLog(`[Duo] Cleaned up stale room ${code}`);
      }
    }
  },
  10 * 60 * 1000,
);
if (roomCleanupTimer.unref) roomCleanupTimer.unref();

export function stopRoomCleanup(): void {
  clearInterval(roomCleanupTimer);
}

/** O(1) lookup for which room code a socket belongs to */
function findSocketRoom(socketId: string): string | null {
  return socketToRoom.get(socketId) ?? null;
}

/** Pretty-print room state for debug */
function logRoomState(label: string, code: string, room: RoomData): void {
  debugLog(
    `\n[Duo] 📋 ${label} — Room ${code}\n` +
      `       ├─ Host:  ${room.host.name} (${room.host.socketId}) ${room.host.connected ? "🟢" : "🔴"}\n` +
      `       ├─ Guest: ${room.guest.name || "—"} (${room.guest.socketId || "—"}) ${room.guest.connected ? "🟢" : "🔴"}\n` +
      `       ├─ Song:  ${(room.currentSong as any)?.name || "none"}\n` +
      `       ├─ Msgs:  ${room.messages.length} | Songs played: ${room.stats.songsPlayed}\n` +
      `       └─ Active rooms total: ${rooms.size}`,
  );
}

export function setupRoomHandlers(io: Server, socket: Socket): void {
  debugLog(`[Duo] ⚙️  Registered handlers for socket ${socket.id}`);

  // ── Join a room ─────────────────────────────────────────────────────
  // Frontend sends: { code, name, role }
  socket.on(
    "duo:join",
    wrapSocketHandler(socket, "duo:join", async (payload: unknown) => {
      if (!isPlainObject(payload)) return;
      const roomCode = asValidRoomCode(payload.code);
      const rawName = typeof payload.name === "string" ? payload.name.trim().slice(0, 60) : "";
      const role = payload.role === "host" || payload.role === "guest" ? payload.role : null;

      debugLog(
        `\n[Duo] ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
          `[Duo] 🚪 duo:join → code=${roomCode} | name="${rawName}" | role=${role}\n` +
          `[Duo]    socket=${socket.id}`,
      );
      if (!roomCode || !rawName || !role) {
        console.warn(`[Duo] duo:join rejected: invalid payload`);
        return;
      }
      const name = rawName;

      // Cleanly detach socket from any previous room before joining another
      const prevRoomCode = findSocketRoom(socket.id);
      if (prevRoomCode && prevRoomCode !== roomCode) {
        socket.leave(prevRoomCode);
        socketToRoom.delete(socket.id);
        const prevRoom = rooms.get(prevRoomCode);
        if (prevRoom) {
          const updates: Record<string, unknown> = {};
          if (prevRoom.host.socketId === socket.id) {
            prevRoom.host.connected = false;
            prevRoom.host.socketId = "";
            prevRoom.lastActivity = Date.now();
            updates["host.connected"] = false;
            updates["host.socketId"] = null;
            if (prevRoom.guest.socketId) {
              io.to(prevRoom.guest.socketId).emit("duo:partner-disconnected", {
                name: prevRoom.host.name,
              });
            }
          }
          if (prevRoom.guest.socketId === socket.id) {
            prevRoom.guest.connected = false;
            prevRoom.guest.socketId = null;
            prevRoom.lastActivity = Date.now();
            updates["guest.connected"] = false;
            updates["guest.socketId"] = null;
            if (prevRoom.host.socketId) {
              io.to(prevRoom.host.socketId).emit("duo:partner-disconnected", {
                name: prevRoom.guest.name,
              });
            }
          }
          DuoSessionService.updateSession(prevRoomCode, { $set: updates }).catch(() => {});
        }
      }

      let room = rooms.get(roomCode);
      if (!room) {
        try {
          const dbSession = await DuoSessionService.getSessionByCode(roomCode);
          if (dbSession) {
            room = {
              host: {
                name: dbSession.host.name || "",
                socketId: "",
                connected: false,
              },
              guest: {
                name: dbSession.guest.name || null,
                socketId: null,
                connected: false,
              },
              currentSong: dbSession.currentSong,
              isPlaying: dbSession.isPlaying || false,
              currentTime: dbSession.currentTime || 0,
              messages: (dbSession.messages || []).map((m: any) => ({
                text: m.text,
                from: m.from,
                fromName: m.fromName || "",
                at: m.at ? new Date(m.at).getTime() : Date.now(),
              })),
              songHistory: dbSession.songHistory || [],
              stats: {
                duration: dbSession.stats?.duration || 0,
                songsPlayed: dbSession.stats?.songsPlayed || 0,
                reactionsCount: dbSession.stats?.reactionsCount || 0,
                messagesCount: dbSession.stats?.messagesCount || 0,
              },
              createdAt: dbSession.createdAt ? new Date(dbSession.createdAt).getTime() : Date.now(),
              lastActivity: Date.now(),
            };
            setRoom(roomCode, room);
            debugLog(`[Duo] Loaded room ${roomCode} from database`);
          }
        } catch (dbErr) {
          console.error("[Duo] Error loading session from DB:", dbErr);
        }
      }

      if (!room) {
        if (role === "guest") {
          socket.emit("duo:error", { message: "Session not found or expired." });
          return;
        }
        room = {
          host: { name, socketId: socket.id, connected: true },
          guest: { name: null, socketId: null, connected: false },
          currentSong: null,
          isPlaying: false,
          currentTime: 0,
          messages: [],
          songHistory: [],
          stats: {
            duration: 0,
            songsPlayed: 0,
            reactionsCount: 0,
            messagesCount: 0,
          },
          createdAt: Date.now(),
          lastActivity: Date.now(),
        };
        setRoom(roomCode, room);
        debugLog(`[Duo] 🆕 Room ${roomCode} created by "${name}"`);
      }

      socket.join(roomCode);
      socketToRoom.set(socket.id, roomCode);
      room.lastActivity = Date.now();

      if (role === "host") {
        if (room.host.socketId && room.host.socketId !== socket.id) {
          socketToRoom.delete(room.host.socketId);
        }
        room.host = { name, socketId: socket.id, connected: true };
        try {
          await DuoSessionService.updateMemberConnection(roomCode, "host", {
            name,
            socketId: socket.id,
            connected: true,
          });
        } catch (dbErr) {
          console.error("[Duo] DB update error (host join):", dbErr);
        }

        // If guest already connected, notify both sides
        if (room.guest.connected && room.guest.name) {
          debugLog(
            `[Duo] 🔄 Host "${name}" reconnected → notifying guest "${room.guest.name}"`,
          );
          socket.emit("duo:partner-joined", {
            name: room.guest.name,
            role: "guest",
            room,
          });
          // Tell guest that host reconnected — direct emit to guest socket
          const guestSocket = room.guest.socketId ? io.sockets.sockets.get(room.guest.socketId) : undefined;
          if (guestSocket) {
            guestSocket.emit("duo:partner-reconnected", {
              name,
              role: "host",
              room,
            });
          }
          // Also broadcast to room as fallback
          socket.to(roomCode).emit("duo:partner-reconnected", {
            name,
            role: "host",
            room,
          });
        }
        // Send current room state to this socket
        socket.emit("duo:session-state", { room });
      } else {
        if (room.guest.socketId && room.guest.socketId !== socket.id) {
          socketToRoom.delete(room.guest.socketId);
        }
        room.guest = { name, socketId: socket.id, connected: true };
        try {
          await DuoSessionService.updateMemberConnection(roomCode, "guest", {
            name,
            socketId: socket.id,
            connected: true,
          });
        } catch (dbErr) {
          console.error("[Duo] DB update error (guest join):", dbErr);
        }

        debugLog(
          `[Duo] 👤 Guest "${name}" joined room ${roomCode} → notifying host "${room.host.name}"`,
        );

        // 1. Direct-emit to host socket (most reliable — bypasses room membership)
        const hostSocket = io.sockets.sockets.get(room.host.socketId);
        if (hostSocket) {
          debugLog(
            `[Duo] 📨 Direct-emit duo:partner-joined → host socket ${room.host.socketId} ✅`,
          );
          hostSocket.emit("duo:partner-joined", {
            name,
            role: "guest",
            room,
          });
        } else {
          console.warn(
            `[Duo] ⚠️  Host socket ${room.host.socketId} NOT FOUND in io.sockets — direct emit failed!`,
          );
        }

        // 2. Also broadcast to room as fallback (reaches host if in Socket.IO room)
        socket.to(roomCode).emit("duo:partner-joined", {
          name,
          role: "guest",
          room,
        });

        // 3. Tell the guest about the host
        socket.emit("duo:partner-joined", {
          name: room.host.name,
          role: "host",
          room,
        });

        // Send room state to ALL sockets in the room (host + guest)
        io.to(roomCode).emit("duo:session-state", { room });
      }

      logRoomState(`After ${role} join`, roomCode, room);
    }),
  );

  // ── Sync play ───────────────────────────────────────────────────────
  socket.on("duo:sync-play", wrapSocketHandler(socket, "duo:sync-play", async (payload: unknown) => {
    if (!isPlainObject(payload)) return;
    const currentTime = asFiniteTime(payload.currentTime);
    if (currentTime === null) return;
    const songId = typeof payload.songId === "string" ? payload.songId.slice(0, 64) : undefined;

    const code = findSocketRoom(socket.id);
    if (!code) return;
    const room = rooms.get(code);
    if (room) {
      room.isPlaying = true;
      room.currentTime = currentTime;
      room.lastActivity = Date.now();
    }
    debugLog(
      `[Duo] ▶️  sync-play → room ${code} | time=${currentTime.toFixed(1)}s | song=${songId}`,
    );
    socket.to(code).emit("duo:receive-play", { currentTime, songId });

    try {
      await DuoSessionService.updatePlayState(code, true, currentTime);
    } catch (err) {
      console.error("[Duo] DB error on sync-play:", err);
    }
  }));

  // ── Sync pause ──────────────────────────────────────────────────────
  socket.on("duo:sync-pause", wrapSocketHandler(socket, "duo:sync-pause", async (payload: unknown) => {
    if (!isPlainObject(payload)) return;
    const currentTime = asFiniteTime(payload.currentTime);
    if (currentTime === null) return;

    const code = findSocketRoom(socket.id);
    if (!code) return;
    const room = rooms.get(code);
    if (room) {
      room.isPlaying = false;
      room.currentTime = currentTime;
      room.lastActivity = Date.now();
    }
    debugLog(
      `[Duo] ⏸️  sync-pause → room ${code} | time=${currentTime.toFixed(1)}s`,
    );
    socket.to(code).emit("duo:receive-pause", { currentTime });

    try {
      await DuoSessionService.updatePlayState(code, false, currentTime);
    } catch (err) {
      console.error("[Duo] DB error on sync-pause:", err);
    }
  }));

  // ── Sync seek ───────────────────────────────────────────────────────
  socket.on("duo:sync-seek", wrapSocketHandler(socket, "duo:sync-seek", async (payload: unknown) => {
    if (!isPlainObject(payload)) return;
    const currentTime = asFiniteTime(payload.currentTime);
    if (currentTime === null) return;

    const code = findSocketRoom(socket.id);
    if (!code) return;
    const room = rooms.get(code);
    if (room) {
      room.currentTime = currentTime;
      room.lastActivity = Date.now();
    }
    debugLog(
      `[Duo] ⏩ sync-seek → room ${code} | time=${currentTime.toFixed(1)}s`,
    );
    socket.to(code).emit("duo:receive-seek", { currentTime });

    try {
      await DuoSessionService.updateSession(code, { $set: { currentTime } });
    } catch (err) {
      console.error("[Duo] DB error on sync-seek:", err);
    }
  }));

  // ── Sync song change ───────────────────────────────────────────────
  socket.on("duo:sync-song-change", wrapSocketHandler(socket, "duo:sync-song-change", async (payload: unknown) => {
    if (!isPlainObject(payload) || !isPlainObject(payload.song) || !payload.song.id) return;
    const song = payload.song;
    const queue = Array.isArray(payload.queue)
      ? payload.queue.slice(0, MAX_QUEUE_LENGTH)
      : [song];
    const rawIdx = typeof payload.queueIndex === "number" && Number.isFinite(payload.queueIndex)
      ? Math.floor(payload.queueIndex)
      : 0;
    const queueIndex = Math.max(0, Math.min(rawIdx, Math.max(queue.length - 1, 0)));

    const code = findSocketRoom(socket.id);
    if (!code) return;
    const room = rooms.get(code);
    if (!room) return;

    const now = Date.now();
    const LOCK_WINDOW_MS = 3000;

    if (room.lastSongChangeAt && now - room.lastSongChangeAt < LOCK_WINDOW_MS) {
      debugLog(
        `[Duo] 🛑 Ignored duplicate sync-song-change for room ${code} (locked, last change ${now - room.lastSongChangeAt}ms ago)`,
      );
      return;
    }

    const previousSong = room.currentSong || null;
    if (previousSong) {
      room.songHistory.push(previousSong);
      if (room.songHistory.length > MAX_ROOM_SONG_HISTORY) {
        room.songHistory.splice(0, room.songHistory.length - MAX_ROOM_SONG_HISTORY);
      }
    }
    room.currentSong = song;
    room.lastSongChangeAt = now;
    room.lastSongChangeSongId = String(song.id);
    room.stats.songsPlayed++;
    room.lastActivity = now;

    debugLog(
      `[Duo] 🎵 sync-song-change accepted → room ${code} | "${String((song as any)?.name || "??")}" | queue=${queue.length}`,
    );

    io.to(code).emit("duo:receive-song-change", { song, queue, queueIndex });

    try {
      await DuoSessionService.changeSong(code, song, previousSong);
    } catch (err) {
      console.error("[Duo] DB error on sync-song-change:", err);
    }
  }));

  // ── Messages ────────────────────────────────────────────────────────
  socket.on("duo:message", wrapSocketHandler(socket, "duo:message", async (payload: unknown) => {
    if (!isPlainObject(payload) || typeof payload.text !== "string") return;
    const text = payload.text.trim().slice(0, 1000);
    if (!text) return;

    const code = findSocketRoom(socket.id);
    if (!code) return;
    const room = rooms.get(code);
    if (!room) return;

    const isHost = room.host.socketId === socket.id;
    const fromRole = isHost ? "host" : "guest";
    const fromName = isHost ? room.host.name : room.guest.name || "Guest";

    const msg = { text, from: fromRole, fromName, at: Date.now() };
    room.messages.push(msg);
    if (room.messages.length > MAX_ROOM_MESSAGES) {
      room.messages.splice(0, room.messages.length - MAX_ROOM_MESSAGES);
    }
    room.stats.messagesCount++;
    room.lastActivity = Date.now();

    debugLog(
      `[Duo] 💬 message → room ${code} | ${fromName}: "${text.slice(0, 50)}${text.length > 50 ? "…" : ""}"`,
    );
    socket.to(code).emit("duo:receive-message", msg);

    try {
      await DuoSessionService.addMessage(code, {
        text,
        from: fromRole,
        fromName,
        at: new Date(msg.at),
      });
    } catch (err) {
      console.error("[Duo] DB error on message:", err);
    }
  }));

  // ── Reactions ───────────────────────────────────────────────────────
  socket.on("duo:reaction", wrapSocketHandler(socket, "duo:reaction", async (payload: unknown) => {
    if (!isPlainObject(payload) || typeof payload.emoji !== "string") return;
    const emoji = payload.emoji.trim().slice(0, 16);
    if (!emoji) return;

    const code = findSocketRoom(socket.id);
    if (!code) return;
    const room = rooms.get(code);
    if (!room) return;

    const isHost = room.host.socketId === socket.id;
    const fromName = isHost ? room.host.name : room.guest.name || "Guest";
    room.stats.reactionsCount++;
    room.lastActivity = Date.now();

    debugLog(`[Duo] ${emoji}  reaction → room ${code} | from ${fromName}`);
    socket.to(code).emit("duo:receive-reaction", { emoji, from: fromName });

    try {
      await DuoSessionService.updateSession(code, {
        $push: {
          reactions: {
            $each: [{ emoji, from: fromName, at: new Date() }],
            $slice: -200,
          },
        },
        $inc: { "stats.reactionsCount": 1 },
      });
    } catch (err) {
      console.error("[Duo] DB error on reaction:", err);
    }
  }));

  // ── Request room state (polling fallback) ────────────────────────────
  socket.on("duo:request-state", wrapSocketHandler(socket, "duo:request-state", (payload: unknown) => {
    const memberRoom = findSocketRoom(socket.id);
    if (!memberRoom) return;
    const requestedCode = isPlainObject(payload) ? asValidRoomCode(payload.code) : null;
    if (requestedCode && requestedCode !== memberRoom) return;

    const room = rooms.get(memberRoom);
    if (room) {
      room.lastActivity = Date.now();
      debugLog(
        `[Duo] 🔍 request-state → room ${memberRoom} | host: ${room.host.name}(${room.host.connected ? "🟢" : "🔴"}) guest: ${room.guest.name || "—"}(${room.guest.connected ? "🟢" : "🔴"})`,
      );
      socket.emit("duo:session-state", { room });
    } else {
      console.warn(`[Duo] ⚠️  request-state → room ${memberRoom} not found`);
    }
  }));

  // ── Heartbeat ───────────────────────────────────────────────────────
  socket.on("duo:heartbeat", wrapSocketHandler(socket, "duo:heartbeat", (payload: unknown) => {
    const memberRoom = findSocketRoom(socket.id);
    if (!memberRoom) return;
    const requestedCode = isPlainObject(payload) ? asValidRoomCode(payload.code) : null;
    if (requestedCode && requestedCode !== memberRoom) return;

    const room = rooms.get(memberRoom);
    if (room) room.lastActivity = Date.now();
    socket.to(memberRoom).emit("duo:partner-active", { lastSeen: Date.now() });
  }));

  // ── End session ─────────────────────────────────────────────────────
  socket.on("duo:end-session", wrapSocketHandler(socket, "duo:end-session", async () => {
    const code = findSocketRoom(socket.id);
    if (!code) return;
    const room = rooms.get(code);
    if (room) {
      room.stats.duration = Math.floor((Date.now() - room.createdAt) / 1000);
      const mins = Math.floor(room.stats.duration / 60);
      const secs = room.stats.duration % 60;
      debugLog(
        `\n[Duo] 🛑 Session ended — Room ${code}\n` +
          `       ├─ Duration: ${mins}m ${secs}s\n` +
          `       ├─ Songs: ${room.stats.songsPlayed} | Messages: ${room.stats.messagesCount} | Reactions: ${room.stats.reactionsCount}\n` +
          `       └─ Remaining rooms: ${rooms.size - 1}`,
      );
      io.to(code).emit("duo:session-ended", {
        stats: room.stats,
        songHistory: room.songHistory,
      });

      try {
        await DuoSessionService.updateSession(code, {
          $set: {
            stats: {
              duration: room.stats.duration,
              reactionsCount: room.stats.reactionsCount,
              notesCount: 0,
              messagesCount: room.stats.messagesCount,
              songsPlayed: room.stats.songsPlayed,
            },
            isPlaying: false,
          },
        });
      } catch (err) {
        console.error("[Duo] DB error on end-session:", err);
      }

      io.in(code).socketsLeave(code);
      deleteRoom(code);
    }
  }));

  // ── Handle disconnect ──────────────────────────────────────────────
  socket.on("disconnect", async () => {
    const code = findSocketRoom(socket.id);
    socketToRoom.delete(socket.id);
    if (!code) return;

    const room = rooms.get(code);
    if (!room) return;

    let changed = false;
    let hostDisconnected = false;
    let guestDisconnected = false;

    if (room.host.socketId === socket.id) {
      room.host.connected = false;
      room.host.socketId = "";
      changed = true;
      hostDisconnected = true;
      if (room.guest.socketId) {
        const guestSocket = io.sockets.sockets.get(room.guest.socketId);
        if (guestSocket) {
          guestSocket.emit("duo:partner-disconnected", {
            name: room.host.name,
          });
        }
      }
    }
    if (room.guest.socketId === socket.id) {
      room.guest.connected = false;
      room.guest.socketId = null;
      changed = true;
      guestDisconnected = true;
      if (room.host.socketId) {
        const hostSocket = io.sockets.sockets.get(room.host.socketId);
        if (hostSocket) {
          hostSocket.emit("duo:partner-disconnected", {
            name: room.guest.name,
          });
        }
      }
    }

    if (changed) {
      room.lastActivity = Date.now();
      debugLog(
        `[Duo] 🔌 Socket ${socket.id} disconnected from room ${code}\n` +
          `       └─ Host: ${room.host.name}(${room.host.connected ? "🟢" : "🔴"}) | Guest: ${room.guest.name || "—"}(${room.guest.connected ? "🟢" : "🔴"})`,
      );

      try {
        const updateObj: any = {};
        if (hostDisconnected) {
          updateObj["host.connected"] = false;
          updateObj["host.socketId"] = null;
        }
        if (guestDisconnected) {
          updateObj["guest.connected"] = false;
          updateObj["guest.socketId"] = null;
        }
        await DuoSessionService.updateSession(code, { $set: updateObj });
      } catch (err) {
        console.error("[Duo] DB error on disconnect update:", err);
      }
    }
  });
}
