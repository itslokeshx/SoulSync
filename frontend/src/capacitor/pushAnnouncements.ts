import React from "react";
import { Capacitor } from "@capacitor/core";
import toast from "react-hot-toast";

let initialized = false;
let pendingRoute: string | null = null;

function sanitizeRoute(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^(javascript|data|vbscript):/i.test(trimmed)) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return null;
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

function dispatchPushNavigation(route: string) {
  pendingRoute = route;
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent("soulsync:push_navigate", { detail: { route } }),
    );
  }
}

export function consumePendingPushRoute(): string | null {
  const next = pendingRoute;
  pendingRoute = null;
  return next;
}

/**
 * Initializes native Android FCM push notifications on topic "announcements".
 * Strictly no-ops on web/desktop browsers.
 */
export async function initPushAnnouncements(): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;
  if (initialized) return;
  initialized = true;

  try {
    // Ensure Android 8+ notification channel exists before receiving FCM pushes
    if (Capacitor.getPlatform() === "android") {
      try {
        const { LocalNotifications } = await import(
          "@capacitor/local-notifications"
        );
        await LocalNotifications.createChannel({
          id: "soulsync_announcements",
          name: "Announcements",
          description: "Updates, new features, and announcements from SoulSync",
          importance: 4,
          sound: "default",
          vibration: true,
        });
      } catch (chanErr) {
        console.warn("[Push] Failed to ensure notification channel:", chanErr);
      }
    }

    const { FirebaseMessaging } = await import(
      "@capacitor-firebase/messaging"
    );

    // Check and request Android 13+ POST_NOTIFICATIONS permission
    let perm = await FirebaseMessaging.checkPermissions();
    if (perm.receive !== "granted") {
      perm = await FirebaseMessaging.requestPermissions();
    }

    if (perm.receive !== "granted") {
      console.info("[Push] Notification permission not granted; skipping topic subscription.");
      return;
    }

    // Register notification tap & foreground listeners before/with topic subscription
    await FirebaseMessaging.addListener("notificationActionPerformed", (event) => {
      const data = event.notification?.data as Record<string, unknown> | undefined;
      const route = sanitizeRoute(data?.route);
      if (route) {
        dispatchPushNavigation(route);
      }
    });

    await FirebaseMessaging.addListener("notificationReceived", (event) => {
      const title = event.notification?.title || "SoulSync Update";
      const body = event.notification?.body || "";
      const data = event.notification?.data as Record<string, unknown> | undefined;
      const route = sanitizeRoute(data?.route);

      toast.custom(
        (t) =>
          React.createElement(
            "div",
            {
              className: `pointer-events-auto flex items-start gap-3 px-4 py-3 rounded-2xl bg-[#0c0c0e]/95 backdrop-blur-xl border border-sp-green/35 shadow-[0_12px_36px_rgba(0,0,0,0.65)] max-w-sm w-full transition-all duration-300 ${
                t.visible ? "opacity-100 translate-y-0" : "opacity-0 -translate-y-2"
              }`,
            },
            React.createElement("span", {
              className:
                "mt-1 w-2 h-2 rounded-full bg-sp-green shadow-[0_0_8px_#1db954] shrink-0",
            }),
            React.createElement(
              "div",
              { className: "min-w-0 flex-1" },
              React.createElement(
                "p",
                { className: "text-xs font-extrabold text-white truncate" },
                title,
              ),
              body
                ? React.createElement(
                    "p",
                    {
                      className:
                        "text-[11px] text-white/60 line-clamp-2 mt-0.5 leading-snug",
                    },
                    body,
                  )
                : null,
            ),
            route
              ? React.createElement(
                  "button",
                  {
                    type: "button",
                    onClick: () => {
                      toast.dismiss(t.id);
                      dispatchPushNavigation(route);
                    },
                    className:
                      "px-2.5 py-1 rounded-full bg-sp-green text-black text-[10px] font-extrabold shrink-0",
                  },
                  "Open",
                )
              : null,
            React.createElement(
              "button",
              {
                type: "button",
                onClick: () => toast.dismiss(t.id),
                "aria-label": "Dismiss notification",
                className: "text-white/40 hover:text-white text-xs px-1 shrink-0",
              },
              "✕",
            ),
          ),
        { duration: 6000 },
      );
    });

    await FirebaseMessaging.subscribeToTopic({ topic: "announcements" });
    console.info("[Push] Subscribed to FCM topic: announcements");
  } catch (err) {
    initialized = false;
    console.error("[Push] Failed to initialize push announcements:", err);
  }
}
