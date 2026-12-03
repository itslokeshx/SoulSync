import type { Socket } from "socket.io-client";
import { BACKEND_URL as API_BACKEND_URL, getNativeToken } from "../api/backend";

const BACKEND_URL = (
  import.meta.env.VITE_DUO_BACKEND || API_BACKEND_URL
).replace(/\/$/, "");

let socket: Socket | null = null;
let socketInitPromise: Promise<Socket> | null = null;
let socketDisposed = false;
let managerListeners: {
  onReconnectAttempt: (attempt: number) => void;
  onReconnect: (attempt: number) => void;
  onError: (err: Error) => void;
} | null = null;

// ── Callback bridge ────────────────────────────────────────────────
// Instead of letting external code attach listeners to the socket
// (which breaks when the singleton is recreated by HMR / disconnectSocket),
// we forward events through a stable callback. The callback is set once
// by useDuo and always references fresh React state via callbackRefs.
type DuoCallback = (event: string, data?: any) => void;
let _duoCallback: DuoCallback | null = null;

export function registerDuoCallback(cb: DuoCallback | null): void {
  _duoCallback = cb;
}

const DUO_EVENTS = [
  "duo:partner-joined",
  "duo:partner-disconnected",
  "duo:partner-reconnected",
  "duo:partner-active",
  "duo:session-state",
  "duo:receive-play",
  "duo:receive-pause",
  "duo:receive-seek",
  "duo:receive-song-change",
  "duo:receive-video-mode",
  "duo:receive-message",
  "duo:session-ended",
  "duo:error",
] as const;

export function getSocket(): Socket | null {
  return socket;
}

async function getOrCreateSocket(): Promise<Socket> {
  if (socket) return socket;
  if (socketInitPromise) return socketInitPromise;

  socketDisposed = false;
  socketInitPromise = (async () => {
    const { io } = await import("socket.io-client");
    if (socket) return socket;
    if (socketDisposed) {
      throw new Error("Socket initialization cancelled");
    }

    console.log("[DuoSocket] Creating socket →", BACKEND_URL);
    const created = io(BACKEND_URL, {
      autoConnect: false,
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 5000,
      timeout: 20_000,
      transports: ["polling", "websocket"],
      upgrade: true,
      auth: (cb) => {
        const token = getNativeToken();
        cb(token ? { token } : {});
      },
    });

    created.on("connect", () => {
      console.log(
        "[DuoSocket] ✅ Connected:",
        created.id,
        "transport:",
        created.io?.engine?.transport?.name,
      );
      _duoCallback?.("connect");
    });

    created.on("disconnect", (reason) => {
      console.log("[DuoSocket] ❌ Disconnected:", reason);
      _duoCallback?.("disconnect", reason);
    });

    created.on("connect_error", (err) => {
      console.warn("[DuoSocket] ❌ Connection error:", err.message);
      _duoCallback?.("connect_error", err);
    });

    const onReconnectAttempt = (attempt: number) => {
      console.log("[DuoSocket] 🔄 Reconnect attempt", attempt);
    };
    const onReconnect = (attempt: number) => {
      console.log("[DuoSocket] ✅ Reconnected after", attempt, "attempts");
    };
    const onError = (err: Error) => {
      console.warn("[DuoSocket] ❌ Manager error:", err.message);
    };
    managerListeners = { onReconnectAttempt, onReconnect, onError };

    created.io.on("reconnect_attempt", onReconnectAttempt);
    created.io.on("reconnect", onReconnect);
    created.io.on("error", onError);

    for (const ev of DUO_EVENTS) {
      created.on(ev, (data: any) => {
        _duoCallback?.(ev, data);
      });
    }

    socket = created;
    return created;
  })().finally(() => {
    socketInitPromise = null;
  });

  return socketInitPromise;
}

/**
 * Connect the socket and return a Promise that resolves once connected.
 * If already connected, resolves immediately.
 */
export async function waitForConnection(timeoutMs = 15_000): Promise<Socket> {
  const s = await getOrCreateSocket();
  if (s.connected) {
    console.log("[DuoSocket] Already connected:", s.id);
    return s;
  }

  console.log(
    "[DuoSocket] Connecting… (connected:",
    s.connected,
    "active:",
    s.active,
    ")",
  );
  s.connect();

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      s.off("connect", onConnect);
      console.warn(
        "[DuoSocket] Connection timed out after",
        timeoutMs / 1000,
        "s — socket will keep retrying in background",
      );
      reject(new Error("Socket connection timed out"));
    }, timeoutMs);

    function onConnect() {
      clearTimeout(timer);
      resolve(s);
    }
    s.once("connect", onConnect);
  });
}

/**
 * Fully destroy the socket singleton.
 * ONLY call when the session is intentionally ended.
 */
export function disconnectSocket(): void {
  socketDisposed = true;
  if (socket) {
    if (managerListeners) {
      socket.io.off("reconnect_attempt", managerListeners.onReconnectAttempt);
      socket.io.off("reconnect", managerListeners.onReconnect);
      socket.io.off("error", managerListeners.onError);
      managerListeners = null;
    }
    socket.removeAllListeners();
    socket.disconnect();
    socket = null;
  }
}
