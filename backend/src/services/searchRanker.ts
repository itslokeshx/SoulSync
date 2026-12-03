// ════════════════════════════════════════════════════════════════

import {
  popularityScore,
  coverPenalty,
  originalIndicatorBonus,
  BLACKLISTED_LABELS,
  MAJOR_INTERNATIONAL_ARTISTS,
  MAJOR_INDIAN_ARTISTS,
} from "./scoringUtils.js";
import { PHONETIC_CORRECTIONS } from "../data/artistDictionary.js";
import { getTelemetryScoreBoost } from "./telemetryStore.js";
import { correctTypoEnhanced } from "../data/entityDictionary.js";

export interface RankedSong {
  id: string;
  name: string;
  primaryArtists: string;
  image: string;
  album: string;
  duration: number;
  language: string;
  year: string;
  label?: string;
  streamUrl: string | null;
  downloadUrl: any[] | null;
  playCount: number;
  _score?: number; // internal only, stripped before response
}

export interface SearchIntentContext {
  intent?: string;
  movie?: string | null;
  director?: string | null;
  actor?: string | null;
  mood?: string | null;
  format?: string | null;
  language?: string | null;
  explicitLanguage?: string | null;
  allowedLanguages?: string[];
  genre?: string | null;
  isInternationalQuery?: boolean;
  yearRange?: [number, number] | null;
  relatedMovies?: string[];
  relatedArtists?: string[];
  upstreamRankMap?: Map<string, number>;
  pinnedIdSet?: Set<string>;
}

export interface UserPersonalizationContext {
  favoriteArtists?: Set<string>;
  preferredLanguages?: Set<string>;
  likedSongIds?: Set<string>;
}

// ── THE MAIN RANKING FUNCTION ──────────────────────────────────
export function rankSearchResults(
  songs: RankedSong[],
  query: string,
  preferredLang?: string,
  knownArtist?: string | null,
  userContext?: UserPersonalizationContext,
  intentContext?: SearchIntentContext,
): RankedSong[] {
  if (!songs || songs.length === 0) return [];

  const q = query.trim().toLowerCase();

  // Score every song
  const scored = songs.map((song) => ({
    ...song,
    _score: computeScore(song, q, preferredLang, knownArtist, userContext, intentContext),
  }));

  // Sort descending by score
  scored.sort((a, b) => (b._score ?? 0) - (a._score ?? 0));

  // Remove internal score field before returning
  return scored.map(({ _score, ...song }) => song);
}

// ════════════════════════════════════════════════════════════════
// SCORING ENGINE
// Every factor is documented with WHY it exists
// ════════════════════════════════════════════════════════════════

const TRUSTED_RECORD_LABELS = [
  "t-series",
  "sony music",
  "universal",
  "warner",
  "atlantic",
  "republic",
  "interscope",
  "columbia",
  "rca",
  "epic",
  "zee music",
  "saregama",
  "tips",
  "think music",
  "aditya music",
  "yrf",
  "yash raj",
  "dharma",
  "def jam",
  "polydor",
  "island",
  "capitol",
  "virgin",
  "eros",
];

