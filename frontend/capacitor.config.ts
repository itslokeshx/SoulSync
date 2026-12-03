import { CapacitorConfig } from "@capacitor/cli";
import type {} from "@capgo/capacitor-updater";

const BACKEND_URL = (
  process.env.VITE_BACKEND_URL ||
  process.env.VITE_API_URL ||
  "https://soulsync-backend-a5fs.onrender.com"
).replace(/\/+$/, "");

const config: CapacitorConfig = {
  appId: "com.soulsync.app",
  appName: "SoulSync",
  webDir: "dist",

  server: {
    // In development: point to local dev server
    // url: 'http://192.168.x.x:5173',
    cleartext: false,
    androidScheme: "https",
  },

  android: {
    buildOptions: {
      keystorePath: "soulsync-release.keystore",
      keystoreAlias: "soulsync",
    },
  },

  plugins: {
    SplashScreen: {
      launchShowDuration: 2000,
      launchAutoHide: true,
      backgroundColor: "#060606",
      androidSplashResourceName: "splash",
      showSpinner: false,
    },

    StatusBar: {
      style: "dark",
      backgroundColor: "#060606",
    },

    LocalNotifications: {
      smallIcon: "ic_notification",
      iconColor: "#1db954",
    },

    Preferences: {
      group: "SoulSyncPreferences",
    },

    CapacitorUpdater: {
      autoUpdate: true,
      updateUrl: `${BACKEND_URL}/api/app/update`,
      statsUrl: "",
      appReadyTimeout: 10000,
      resetWhenUpdate: false,
    },
  },
};

export default config;
