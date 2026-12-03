import React, {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
  useMemo,
} from "react";
import { GoogleOAuthProvider } from "@react-oauth/google";
import { User } from "../types/user";
import * as api from "../api/backend";
import { loadNativeToken } from "../api/backend";
import { analytics } from "../services/analytics";
import { clearLocalRecentlyPlayed } from "../utils/recentHistory";

interface AuthContextType {
  user: User | null;
  isLoading: boolean;
  isAuthenticated: boolean;
  login: (googleCredential: string) => Promise<{ isNewUser: boolean }>;
  loginWithCredentials: (
    identifier: string,
    password: string,
  ) => Promise<{ isNewUser: boolean }>;
  loginAfterRegister: (user: User, token?: string) => Promise<void>;
  logout: () => Promise<void>;
  updateUser: (user: User) => void;
}

const AuthContext = createContext<AuthContextType>({
  user: null,
  isLoading: true,
  isAuthenticated: false,
  login: async () => ({ isNewUser: false }),
  loginWithCredentials: async () => ({ isNewUser: false }),
  loginAfterRegister: async () => {},
  logout: async () => {},
  updateUser: () => {},
});

const CACHED_USER_KEY = "ss_cached_user_v1";

function readCachedUser(): User | null {
  try {
    if (typeof window === "undefined") return null;
    const raw = localStorage.getItem(CACHED_USER_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as User;
    return parsed && parsed._id ? parsed : null;
  } catch {
    return null;
  }
}

function writeCachedUser(u: User | null): void {
  try {
    if (typeof window === "undefined") return;
    if (u && u._id) {
      localStorage.setItem(CACHED_USER_KEY, JSON.stringify(u));
    } else {
      localStorage.removeItem(CACHED_USER_KEY);
    }
  } catch {}
}

function clearSessionCaches(): void {
  try {
    localStorage.removeItem(CACHED_USER_KEY);
    localStorage.removeItem("ss_liked");
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (key && (key.startsWith("ss_dashboard") || key.startsWith("ss_dailymix"))) {
        localStorage.removeItem(key);
      }
    }
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const key = sessionStorage.key(i);
      if (key && key.startsWith("ss_dashboard")) {
        sessionStorage.removeItem(key);
      }
    }
    clearLocalRecentlyPlayed();
  } catch {}
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(() => readCachedUser());
  const [isLoading, setIsLoading] = useState<boolean>(() => !readCachedUser());

  // Check existing session on mount & periodically renew rolling token on resume
  useEffect(() => {
    let active = true;
    let lastCheckedAt = 0;

    async function verifyAndRefreshSession() {
      const hadCachedUser = !!readCachedUser();
      try {
        await loadNativeToken();
        const { user: u, confirmedUnauthenticated } = await api.getMeStatus();
        if (!active) return;
        lastCheckedAt = Date.now();
        if (u) {
          setUser(u);
          writeCachedUser(u);
          analytics.setUserId(u._id);
          analytics.setUserProperty("login_type", u.googleId ? "google" : "email");
        } else if (confirmedUnauthenticated && hadCachedUser) {
          setUser(null);
          clearSessionCaches();
        } else if (!hadCachedUser) {
          setUser(null);
        }
      } catch {
        if (!hadCachedUser && active) setUser(null);
      } finally {
        if (active) setIsLoading(false);
      }
    }
    verifyAndRefreshSession();

    const onVisibility = () => {
      if (document.visibilityState === "visible" && Date.now() - lastCheckedAt > 6 * 60 * 60 * 1000) {
        void verifyAndRefreshSession();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);

    const handleUnauthorized = () => {
      setUser(null);
      clearSessionCaches();
      analytics.setUserId(null);
    };
    window.addEventListener("soulsync:unauthorized", handleUnauthorized);
    return () => {
      active = false;
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("soulsync:unauthorized", handleUnauthorized);
    };
  }, []);

  const login = useCallback(async (googleCredential: string) => {
    const { user: loggedInUser, isNewUser } =
      await api.loginWithGoogle(googleCredential);
    setUser(loggedInUser);
    writeCachedUser(loggedInUser);
    analytics.setUserId(loggedInUser._id);
    analytics.setUserProperty("login_type", "google");
    analytics.track(isNewUser ? "signup" : "login", { method: "google", user_id: loggedInUser._id });
    return { isNewUser };
  }, []);

  const loginWithCredentials = useCallback(
    async (identifier: string, password: string) => {
      const { data } = await api.loginWithCredentials({ identifier, password });
      if (data.token) await api.saveNativeToken(data.token);
      setUser(data.user);
      writeCachedUser(data.user);
      analytics.setUserId(data.user._id);
      analytics.setUserProperty("login_type", "email");
      analytics.track("login", { method: "credentials", user_id: data.user._id });
      return { isNewUser: data.isNewUser ?? !data.user.onboardingComplete };
    },
    [],
  );

  const loginAfterRegister = useCallback(async (user: User, token?: string) => {
    if (token) await api.saveNativeToken(token);
    setUser(user);
    writeCachedUser(user);
    analytics.setUserId(user._id);
    analytics.setUserProperty("login_type", "email");
    analytics.track("signup", { method: "credentials", user_id: user._id });
  }, []);

  const logout = useCallback(async () => {
    analytics.track("logout");
    analytics.setUserId(null);
    analytics.setUserProperty("login_type", "none");
    await api.logout();
    setUser(null);
    // Clear dashboard cache and liked songs so fresh data loads on next login
    // and previous user's liked songs never bleed through after logout.
    clearSessionCaches();
  }, []);

  const updateUser = useCallback((u: User) => {
    setUser(u);
    writeCachedUser(u);
  }, []);

  const value: AuthContextType = useMemo(
    () => ({
      user,
      isLoading,
      isAuthenticated: !!user,
      login,
      loginWithCredentials,
      loginAfterRegister,
      logout,
      updateUser,
    }),
    [user, isLoading, login, loginWithCredentials, loginAfterRegister, logout, updateUser],
  );

  const clientId = import.meta.env.VITE_GOOGLE_CLIENT_ID || "";

  return (
    <GoogleOAuthProvider clientId={clientId}>
      <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
    </GoogleOAuthProvider>
  );
}

export function useAuth() {
  return useContext(AuthContext);
}