function computeScore(
  song: RankedSong,
  query: string,
  preferredLang?: string,
  knownArtist?: string | null,
  userContext?: UserPersonalizationContext,
  intentContext?: SearchIntentContext,
): number {
  let score = 0;

  const title = clean(song.name);
  const artist = clean(song.primaryArtists);
  const album = clean(song.album);
  const label = clean(song.label || "");
  const lang = clean(song.language);
  const q = query;

  // Split query by common separators to extract just the title part for titleMatchScore
  const parts = query.split(/\s*(?: - | – | — | by | : )\s*/i);
  let qTitle = parts[0].trim().toLowerCase();
  qTitle = qTitle
    .replace(/\s*\((?:super\s+)?slowed(?:\s+down)?(?:\s+version)?\)/i, "")
    .replace(/\s*\((?:super\s+)?sped\s+up(?:\s+version)?\)/i, "")
    .replace(/\s*\(remastered(?: \d+)?\)/i, "")
    .replace(/\s*\(live(?: version)?\)/i, "")
    .replace(/\s*\(acoustic(?: version)?\)/i, "")
    .replace(/\s*\(radio edit\)/i, "")
    .replace(/\s*\(lofi\)/i, "")
    .replace(/\s*\(slowed\s*\+\s*reverb\)/i, "")
    .trim();

  // ── 1. POPULARITY SCORE (−35 to +80 pts) ─────────────────────
  score += popularityScore(song.playCount);

  // ── 2. COVER / FAKE / RECREATED / SPAM PENALTIES ─────────────
  score += coverPenalty(title, query.toLowerCase());

  if (
    BLACKLISTED_LABELS.some((bl) => label.includes(bl) || artist.includes(bl))
  ) {
    score -= 160;
  } else if (label && TRUSTED_RECORD_LABELS.some((tl) => label.includes(tl))) {
    score += 18;
  }

  // Penalize instrumental uploads unless user asked for instrumental / BGM / film soundtrack
  const qLower = q.toLowerCase();
  const isInstrumentalIntent =
    intentContext?.format === "bgm" ||
    intentContext?.intent === "director_songs" ||
    intentContext?.intent === "movie_songs" ||
    /\b(instrumental|bgm|piano|theme|ost|karaoke|score|background|soundtrack)\b/i.test(qLower);
  if (lang === "instrumental" && !isInstrumentalIntent) {
    score -= 85;
  }

  // Extra damping on unverified 0–50 play tracks unless by a recognized artist
  const knownArtPts = knownArtistBonus(artist, q);
  if ((song.playCount || 0) < 50 && knownArtPts === 0) {
    score -= 25;
  }

  // ── 3. TITLE MATCH SCORE (0–180 pts) — Dominant signal for title queries ──
  const titlePts = titleMatchScore(title, qTitle);
  score += titlePts;

  // ── 4. ARTIST MATCH BONUS (0–25 pts) ─────────────────────────
  const artistPts = artistMatchScore(artist, q);
  score += artistPts;

  // Gate off-topic compilation/playlist tracks (zero title & zero artist overlap) when user searched a specific song title
  const isSpecificTitleQuery =
    (!intentContext?.intent ||
      intentContext.intent === "specific_song" ||
      intentContext.intent === "mixed") &&
    !knownArtist &&
    !intentContext?.movie &&
    !intentContext?.director &&
    !intentContext?.actor;
  const isOffTopicForTitleQuery =
    isSpecificTitleQuery && titlePts === 0 && artistPts === 0;
  if (isOffTopicForTitleQuery) {
    score -= 220;
  }

  // Upstream search relevance tiebreaker for direct exact-query top hits (e.g. JioSaavn viral rank #1/#2)
  const upstreamIdx = song.id ? intentContext?.upstreamRankMap?.get(song.id) : undefined;
  if (upstreamIdx !== undefined && titlePts > 0) {
    score += Math.max(0, 36 - upstreamIdx * 6);
  }
  if (song.id && intentContext?.pinnedIdSet?.has(song.id)) {
    score += 45;
  }

  // ── 5. KNOWN ARTIST AUTHORITY (0–30 pts) ─────────────────────
  score += knownArtPts;

  // ── 6. ORIGINAL INDICATOR BONUS (+5 to +20 pts) ──────────────
  score += originalIndicatorBonus(title);

  // ── 7. LANGUAGE PREFERENCE (strict on explicit language queries) ────
  if (!isOffTopicForTitleQuery) {
    score += languageScore(lang, preferredLang, intentContext);
  }

  // ── 8. STREAM URL PRESENCE (0 or −40 pts) ────────────────────
  if (!song.streamUrl) score -= 40;

  // ── 9. KNOWN ARTIST MATCH (+80 or −150) ──────────────────────
  if (knownArtist) {
    const knownLower = knownArtist.toLowerCase();
    const knownParts = knownLower.split(/\s+/).filter((p) => p.length > 2);
    const matchCount = knownParts.filter((part) =>
      artist.includes(part),
    ).length;
    if (matchCount >= 2)
      score += 80;
    else if (matchCount === 1)
      score += 40;
    else score -= 150;
  }

  // ── 9.5. NATURAL-LANGUAGE INTENT ALIGNMENT ───────────────────
  if (intentContext) {
    if (intentContext.movie) {
      const mLow = intentContext.movie.toLowerCase();
      if (album.includes(mLow)) score += 60;
      else if (title.includes(mLow)) score += 25;
    }
    if (intentContext.director) {
      const dLow = intentContext.director.toLowerCase();
      if (album.includes(dLow) || title.includes(dLow)) score += 35;
    }
    if (intentContext.relatedMovies?.length || intentContext.relatedArtists?.length) {
      const matchedMovie = intentContext.relatedMovies?.some(
        (m) => album.includes(m.toLowerCase()) || title.includes(m.toLowerCase()),
      );
      const matchedComposer = intentContext.relatedArtists?.some((a) =>
        artist.includes(a.toLowerCase()),
      );
      if (matchedMovie && matchedComposer) score += 130;
      else if (matchedMovie || matchedComposer) score += 95;
      else if (intentContext.intent === "director_songs") {
        // Demote off-topic tracks when searching a specific director's filmography
        score -= 140;
      }
    }
    if (intentContext.format === "bgm") {
      if (/\b(bgm|theme|instrumental|score|background|ost)\b/i.test(title)) {
        score += 45;
      }
    }
    if (intentContext.yearRange && song.year) {
      const yr = parseInt(song.year, 10);
      if (yr >= intentContext.yearRange[0] && yr <= intentContext.yearRange[1]) {
        score += 30;
      }
    }
  }

  // ── 10. RECENCY BOOST & INTENT ALIGNMENT (+35 / −50 pts) ─────
  const isRecentRequested = /\b(new|latest|recent|viral|top|2026|2025|2024)\b/i.test(qLower);
  if (isRecentRequested && song.year) {
    const yr = parseInt(song.year, 10);
    if (yr >= 2024) score += 35;
    else if (yr >= 2020) score += 15;
  }

  // Penalty for secondary variations (karaoke, lullaby, workout mix, nightcore, 8d) unless explicitly requested
  const isVariationRequested = /\b(karaoke|lullaby|workout|fitness|gym|nightcore|8d|remix|lofi|slowed)\b/i.test(qLower);
  const isSongVariation = /\b(karaoke|lullaby|sleeprhymes|workout version|nightcore|8d|slowed|reverb)\b/i.test(title);
  if (isSongVariation && !isVariationRequested) {
    score -= 50;
  }

  // ── 11. USER PERSONALIZATION BOOST (disabled on off-topic compilations or foreign explicit-language searches) ─
  const allowUserLocaleBoost =
    !isOffTopicForTitleQuery &&
    !intentContext?.isInternationalQuery &&
    (!intentContext?.explicitLanguage ||
      intentContext.explicitLanguage === preferredLang);
  if (userContext && allowUserLocaleBoost) {
    if (userContext.likedSongIds && song.id && userContext.likedSongIds.has(song.id)) {
      score += 25;
    }
    if (userContext.favoriteArtists && artist) {
      const songArtists = artist.split(/[,/&]+/).map((a) => a.trim().toLowerCase());
      for (const sa of songArtists) {
        if (sa && userContext.favoriteArtists.has(sa)) {
          score += 25;
          break;
        }
      }
    }
    if (userContext.preferredLanguages && lang && userContext.preferredLanguages.has(lang)) {
      score += 15;
    }
  }

  // ── 12. TELEMETRY / CTR ADAPTIVE SIGNAL (−40 to +50 pts) ─────
  if (song.id) {
    score += getTelemetryScoreBoost(q, song.id);
  }

  return score;
}



