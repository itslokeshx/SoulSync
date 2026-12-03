/* @refresh reset */
import { useEffect, useRef, useCallback, useMemo } from "react";
import type { Socket } from "socket.io-client";
import {
  disconnectSocket,
  getSocket,
  waitForConnection,
  registerDuoCallback,
} from "./socket";
import { useDuoStore, getPersistedSession } from "./duoStore";
import {
  createSession as apiCreateSession,
  joinSession as apiJoinSession,
  clearNativeToken,
} from "../api/backend";
import { analytics } from "../services/analytics";

interface UseDuoOpts {
  playSongRef: React.MutableRefObject<
    ((song: any, queue: any[], fromDuo?: boolean) => void) | null
  >;
  audioRef: React.RefObject<HTMLAudioElement | null>;
  currentSongRef: React.MutableRefObject<any>;
  queueRef: React.MutableRefObject<any[]>;
  setIsPlaying: (v: boolean) => void;
  setCurrentTime: (v: number) => void;
  addToast: (
    msg: string,
    type?: "info" | "success" | "error",
    ms?: number,
  ) => void;
  isRemoteActionRef: React.MutableRefObject<boolean>;
  isPlayingRef: React.MutableRefObject<boolean>;
  isRemoteSongChangeRef: React.MutableRefObject<boolean>;
}

