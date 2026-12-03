import { useEffect, useState } from "react";

const WRAPPED_SEEN_PREFIX = "ss_wrapped_2026_seen:";
const WRAPPED_SEEN_EVENT = "soulsync:wrapped_2026_seen";

export function hasSeenWrapped2026(userId?: string | null): boolean {
  if (!userId || typeof window === "undefined") return true;
  try {
    return localStorage.getItem(`${WRAPPED_SEEN_PREFIX}${userId}`) === "1";
  } catch {
    return true;
  }
}

export function markWrapped2026Seen(userId?: string | null): void {
  if (!userId || typeof window === "undefined") return;
  try {
    localStorage.setItem(`${WRAPPED_SEEN_PREFIX}${userId}`, "1");
    window.dispatchEvent(new CustomEvent(WRAPPED_SEEN_EVENT, { detail: { userId } }));
  } catch {
    // Ignore storage quota / private mode errors
  }
}

export function useWrappedUnseen(userId?: string | null): boolean {
  const [unseen, setUnseen] = useState<boolean>(() =>
    userId ? !hasSeenWrapped2026(userId) : false,
  );

  useEffect(() => {
    if (!userId) {
      setUnseen(false);
      return;
    }
    setUnseen(!hasSeenWrapped2026(userId));

    const handleSeen = () => {
      setUnseen(!hasSeenWrapped2026(userId));
    };
    window.addEventListener(WRAPPED_SEEN_EVENT, handleSeen);
    window.addEventListener("storage", handleSeen);
    return () => {
      window.removeEventListener(WRAPPED_SEEN_EVENT, handleSeen);
      window.removeEventListener("storage", handleSeen);
    };
  }, [userId]);

  return unseen;
}