// ════════════════════════════════════════════════════════════════
// FACTOR 3 — TITLE MATCH
// ════════════════════════════════════════════════════════════════
const TITLE_FILLER_WORDS = new Set([
  "song",
  "songs",
  "hit",
  "hits",
  "music",
  "playlist",
  "movie",
  "movies",
  "film",
]);

function matchesWordSafely(text: string, token: string): boolean {
  if (!token) return false;
  if (token.length <= 4) {
    const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`\\b${escaped}\\b`, "i").test(text);
  }
  return text.includes(token);
}

function titleMatchScore(title: string, query: string): number {
  // Strip common suffix noise that pollutes exact matching:
  // "shape of you (official music video)" → "shape of you"
  const cleanTitle = title
    .replace(/\(official.*?\)/gi, "")
    .replace(/\[official.*?\]/gi, "")
    .replace(/official (music |lyric |audio )?video/gi, "")
    .replace(/official audio/gi, "")
    .replace(/full song/gi, "")
    .trim();

  if (cleanTitle === query) return 180; // exact match dominates non-title signals
  if (cleanTitle.replace(/\s+/g, "") === query.replace(/\s+/g, "")) {
    return 120; // spacing variant (e.g. "Ever Green" vs "Evergreen")
  }
  if (matchesWordSafely(cleanTitle, query)) {
    if (cleanTitle.startsWith(query)) return 110; // starts with query
    return 85; // contains exact phrase on word boundary
  }

  // Word-level matching: how many meaningful query words appear in title?
  const rawWords = query.split(/\s+/).filter((w) => w.length > 1);
  const meaningful = rawWords.filter((w) => !TITLE_FILLER_WORDS.has(w));
  const qWords = meaningful.length > 0 ? meaningful : rawWords;
  const matches = qWords.filter((w) => matchesWordSafely(cleanTitle, w));
  const ratio = qWords.length > 0 ? matches.length / qWords.length : 0;

  if (ratio === 1) return 60; // all words match (different order)
  if (ratio >= 0.75) return 35; // 75%+ words match
  if (ratio >= 0.5) return 15; // 50%+ words match
  if (ratio >= 0.25) return 4; // some words match
  return 0;
}