export function useDuo({
  playSongRef,
  audioRef,
  currentSongRef,
  queueRef,
  setIsPlaying,
  setCurrentTime,
  addToast,
  isRemoteActionRef,
  isPlayingRef,
  isRemoteSongChangeRef,
}: UseDuoOpts) {
  const heartbeatRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const pollIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const hasConnectedOnceRef = useRef(false);

  const clearPollInterval = useCallback(() => {
    if (pollIntervalRef.current) {
      clearInterval(pollIntervalRef.current);
      pollIntervalRef.current = null;
    }
  }, []);

  const clearHeartbeat = useCallback(() => {
    if (heartbeatRef.current) {
      clearInterval(heartbeatRef.current);
      heartbeatRef.current = null;
    }
  }, []);
  const isCreatingRef = useRef(false);
  const isJoiningRef = useRef(false);
  const store = useDuoStore;

  // ═══ CREATE SESSION ════════════════════════════════════════════════
  const createSession = useCallback(
    async (hostName: string): Promise<string | null> => {
      // Guard against concurrent or duplicate creation requests
      if (isCreatingRef.current) {
        console.warn("[Duo] Session creation already in progress, ignoring duplicate call");
        return null;
      }
      isCreatingRef.current = true;

      try {
        const data = await apiCreateSession(hostName);
        if (!data || !data.code) {
          addToast("Failed to create session: Invalid server response", "error");
          return null;
        }

        // Set store FIRST so role is ready for socket event handlers
        store.getState().startSession({
          role: "host",
          roomCode: data.code,
          myName: hostName,
        });

        // Start socket connection in background; handleEvent("connect") emits duo:join.
        console.log("[Duo] Starting socket connection for host…");
        const wasAlreadyConnected = Boolean(getSocket()?.connected);
        waitForConnection()
          .then((sock) => {
            console.log("[Duo] Socket connected for host, id:", sock.id);
            if (wasAlreadyConnected) {
              sock.emit("duo:join", {
                code: data.code,
                name: hostName,
                role: "host",
              });
            }
            // Sync current song to room so guest gets it on join
            const cs = currentSongRef?.current;
            if (cs) {
              const q = queueRef?.current;
              sock.emit("duo:sync-song-change", {
                song: cs,
                queue: q?.length ? q : [cs],
                queueIndex: q?.length
                  ? Math.max(
                      q.findIndex((s: any) => s.id === cs.id),
                      0,
                    )
                  : 0,
              });
            }
          })
          .catch((err) => {
            console.warn(
              "[Duo] Socket connection slow:",
              err.message,
              "— will auto-reconnect",
            );
          });

        addToast(`SoulLink room created! Code: ${data.code}`, "success", 5000);

        // Safety-net: poll room state a few times to catch missed partner-join events
        clearPollInterval();
        let pollCount = 0;
        pollIntervalRef.current = setInterval(() => {
          pollCount++;
          const s = store.getState();
          if (s.partnerConnected || !s.active || pollCount >= 10) {
            clearPollInterval();
            return;
          }
          const pollSocket = getSocket();
          if (pollSocket?.connected) {
            console.log(`[Duo] Polling room state (attempt ${pollCount})…`);
            pollSocket.emit("duo:request-state", { code: data.code });
          } else {
            console.log(
              `[Duo] Polling skipped (attempt ${pollCount}) — socket not connected`,
            );
          }
        }, 3000);

        return data.code;
      } catch (err: any) {
        console.error("[Duo] Create error:", err?.response?.status || err?.message || err);
        if (err?.response?.status === 401) {
          await clearNativeToken();
          addToast("Session expired. Please try logging out and logging back in!", "error", 6000);
        } else if (err?.response?.status === 403) {
          addToast("You don't have permission to create a session.", "error");
        } else if (err?.code === "ECONNABORTED" || err?.message?.includes("timeout")) {
          addToast("Request timed out. Please check your connection and try again.", "error");
        } else {
          addToast(err?.response?.data?.error || "Failed to create SoulLink session", "error");
        }
        return null;
      } finally {
        isCreatingRef.current = false;
      }
    },
    [addToast, currentSongRef, queueRef],
  );

  // ═══ JOIN SESSION ══════════════════════════════════════════════════
  const joinSession = useCallback(
    async (code: string, guestName: string): Promise<boolean> => {
      // Guard against concurrent or duplicate join requests
      if (isJoiningRef.current) {
        console.warn("[Duo] Session join already in progress, ignoring duplicate call");
        return false;
      }
      isJoiningRef.current = true;

      try {
        const data = await apiJoinSession(code, guestName);
        if (!data || !data.session) {
          addToast("Failed to join session: Invalid server response", "error");
          return false;
        }

        // Set store FIRST so role is ready for socket event handlers
        store.getState().startSession({
          role: "guest",
          roomCode: code.toUpperCase(),
          myName: guestName,
        });

        // Extract host name from HTTP response and mark partner connected
        const hostName = data.session?.host?.name;
        if (hostName) {
          store.getState().partnerJoined({ name: hostName });
        }

        // Start socket connection in background; handleEvent("connect") emits duo:join.
        console.log("[Duo] Starting socket connection for guest…");
        const wasAlreadyConnected = Boolean(getSocket()?.connected);
        waitForConnection()
          .then((sock) => {
            console.log("[Duo] Socket connected for guest, id:", sock.id);
            if (wasAlreadyConnected) {
              sock.emit("duo:join", {
                code: code.toUpperCase(),
                name: guestName,
                role: "guest",
              });
            }
          })
          .catch((err) => {
            console.warn(
              "[Duo] Socket connection slow:",
              err.message,
              "— will auto-reconnect",
            );
          });

        addToast("Joined SoulLink session! 🎧", "success");
        return true;
      } catch (err: any) {
        console.error("[Duo] Join error:", err?.response?.status || err?.message || err);
        if (err?.response?.status === 401) {
          await clearNativeToken();
          addToast("Session expired. Please try logging out and logging back in!", "error", 6000);
        } else if (err?.response?.status === 404) {
          addToast("Session not found. Check the code and try again.", "error");
        } else if (err?.response?.status === 409) {
          addToast("This session already has a partner.", "error");
        } else if (err?.code === "ECONNABORTED" || err?.message?.includes("timeout")) {
          addToast("Request timed out. Please check your connection and try again.", "error");
        } else {
          addToast(err?.response?.data?.error || "Failed to join SoulLink session", "error");
        }
        return false;
      } finally {
        isJoiningRef.current = false;
      }
    },
    [addToast],
  );

  // ═══ SYNC CONTROLS ════════════════════════════════════════════════
  // When the socket is connected, emit immediately. When it's still
  // connecting (right after room creation), queue the event and flush
  // it once the connection is established. This prevents events from
  // being silently dropped during the async connection window.
  const emitWhenReady = useCallback(
    (event: string, data: Record<string, any>) => {
      if (!store.getState().active) return;
      const sock = getSocket();
      if (sock?.connected) {
        sock.emit(event, data);
      } else {
        waitForConnection()
          .then((s) => {
            return new Promise<Socket>((resolve) =>
              setTimeout(() => resolve(s), 300),
            );
          })
          .then((s) => {
            if (store.getState().active) {
              s.emit(event, data);
            }
          })
          .catch(() => {
            console.warn(`[Duo] Failed to emit ${event} — socket not ready`);
          });
      }
    },
    [],
  );

  const syncPlay = useCallback(
    (currentTime: number, songId: string) => {
      emitWhenReady("duo:sync-play", { currentTime, songId });
    },
    [emitWhenReady],
  );

  const syncPause = useCallback(
    (currentTime: number) => {
      emitWhenReady("duo:sync-pause", { currentTime });
    },
    [emitWhenReady],
  );

  const syncSeek = useCallback(
    (currentTime: number) => {
      emitWhenReady("duo:sync-seek", { currentTime });
    },
    [emitWhenReady],
  );

  const syncSongChange = useCallback(
    (song: any, queue: any[], queueIndex: number) => {
      emitWhenReady("duo:sync-song-change", { song, queue, queueIndex });
    },
    [emitWhenReady],
  );

  // ═══ MESSAGES ═════════════════════════════════════════════════════
  const sendMessage = useCallback(
    (text: string) => {
      if (!store.getState().active) return;
      const msg = {
        text,
        from: store.getState().role!,
        fromName: store.getState().myName,
        at: Date.now(),
      };
      store.getState().addMessage(msg);
      emitWhenReady("duo:message", { text });
    },
    [emitWhenReady],
  );

  // ═══ END SESSION ══════════════════════════════════════════════════
  const endSession = useCallback(() => {
    if (!store.getState().active) return;
    getSocket()?.emit("duo:end-session");
    analytics.track("soullink_leave", { room_code: store.getState().roomCode || "" });
    store.getState().endSession();
    clearPollInterval();
    clearHeartbeat();
    hasConnectedOnceRef.current = false;
    setTimeout(() => {
      if (!store.getState().active) disconnectSocket();
    }, 100);
    addToast("SoulLink session ended", "info");
  }, [addToast, clearHeartbeat, clearPollInterval]);

  // ═══ AUTO-REJOIN ON PAGE RELOAD ═══════════════════════════════════
  // This must be idempotent — StrictMode will call it twice.
  const rejoinAttemptedRef = useRef(false);
  useEffect(() => {
    if (rejoinAttemptedRef.current) return; // already ran
    const saved = getPersistedSession();
    if (saved?.roomCode && saved?.myName && saved?.role) {
      rejoinAttemptedRef.current = true;
      console.log("[Duo] Persisted session found, rejoining…", saved.roomCode);
      addToast("Reconnecting to SoulLink…", "info");
      const wasConnected = Boolean(getSocket()?.connected);
      waitForConnection()
        .then((socket) => {
          if (wasConnected) {
            socket.emit("duo:join", {
              code: saved.roomCode,
              name: saved.myName,
              role: saved.role,
            });
          }
        })
        .catch(() => {
          console.warn("[Duo] Rejoin failed — clearing stale session");
          store.getState().fullReset();
          disconnectSocket();
          hasConnectedOnceRef.current = false;
        });
    }
  }, []); // eslint-disable-line

  // ═══ SOCKET EVENT LISTENERS (callback bridge) ═════════════════════
  // Instead of attaching listeners to a socket instance (which breaks
  // when the singleton is recreated by HMR or disconnectSocket), we
  // register a single callback in socket.ts that forwards ALL events.
  // The callback uses callbackRefs for fresh closure values.
  const callbackRefs = useRef({
    addToast,
    currentSongRef,
    queueRef,
    audioRef,
    playSongRef,
    setIsPlaying,
    setCurrentTime,
    isRemoteActionRef,
    isPlayingRef,
    isRemoteSongChangeRef,
  });
  useEffect(() => {
    callbackRefs.current = {
      addToast,
      currentSongRef,
      queueRef,
      audioRef,
      playSongRef,
      setIsPlaying,
      setCurrentTime,
      isRemoteActionRef,
      isPlayingRef,
      isRemoteSongChangeRef,
    };
  });

  useEffect(() => {
    const handleEvent = (event: string, data?: any) => {
      switch (event) {
        // ── Socket connected (first connect or reconnect) ──────
        case "connect": {
          store.getState().setSocketConnected(true);
          const saved = getPersistedSession();
          const st = store.getState();
          const joinCode = st.roomCode || saved?.roomCode;
          const joinName = st.myName || saved?.myName;
          const joinRole = st.role || saved?.role;
          if (joinCode && joinName && joinRole && st.active) {
            const isReconnect = hasConnectedOnceRef.current;
            hasConnectedOnceRef.current = true;
            console.log(
              `[Duo] Socket ${isReconnect ? "re" : ""}connected, joining room`,
              joinCode,
            );
            getSocket()?.emit("duo:join", {
              code: joinCode,
              name: joinName,
              role: joinRole,
            });
            if (isReconnect) {
              callbackRefs.current.addToast(
                "Reconnected to SoulLink!",
                "success",
              );
            }
          }
          break;
        }

        // ── Partner joined ─────────────────────────────────────
        case "duo:partner-joined": {
          const { name, role: eventRole, room } = data || {};
          const state = store.getState();
          if (eventRole && eventRole === state.role) {
            console.log(
              `[Duo] duo:partner-joined for own role (${eventRole}), ignoring`,
            );
            break;
          }
          console.log(
            "[Duo] ✅ duo:partner-joined received:",
            name,
            "role:",
            eventRole,
          );

          const wasConnected =
            state.partnerConnected && state.partnerName === name;
          if (room) store.getState().setSessionState(room);
          store.getState().partnerJoined({ name });

          if (!wasConnected) {
            callbackRefs.current.addToast(
              `${name} joined SoulLink! 🎉`,
              "success",
            );
          }

          // If host, resync current song to partner
          if (store.getState().role === "host") {
            const cs = callbackRefs.current.currentSongRef?.current;
            if (cs) {
              const q = callbackRefs.current.queueRef?.current;
              setTimeout(() => {
                getSocket()?.emit("duo:sync-song-change", {
                  song: cs,
                  queue: q?.length ? q : [cs],
                  queueIndex: q?.length
                    ? Math.max(
                        q.findIndex((s: any) => s.id === cs.id),
                        0,
                      )
                    : 0,
                });
                const audio = callbackRefs.current.audioRef.current;
                if (audio && !audio.paused) {
                  getSocket()?.emit("duo:sync-play", {
                    currentTime: audio.currentTime,
                    songId: cs.id,
                  });
                }
              }, 500);
            }
          }
          break;
        }

        // ── Partner disconnected ───────────────────────────────
        case "duo:partner-disconnected": {
          store.getState().partnerDisconnected();
          callbackRefs.current.addToast(
            "Your partner disconnected — they can rejoin",
            "info",
          );
          break;
        }

        // ── Partner reconnected ────────────────────────────────
        case "duo:partner-reconnected": {
          const { name, role: eventRole } = data || {};
          const state = store.getState();
          if (eventRole && eventRole === state.role) break;

          store.getState().partnerReconnected({ name });

          if (!state.partnerConnected || state.partnerName !== name) {
            callbackRefs.current.addToast(`${name} reconnected! 🎉`, "success");
          }

          if (store.getState().role === "host") {
            const cs = callbackRefs.current.currentSongRef?.current;
            if (cs) {
              const q = callbackRefs.current.queueRef?.current;
              setTimeout(() => {
                getSocket()?.emit("duo:sync-song-change", {
                  song: cs,
                  queue: q?.length ? q : [cs],
                  queueIndex: q?.length
                    ? Math.max(
                        q.findIndex((s: any) => s.id === cs.id),
                        0,
                      )
                    : 0,
                });
                const audio = callbackRefs.current.audioRef.current;
                if (audio && !audio.paused) {
                  getSocket()?.emit("duo:sync-play", {
                    currentTime: audio.currentTime,
                    songId: cs.id,
                  });
                }
              }, 500);
            }
          }
          break;
        }

        // ── Heartbeat ──────────────────────────────────────────
        case "duo:partner-active": {
          store.getState().updateHeartbeat();
          break;
        }

        // ── Session state (room snapshot) ──────────────────────
        case "duo:session-state": {
          const { room } = data || {};
          console.log(
            "[Duo] duo:session-state received → host:",
            room?.host?.name,
            "guest:",
            room?.guest?.name,
            "guestConnected:",
            room?.guest?.connected,
          );
          store.getState().setSessionState(room);

          // Safety net
          const state = store.getState();
          const isHost = state.role === "host";
          const partnerInRoom = isHost ? room?.guest : room?.host;
          if (
            partnerInRoom?.connected &&
            partnerInRoom?.name &&
            !state.partnerConnected
          ) {
            console.log(
              "[Duo] Safety-net: partner connected but store missed it →",
              partnerInRoom.name,
            );
            store.getState().partnerJoined({ name: partnerInRoom.name });
          }

          if (room?.currentSong) {
            callbackRefs.current.isRemoteActionRef.current = true;
            callbackRefs.current.isRemoteSongChangeRef.current = true;
            callbackRefs.current.playSongRef.current?.(
              room.currentSong,
              [room.currentSong],
              true,
            );
          }
          break;
        }

        // ── Playback sync ──────────────────────────────────────
        case "duo:receive-play": {
          const audio = callbackRefs.current.audioRef.current;
          if (audio) {
            const ct = data?.currentTime;
            if (ct != null && Math.abs(audio.currentTime - ct) > 2)
              audio.currentTime = ct;

            callbackRefs.current.isRemoteActionRef.current = true;
            audio
              .play()
              .then(() => callbackRefs.current.setIsPlaying(true))
              .catch(() => {});
          }
          break;
        }
        case "duo:receive-pause": {
          const audio = callbackRefs.current.audioRef.current;
          if (audio) {
            const ct = data?.currentTime;
            if (ct != null) {
              audio.currentTime = ct;
              callbackRefs.current.setCurrentTime(ct);
            }

            callbackRefs.current.isRemoteActionRef.current = true;
            audio.pause();
            callbackRefs.current.setIsPlaying(false);
          }
          break;
        }
        case "duo:receive-seek": {
          const audio = callbackRefs.current.audioRef.current;
          if (audio && data?.currentTime != null) {
            audio.currentTime = data.currentTime;
            callbackRefs.current.setCurrentTime(data.currentTime);
          }
          break;
        }
        case "duo:receive-song-change": {
          if (data?.song) {
            const currentSongId =
              callbackRefs.current.currentSongRef?.current?.id;
            // DEDUPLICATION: Do absolutely nothing if the song is already identical.
            // This is the primary fix for the endless SoulLink loop.
            if (currentSongId === data.song.id) {
              console.log(
                "[Duo] Skipping receive-song-change (already playing matching song):",
                data.song.id,
              );
              break;
            }

            console.log(
              "[Duo] Changing local song via partner sync:",
              data.song.name,
            );
            callbackRefs.current.isRemoteActionRef.current = true;
            callbackRefs.current.isRemoteSongChangeRef.current = true;
            callbackRefs.current.playSongRef.current?.(
              data.song,
              data.queue || [data.song],
              true,
            );
          }
          break;
        }

        // ── Messages ───────────────────────────────────────────
        case "duo:receive-message": {
          if (data) store.getState().addMessage(data);
          break;
        }

        // ── Session ended by partner ───────────────────────────
        case "duo:session-ended": {
          store.getState().endSession(data?.songHistory);
          clearPollInterval();
          clearHeartbeat();
          disconnectSocket();
          hasConnectedOnceRef.current = false;
          callbackRefs.current.addToast("SoulLink ended by partner", "info");
          break;
        }

        // ── Errors ─────────────────────────────────────────────
        case "disconnect":
        case "connect_error": {
          store.getState().setSocketConnected(false);
          break;
        }

        case "duo:error": {
          callbackRefs.current.addToast(
            data?.message || "SoulLink error",
            "error",
          );
          break;
        }
      }
    };

    console.log("[Duo] Registering duo event callback");
    registerDuoCallback(handleEvent);
    return () => registerDuoCallback(null);
  }, []); // eslint-disable-line

  // ═══ HEARTBEAT ════════════════════════════════════════════════════
  useEffect(() => {
    const startHeartbeat = () => {
      if (heartbeatRef.current) return;
      heartbeatRef.current = setInterval(() => {
        const code = useDuoStore.getState().roomCode;
        if (code) getSocket()?.emit("duo:heartbeat", { code });
      }, 5000);
    };

    if (store.getState().active) {
      startHeartbeat();
    }

    const unsub = store.subscribe((state, prev) => {
      if (state.active && !prev.active) {
        startHeartbeat();
      }
      if (!state.active && prev.active) {
        clearHeartbeat();
      }
    });
    return () => {
      unsub();
      clearHeartbeat();
      clearPollInterval();
    };
  }, [clearHeartbeat, clearPollInterval]);

  return useMemo(
    () => ({
      createSession,
      joinSession,
      syncPlay,
      syncPause,
      syncSeek,
      syncSongChange,
      sendMessage,
      endSession,
    }),
    [
      createSession,
      joinSession,
      syncPlay,
      syncPause,
      syncSeek,
      syncSongChange,
      sendMessage,
      endSession,
    ],
  );
}
