export interface User {
  _id: string;
  googleId: string;
  email: string;
  name: string;
  username?: string;
  photoURL?: string;
  preferences: {
    languages: string[];
    eras: string[];
    moods: string[];
  };
  likedSongs: {
    songId: string;
    title: string;
    artist: string;
    albumArt: string;
    duration: number;
  }[];
  totalListeningTime: number;
  onboardingComplete: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface UserStats {
  totalSongsPlayed: number;
  totalListeningTime: number;
  likedSongsCount: number;
  topArtists: { _id: string; count: number; albumArt?: string }[];
  topSongs: { _id: string; title: string; artist: string; albumArt?: string; count: number }[];
  languageBreakdown: { _id: string; count: number }[];
}

export interface WrappedTrack {
  id: string;
  title: string;
  artist: string;
  coverUrl: string;
  playCount: number;
  previewUrl: string | null;
  duration: number;
}

export interface WrappedArtist {
  name: string;
  playCount: number;
  imageUrl: string;
}

export interface WrappedLanguage {
  language: string;
  percentage: number;
  count: number;
}

export interface WrappedAchievement {
  id: string;
  icon: string;
  title: string;
  detail: string;
}

export interface WrappedInsights {
  totalListeningSeconds: number;
  totalHoursFormatted: string;
  recentWindowMinutes: number;
  likedSongsCount: number;
  followedArtistsCount: number;
  uniqueTracksCount: number;
  uniqueArtistsCount: number;
  activeDaysCount: number;
  longestStreakDays: number;
  avgTrackDurationSec: number;
  repeatRatePercent: number;
  favoriteDay: { day: string; plays: number; percentage: number };
  peakHour: { label: string; hour: number; plays: number };
  timeOfDayBreakdown: Array<{
    period: string;
    plays: number;
    percentage: number;
  }>;
  marathonDay: { date: string; plays: number; minutes: number } | null;
  topTrackMinutes: number;
  achievements: WrappedAchievement[];
}

export interface Wrapped2026Data {
  year: 2026;
  hasData: boolean;
  totalMinutes: number;
  totalTracksPlayed: number;
  topTracks: WrappedTrack[];
  topArtists: WrappedArtist[];
  topLanguages: WrappedLanguage[];
  peakMonth: {
    month: string;
    minutes: number;
  };
  listeningPersona: {
    title: string;
    description: string;
  };
  insights?: WrappedInsights;
}