// ════════════════════════════════════════════════════════════════
// FACTOR 4 — ARTIST MATCH
// ════════════════════════════════════════════════════════════════
function artistMatchScore(artist: string, query: string): number {
  if (!artist) return 0;

  // User typed the artist name in the query
  const firstArtist = artist.split(",")[0].trim().toLowerCase();
  if (query.includes(firstArtist)) return 25;

  // Check any listed artist (multi-artist songs)
  if (artist.split(",").some((a) => query.includes(a.trim().toLowerCase())))
    return 15;

  // Partial word match: individual artist words appear in query
  const qWords = query.split(/\s+/);
  const artistWords = artist.toLowerCase().split(/[\s,]+/);
  const matches = qWords.filter((w) => w.length > 2 && artistWords.includes(w));
  return matches.length * 8;
}

// ════════════════════════════════════════════════════════════════
// FACTOR 5 — KNOWN ARTIST AUTHORITY
// If the song artist is a major/known artist, it is almost certainly
// the original recording, not a cover.
// ════════════════════════════════════════════════════════════════



function knownArtistBonus(songArtist: string, query: string): number {
  const a = songArtist.toLowerCase();

  const isKnownInt = MAJOR_INTERNATIONAL_ARTISTS.some((ka) =>
    a.includes(ka),
  );
  const isKnownIndian = MAJOR_INDIAN_ARTISTS.some((ka) => a.includes(ka));

  if (!isKnownInt && !isKnownIndian) return 0;

  // Does the query also mention this artist's name?
  const artistFirstWord = a.split(/[\s,]+/)[0];
  const queryMentionsArtist = query.includes(artistFirstWord);

  // Known artist AND query mentions them = very high confidence it's the original
  if (queryMentionsArtist) return 30;
  // Known artist even without name in query = probably original
  return 15;
}



