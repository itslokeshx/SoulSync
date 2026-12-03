import { initializeApp, getApps, cert, type App } from "firebase-admin/app";
import { getMessaging, type Messaging } from "firebase-admin/messaging";

let firebaseApp: App | null = null;
let warnedMissingCreds = false;

function getFirebaseApp(): App | null {
  if (firebaseApp) return firebaseApp;

  const existing = getApps();
  if (existing.length > 0) {
    firebaseApp = existing[0];
    return firebaseApp;
  }

  const projectId = process.env.FIREBASE_PROJECT_ID?.trim();
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL?.trim();
  const privateKeyRaw = process.env.FIREBASE_PRIVATE_KEY;

  if (!projectId || !clientEmail || !privateKeyRaw) {
    if (!warnedMissingCreds) {
      warnedMissingCreds = true;
      console.warn(
        "[FirebaseAdmin] Missing FIREBASE_PROJECT_ID / FIREBASE_CLIENT_EMAIL / FIREBASE_PRIVATE_KEY — Android push broadcasts disabled.",
      );
    }
    return null;
  }

  try {
    const privateKey = privateKeyRaw.replace(/\\n/g, "\n");
    firebaseApp = initializeApp({
      credential: cert({
        projectId,
        clientEmail,
        privateKey,
      }),
    });
    return firebaseApp;
  } catch (err) {
    console.error("[FirebaseAdmin] Initialization failed:", err);
    return null;
  }
}

export function getFirebaseMessaging(): Messaging | null {
  const app = getFirebaseApp();
  if (!app) return null;
  try {
    return getMessaging(app);
  } catch (err) {
    console.error("[FirebaseAdmin] Failed to acquire Messaging instance:", err);
    return null;
  }
}

export interface AnnouncementPushPayload {
  title: string;
  body: string;
  route?: string;
}

export interface AnnouncementPushValidationError {
  error: string;
}

export function validateAnnouncementPushPayload(
  raw: unknown,
): { valid: true; payload: AnnouncementPushPayload } | { valid: false; error: string } {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const title = typeof obj.title === "string" ? obj.title.trim() : "";
  const body = typeof obj.body === "string" ? obj.body.trim() : "";
  const rawRoute = typeof obj.route === "string" ? obj.route.trim() : "";

  if (title.length < 1 || title.length > 100) {
    return { valid: false, error: "Title must be between 1 and 100 characters." };
  }
  if (body.length < 1 || body.length > 300) {
    return { valid: false, error: "Body must be between 1 and 300 characters." };
  }
  if (rawRoute && (!rawRoute.startsWith("/") || rawRoute.length > 120)) {
    return { valid: false, error: "Optional route must be an app path starting with '/'." };
  }

  return {
    valid: true,
    payload: {
      title,
      body,
      route: rawRoute || undefined,
    },
  };
}

export async function sendAnnouncementTopicPush(
  payload: AnnouncementPushPayload,
): Promise<{ sent: true; messageId: string } | { sent: false; error: string; status: number }> {
  const messaging = getFirebaseMessaging();
  if (!messaging) {
    return {
      sent: false,
      status: 503,
      error: "Firebase Admin credentials are not configured on the server.",
    };
  }

  try {
    const messageId = await messaging.send({
      topic: "announcements",
      notification: {
        title: payload.title,
        body: payload.body,
      },
      data: payload.route ? { route: payload.route } : undefined,
      android: {
        priority: "high",
        notification: {
          channelId: "soulsync_announcements",
          sound: "default",
        },
      },
    });
    return { sent: true, messageId };
  } catch (err: any) {
    console.error("[FirebaseAdmin] FCM topic broadcast failed:", err);
    return {
      sent: false,
      status: 502,
      error: err?.message || "Failed to dispatch FCM push notification.",
    };
  }
}