// ════════════════════════════════════════════════════════════════
// FACTOR 7 — LANGUAGE PREFERENCE
// ════════════════════════════════════════════════════════════════
function languageScore(
  songLang: string,
  preferredLang?: string,
  intentContext?: SearchIntentContext,
): number {
  const sLang = (songLang || "").toLowerCase();
  const explicit =
    intentContext?.explicitLanguage?.toLowerCase() ||
    intentContext?.language?.toLowerCase();
  const allowed = intentContext?.allowedLanguages?.length
    ? new Set(intentContext.allowedLanguages.map((l) => l.toLowerCase()))
    : explicit
      ? new Set([explicit])
      : null;

  if (allowed && sLang) {
    if (allowed.has(sLang)) return 95;
    if (sLang !== "unknown") return -240;
  }

  if (intentContext?.isInternationalQuery && sLang) {
    if (sLang === "english" || sLang === "korean" || sLang === "spanish") return 30;
    // Do not penalize "instrumental" for international orchestral film scores (e.g. Hans Zimmer)
    if (sLang !== "unknown" && sLang !== "instrumental") return -120;
  }

  if (!preferredLang || !sLang) return 0;
  if (sLang === preferredLang) return 20;
  if (sLang === "english") return 5;
  return 0;
}

// ── HELPER ────────────────────────────────────────────────────
function clean(str: string): string {
  return (str || "").toLowerCase().trim();
}

// ════════════════════════════════════════════════════════════════
// CANONICAL DEDUPLICATION
// Removes duplicate tracks across soundtrack/single re-uploads where
// JioSaavn swaps artist ordering, appends `(From "Movie")`, or appends
// `- Hindi` / `- Telugu` language tags. Preserves distinct mixes/versions.
// ════════════════════════════════════════════════════════════════
function normalizeDedupTitle(name: string): string {
  return (name || "")
    .toLowerCase()
    .replace(/\(\s*from\s+[^)]+\)/gi, "")
    .replace(/\[\s*from\s+[^\]]+\]/gi, "")
    .replace(/\bfrom\s+"[^"]+"/gi, "")
    .replace(/\(\s*official[^)]*\)/gi, "")
    .replace(/\[\s*official[^\]]*\]/gi, "")
    .replace(/\bofficial\s*(?:music\s*|lyric\s*|audio\s*)?video\b/gi, "")
    .replace(/\bofficial\s*audio\b/gi, "")
    .replace(/\bfull\s*song\b/gi, "")
    .replace(/\s*[-–—]\s*(?:hindi|tamil|telugu|malayalam|kannada|punjabi|english|bengali|marathi)\s*$/i, "")
    .replace(/\(.*?\)/g, (m) =>
      /(lofi|lo-fi|slowed|reverb|remix|unplugged|acoustic|live|reprise|instrumental|sped up)/i.test(m)
        ? ` ${m.replace(/[^a-z0-9]/g, "")} `
        : "",
    )
    .replace(/\[.*?\]/g, "")
    .replace(/[^a-z0-9]/g, "")
    .trim();
}

function getNormalizedArtistTokens(artists: string): string[] {
  return Array.from(
    new Set(
      (artists || "")
        .toLowerCase()
        .split(/[,/&]+|\b(?:feat|ft|featuring)\b/i)
        .map((a) => a.trim())
        .filter((a) => a.length > 1 && a !== "various artists"),
    ),
  ).sort();
}

function shouldKeepReplacement(
  existing: RankedSong,
  candidate: RankedSong,
  preferredLang?: string,
): boolean {
  const pref = (preferredLang || "").toLowerCase().trim();
  if (pref) {
    const exMatch = (existing.language || "").toLowerCase() === pref;
    const candMatch = (candidate.language || "").toLowerCase() === pref;
    if (candMatch && !exMatch && candidate.playCount >= existing.playCount * 0.4) {
      return true;
    }
    if (exMatch && !candMatch && existing.playCount >= candidate.playCount * 0.4) {
      return false;
    }
  }
  if (candidate.playCount !== existing.playCount) {
    return candidate.playCount > existing.playCount;
  }
  return Boolean(candidate.streamUrl) && !existing.streamUrl;
}

export function deduplicateResults(
  songs: RankedSong[],
  preferredLang?: string,
): RankedSong[] {
  const groupsByTitle = new Map<string, { song: RankedSong; artistTokens: string[] }[]>();
  const deduped: RankedSong[] = [];

  for (const song of songs) {
    const titleKey = normalizeDedupTitle(song.name);
    const artistTokens = getNormalizedArtistTokens(song.primaryArtists);

    if (!titleKey) {
      deduped.push(song);
      continue;
    }

    const bucket = groupsByTitle.get(titleKey);
    if (!bucket) {
      groupsByTitle.set(titleKey, [{ song, artistTokens }]);
      continue;
    }

    // Match if sorted artist sets are identical OR share a primary artist with compatible duration
    const matchIdx = bucket.findIndex((entry) => {
      if (
        entry.artistTokens.length > 0 &&
        artistTokens.length > 0 &&
        entry.artistTokens.join("|") === artistTokens.join("|")
      ) {
        return true;
      }
      const sharesArtist = artistTokens.some((t) => entry.artistTokens.includes(t));
      if (!sharesArtist) return false;
      const d1 = Number(entry.song.duration) || 0;
      const d2 = Number(song.duration) || 0;
      return d1 === 0 || d2 === 0 || Math.abs(d1 - d2) <= 8;
    });

    if (matchIdx === -1) {
      bucket.push({ song, artistTokens });
    } else if (shouldKeepReplacement(bucket[matchIdx].song, song, preferredLang)) {
      bucket[matchIdx] = { song, artistTokens };
    }
  }

  for (const bucket of groupsByTitle.values()) {
    for (const entry of bucket) {
      deduped.push(entry.song);
    }
  }

  return deduped;
}

// ════════════════════════════════════════════════════════════════
// KNOWN SONGS — song title → canonical artist
// When the user searches one of these, we inject the artist name
// into the JioSaavn query so the wrapper actually returns the
// original (it's buried without the artist name in the query).
// ════════════════════════════════════════════════════════════════
export const KNOWN_SONGS: Record<string, string> = {
  // English
  "shape of you": "Ed Sheeran",
  "blinding lights": "The Weeknd",
  starboy: "The Weeknd",
  "save your tears": "The Weeknd",
  "die for you": "The Weeknd",
  stay: "The Kid Laroi Justin Bieber",
  "bad guy": "Billie Eilish",
  "birds of a feather": "Billie Eilish",
  lovely: "Billie Eilish",
  "drivers license": "Olivia Rodrigo",
  levitating: "Dua Lipa",
  "anti-hero": "Taylor Swift",
  "cruel summer": "Taylor Swift",
  "love story": "Taylor Swift",
  "as it was": "Harry Styles",
  flowers: "Miley Cyrus",
  "easy on me": "Adele",
  hello: "Adele",
  "rolling in the deep": "Adele",
  "someone like you": "Adele",
  perfect: "Ed Sheeran",
  "thinking out loud": "Ed Sheeran",
  photograph: "Ed Sheeran",
  "castle on the hill": "Ed Sheeran",
  espresso: "Sabrina Carpenter",
  "die with a smile": "Lady Gaga Bruno Mars",
  "heat waves": "Glass Animals",
  "until i found you": "Stephen Sanchez",
  "night changes": "One Direction",
  "gods plan": "Drake",
  "god's plan": "Drake",
  "one dance": "Drake",
  despacito: "Luis Fonsi",
  believer: "Imagine Dragons",
  faded: "Alan Walker",
  closer: "The Chainsmokers",
  peaches: "Justin Bieber",
  "good 4 u": "Olivia Rodrigo",
  "new rules": "Dua Lipa",
  "dont start now": "Dua Lipa",
  "watermelon sugar": "Harry Styles",
  butter: "BTS",
  dynamite: "BTS",
  // Movie OSTs
  "zeus law": "Ludwig Goransson",
  "zeus's law": "Ludwig Goransson",
  sirens: "Travis Scott",
  "when i'm home": "Ludwig Goransson",
  "katchi sera": "Sai Abhyankkar",
  illuminati: "Sushin Shyam",
  hukum: "Anirudh Ravichander",
  "arabic kuthu": "Anirudh Ravichander",
  // Hindi
  kesariya: "Arijit Singh",
  "tum hi ho": "Arijit Singh",
  "channa mereya": "Arijit Singh",
  "ae dil hai mushkil": "Arijit Singh",
  bekhayali: "Sachet Tandon",
  kabira: "Rekha Bhardwaj",
  // Tamil
  kannazhaga: "Sid Sriram",
  kuththu: "Anirudh Ravichander",
  "vaathi coming": "Anirudh Ravichander",
  mersalaayitten: "Anirudh Ravichander",
  "aalaporaan tamizhan": "Anirudh Ravichander",
  "beast mode": "Anirudh Ravichander",
  "naalo nagaram": "Anirudh Ravichander",
  "venpani malare": "Sid Sriram",
};

// Returns the known artist for a query, or null
export function getKnownArtist(query: string): string | null {
  return KNOWN_SONGS[query.trim().toLowerCase()] ?? null;
}

// ════════════════════════════════════════════════════════════════
// KNOWN SONG IDs — verified JioSaavn IDs for global/OST tracks
// bypassed by US geo-filtered search indexes. Fetched directly via
// song.getDetails (works cleanly across regions) & cached into SongCatalog.
// ════════════════════════════════════════════════════════════════
export const KNOWN_SONG_IDS: Record<string, string[]> = {
  "shape of you": ["icJam_5l", "wwSCc15h"],
  "blinding lights": ["pizXlfUB", "fW-Mxsnu"],
  starboy: ["Paem2Kf1", "TcDP-KUl"],
  "save your tears": ["XaFAVKX2", "tvxo4Jm0"],
  "die for you": ["9q41tYDn", "TnHcBrKF"],
  perfect: ["6o8JoQ8b", "6Ieb-v4w"],
  "thinking out loud": ["nEWeuLEj", "szuGlu5K"],
  photograph: ["fiKH_VC6", "CBGvoIP8"],
  "cruel summer": ["4SQmljgZ", "muzHncaf"],
  "anti-hero": ["vfmUBh3t", "vc6iNp0N"],
  "love story": ["nHDf12VC", "cI09igfS"],
  "as it was": ["FKxcUXFT", "It96yG1r"],
  "watermelon sugar": ["N34NxTO9"],
  espresso: ["BhKP6P-H"],
  "birds of a feather": ["JR8ew5Yw"],
  lovely: ["vXGLrsk-"],
  "bad guy": ["LxoF7_Q8", "v0OogPk7"],
  "die with a smile": ["VaNhRJHr"],
  stay: ["kd8JSDbB", "0Ke627qR"],
  peaches: ["o1qyko3N"],
  levitating: ["_w-V_N2t"],
  flowers: ["qM1qDx-m"],
  believer: ["BeXBcbVK"],
  faded: ["1xqHQw3J"],
  closer: ["QUNHFVVV", "Pf5IqYMQ"],
  despacito: ["JK8KEyhS"],
  "heat waves": ["b3M8628c"],
  "gods plan": ["8uiZgDz5"],
  "god's plan": ["8uiZgDz5"],
  "one dance": ["xKlnh38y"],
  "night changes": ["_J5iTI6U"],
  "drivers license": ["xkoVQ_D_"],
  "until i found you": ["gJgT-Dhm"],
  evergreen: ["l4X55zqD"],
  "richy mitch": ["l4X55zqD"],
  interstellar: ["zE7xkeuM"],
  oppenheimer: ["tKdsP4At"],
  "the weeknd": ["pizXlfUB", "Paem2Kf1", "XaFAVKX2", "9q41tYDn"],
  weeknd: ["pizXlfUB", "Paem2Kf1", "XaFAVKX2", "9q41tYDn"],
  "ed sheeran": ["icJam_5l", "6o8JoQ8b", "fiKH_VC6", "nEWeuLEj"],
  "taylor swift": ["4SQmljgZ", "nHDf12VC", "vfmUBh3t", "cI09igfS"],
  "billie eilish": ["JR8ew5Yw", "LxoF7_Q8", "vXGLrsk-"],
  "harry styles": ["FKxcUXFT", "N34NxTO9"],
  "sabrina carpenter": ["BhKP6P-H"],
  "justin bieber": ["kd8JSDbB", "o1qyko3N"],
  "dua lipa": ["_w-V_N2t"],
  drake: ["8uiZgDz5", "xKlnh38y"],
  "bruno mars": ["VaNhRJHr"],
  "christopher nolan": ["zE7xkeuM", "tKdsP4At"],
  nolan: ["zE7xkeuM", "tKdsP4At"],
};

export function getKnownSongIds(query: string): string[] {
  const cleanQ = query.trim().toLowerCase();
  if (!cleanQ) return [];
  if (KNOWN_SONG_IDS[cleanQ]) return KNOWN_SONG_IDS[cleanQ];

  const ids = new Set<string>();
  for (const [key, list] of Object.entries(KNOWN_SONG_IDS)) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`\\b${escaped}\\b`, "i").test(cleanQ)) {
      for (const id of list) ids.add(id);
    }
    if (ids.size >= 6) break;
  }
  return Array.from(ids).slice(0, 6);
}

// ════════════════════════════════════════════════════════════════
// MULTI-QUERY BUILDER
// ════════════════════════════════════════════════════════════════
export function correctTypos(query: string): string {
  const enhanced = correctTypoEnhanced(query);
  const lower = enhanced.trim().toLowerCase();
  if (!lower) return query;

  // Exact correction
  if (PHONETIC_CORRECTIONS[lower]) return PHONETIC_CORRECTIONS[lower];

  // Word-boundary replacement only (prevents substring mangling like "arabian" -> "arabic kuthuian")
  for (const [wrong, correct] of Object.entries(PHONETIC_CORRECTIONS)) {
    const escaped = wrong.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const rx = new RegExp(`\\b${escaped}\\b`, "i");
    if (rx.test(lower)) {
      return lower.replace(rx, correct).trim();
    }
  }
  return enhanced;
}

export function buildSearchQueries(query: string): {
  queries: string[];
  knownArtist: string | null;
} {
  const trimmed = query.trim();
  const corrected = correctTypos(trimmed);
  const q = corrected;
  const qLower = q.toLowerCase();
  // Start with corrected query; if different from original, add original too
  const queries: string[] = [q];
  if (qLower !== trimmed.toLowerCase()) {
    queries.push(trimmed);
  }

  // ── KNOWN SONG: inject artist name ───────────────────────────
  const knownArtist = getKnownArtist(qLower);
  if (
    knownArtist &&
    !qLower.includes(knownArtist.toLowerCase().split(" ")[0])
  ) {
    queries.push(`${q} ${knownArtist}`);
  }

  // Only append "<q> songs" when user named a known artist (never hijack exact single-word song titles like "Evergreen" with playlist compilations)
  const wordCount = q.split(/\s+/).filter(Boolean).length;
  if (wordCount === 1 && knownArtist) {
    queries.push(`${q} songs`);
  }

  return { queries, knownArtist };
}

// ════════════════════════════════════════════════════════════════
// NEW EXPORTS — used by the search route
// ════════════════════════════════════════════════════════════════
export function rankSongs<T extends RankedSong>(
  songs: T[],
  query: string,
  preferLang?: string,
  knownArtist?: string,
  userContext?: UserPersonalizationContext,
  intentContext?: SearchIntentContext,
): T[] {
  return rankSearchResults(
    songs,
    query,
    preferLang,
    knownArtist,
    userContext,
    intentContext,
  ) as T[];
}

export function dedupSongs<T extends RankedSong>(
  songs: T[],
  preferredLang?: string,
): T[] {
  return deduplicateResults(songs, preferredLang) as T[];
}
