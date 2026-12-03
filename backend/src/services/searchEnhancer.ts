import {
  searchSongs,
  searchAlbums,
  searchArtists,
  searchCatalogSongs,
  normalizeSongsToCanonical,
  isSpamOrLabelArtist,
  JioSaavnSong,
} from "./jiosaavn.js";
import { deduplicateResults } from "./searchRanker.js";
import { redisGet, redisSet } from "./redis.js";
import { ARTIST_DICT } from "../data/artistDictionary.js";
import { BLACKLISTED_LABELS } from "./scoringUtils.js";
import {
  DIRECTOR_DICT,
  ACTOR_GRAPH,
  MOVIE_DICT,
  correctTypoEnhanced,
} from "../data/entityDictionary.js";
import { getTelemetryScoreBoost } from "./telemetryStore.js";

// ── L1 in-memory cache (process-level, survives Redis blips) ────────────────
const L1_TTL_MS = 45_000; // 45 s
const L1_MAX = 150;
const l1Cache = new Map<string, { result: any; ts: number }>();
function l1Get(key: string) {
  const entry = l1Cache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > L1_TTL_MS) {
    l1Cache.delete(key);
    return null;
  }
  return entry.result;
}
function l1Set(key: string, result: any) {
  if (l1Cache.size >= L1_MAX) l1Cache.delete(l1Cache.keys().next().value!);
  l1Cache.set(key, { result, ts: Date.now() });
}

// ── Actor to Artist/Keyword Mapping ──
const ACTOR_DICT: Record<string, string[]> = {
  vijay: ["Anirudh Ravichander", "Thalapathy Vijay", "A.R. Rahman"],
  thalapathy: ["Anirudh Ravichander", "Thalapathy Vijay", "A.R. Rahman"],
  "thalapathy vijay": ["Anirudh Ravichander", "Thalapathy Vijay"],
  ajith: ["Anirudh Ravichander", "Yuvan Shankar Raja", "Ajith Kumar"],
  "ajith kumar": ["Anirudh Ravichander", "Yuvan Shankar Raja", "Ajith Kumar"],
  rajinikanth: ["A.R. Rahman", "Anirudh Ravichander", "Rajinikanth"],
  rajini: ["A.R. Rahman", "Anirudh Ravichander", "Rajinikanth"],
  kamal: ["Kamal Haasan", "Anirudh Ravichander", "Ilaiyaraaja"],
  "kamal haasan": ["Kamal Haasan"],
  surya: ["Suriya", "Harris Jayaraj", "G.V. Prakash Kumar"],
  suriya: ["Suriya", "Harris Jayaraj", "G.V. Prakash Kumar"],
  karthi: ["Yuvan Shankar Raja"],
  dhanush: ["Anirudh Ravichander", "Dhanush"],
  str: ["Silambarasan TR", "Yuvan Shankar Raja", "A.R. Rahman"],
  simbu: ["Silambarasan TR", "Yuvan Shankar Raja", "A.R. Rahman"],
  "allu arjun": ["Devi Sri Prasad", "S.Thaman", "Allu Arjun"],
  "ram charan": ["S.Thaman", "Devi Sri Prasad", "Ram Charan"],
  jrntr: ["Jr NTR", "Anirudh Ravichander"],
  "jr ntr": ["Jr NTR", "Anirudh Ravichander"],
  prabhas: ["Prabhas", "Ravi Basrur"],
  yash: ["Ravi Basrur", "Yash"],
  srk: ["Shah Rukh Khan", "Pritam", "Vishal-Shekhar", "Arijit Singh"],
  "shah rukh khan": ["Shah Rukh Khan", "Pritam", "Vishal-Shekhar"],
  "salman khan": ["Salman Khan", "Sajid-Wajid"],
  salman: ["Salman Khan"],
  "aamir khan": ["Aamir Khan", "Pritam", "A.R. Rahman"],
  hrithik: ["Hrithik Roshan", "Vishal-Shekhar"],
  "hrithik roshan": ["Hrithik Roshan"],
  "ranbir kapoor": ["Ranbir Kapoor", "Pritam", "Arijit Singh"],
  ranbir: ["Ranbir Kapoor", "Pritam", "Arijit Singh"],
  "ranveer singh": ["Ranveer Singh"],
  "akshay kumar": ["Akshay Kumar"],
  dq: ["Dulquer Salmaan", "Gopi Sundar"],
  "dulquer salmaan": ["Dulquer Salmaan"],
  fahadh: ["Fahadh Faasil", "Sushin Shyam"],
  "fahadh faasil": ["Fahadh Faasil"],
  mohanlal: ["Mohanlal"],
  nolan: ["Ludwig Goransson", "Hans Zimmer"],
  "christopher nolan": ["Ludwig Goransson", "Hans Zimmer"],
  lokesh: ["Anirudh Ravichander"],
  "lokesh kanagaraj": ["Anirudh Ravichander"],
  nelson: ["Anirudh Ravichander"],
  "nelson dilipkumar": ["Anirudh Ravichander"],
  atlee: ["Anirudh Ravichander", "A.R. Rahman"],
  "mani ratnam": ["A.R. Rahman"],
};

// ── Project Code Dictionary ──
const PROJECT_DICT: Record<
  string,
  { movie?: string; actor?: string; isRecent?: boolean }
> = {
  odyssey: { movie: "The Odyssey", isRecent: true },
  "the odyssey": { movie: "The Odyssey", isRecent: true },
  coolie: { movie: "Coolie", actor: "rajinikanth", isRecent: true },
  leo: { movie: "Leo", actor: "vijay", isRecent: true },
  jailer: { movie: "Jailer", actor: "rajinikanth", isRecent: true },
  "hit 3": { movie: "HIT 3", isRecent: true },
  aa23: { movie: "pushpa 2", actor: "allu arjun", isRecent: true },
  "pushpa 2": { movie: "pushpa 2", actor: "allu arjun", isRecent: true },
  t69: { actor: "vijay", isRecent: true },
  "thalapathy 69": { actor: "vijay", isRecent: true },
  t68: { movie: "goat", actor: "vijay", isRecent: true },
  "thalapathy 68": { movie: "goat", actor: "vijay", isRecent: true },
  ssmb29: { actor: "mahesh babu", isRecent: true },
  rc16: { actor: "ram charan", isRecent: true },
  "game changer": {
    movie: "game changer",
    actor: "ram charan",
    isRecent: true,
  },
  ntr31: { actor: "jr ntr", isRecent: true },
  devara: { movie: "devara", actor: "jr ntr", isRecent: true },
  toxic: { movie: "toxic", actor: "yash", isRecent: true },
  kanguva: { movie: "kanguva", actor: "suriya", isRecent: true },
  vidaamuyarchi: { movie: "vidaamuyarchi", actor: "ajith", isRecent: true },
  "good bad ugly": { movie: "good bad ugly", actor: "ajith", isRecent: true },
  kalki: { movie: "kalki 2898 ad", actor: "prabhas", isRecent: true },
  "kalki 2898 ad": { movie: "kalki 2898 ad", actor: "prabhas", isRecent: true },
};

// ── Mood tokens ──
const MOOD_MAP: Record<string, string> = {
  sad: "sad",
  dukhi: "sad",
  heartbreak: "sad",
  broken: "sad",
  emotional: "sad",
  cry: "sad",
  crying: "sad",
  pain: "sad",
  miss: "sad",
  happy: "happy",
  khush: "happy",
  celebration: "happy",
  fun: "happy",
  romantic: "romantic",
  love: "romantic",
  pyaar: "romantic",
  ishq: "romantic",
  romance: "romantic",
  party: "party",
  dance: "party",
  club: "party",
  bass: "party",
  chill: "chill",
  relax: "chill",
  calm: "chill",
  peaceful: "chill",
  lofi: "chill",
  "lo-fi": "chill",
  sleep: "chill",
  workout: "workout",
  gym: "workout",
  motivation: "workout",
  motivational: "workout",
  pump: "workout",
  energy: "workout",
  devotional: "devotional",
  bhakti: "devotional",
  prayer: "devotional",
  angry: "angry",
  rage: "angry",
  drive: "drive",
  road: "drive",
  travel: "drive",
  rain: "rain",
  monsoon: "rain",
  barish: "rain",
  mazhai: "rain",
};

const BGM_KEYWORDS = [
  "bgm",
  "background",
  "instrumental",
  "theme",
  "ost",
  "score",
  "ringtone",
  "karaoke",
  "no vocals",
  "music only",
];
const VERSION_KEYWORDS: Record<string, string> = {
  remix: "remix",
  lofi: "lofi",
  "lo-fi": "lofi",
  mashup: "mashup",
  unplugged: "unplugged",
  acoustic: "acoustic",
  live: "live",
  reprise: "reprise",
  cover: "cover",
  slowed: "slowed",
  reverb: "reverb",
  "slowed reverb": "slowed reverb",
};

const LANGUAGE_MAP: Record<string, string> = {
  hindi: "Hindi",
  bollywood: "Hindi",
  tamil: "Tamil",
  kollywood: "Tamil",
  telugu: "Telugu",
  tollywood: "Telugu",
  kannada: "Kannada",
  sandalwood: "Kannada",
  malayalam: "Malayalam",
  mollywood: "Malayalam",
  punjabi: "Punjabi",
  panjabi: "Punjabi",
  bengali: "Bengali",
  marathi: "Marathi",
  gujarati: "Gujarati",
  english: "English",
  eng: "English",
  hollywood: "English",
  international: "English",
  western: "English",
  korean: "Korean",
  kpop: "Korean",
  spanish: "Spanish",
  latin: "Spanish",
  japanese: "Japanese",
  bhojpuri: "Bhojpuri",
  rajasthani: "Rajasthani",
  odia: "Odia",
  oriya: "Odia",
};

const GENRE_MAP: Record<string, string> = {
  pop: "pop",
  rock: "rock",
  metal: "metal",
  "hip hop": "hip hop",
  hiphop: "hip hop",
  rap: "rap",
  edm: "edm",
  electronic: "edm",
  house: "edm",
  techno: "edm",
  phonk: "phonk",
  rnb: "rnb",
  "r&b": "rnb",
  jazz: "jazz",
  indie: "indie",
  country: "country",
  kpop: "kpop",
  sufi: "sufi",
  ghazal: "ghazal",
  classical: "classical",
};

const JUNK_KEYWORDS = [
  "slowed",
  "reverb",
  "sped up",
  "mashup",
  "dj",
  "remix",
  "lofi",
  "8d",
  "3d",
  "instrumental",
  "type beat",
  "ringtone",
  "bass boosted",
  "tiktok version",
  "mix",
  "dj mix",
  "instrumental version",
  "lofi version",
];

const COVER_KEYWORDS = [
  "cover",
  "fan version",
  "karaoke",
  "female version",
  "male version",
  "recreated",
  "rendition",
  "tribute",
  "acoustic cover",
  "studio version",
  "vocal cover",
  "piano cover",
  "recreation",
  "unofficial",
  "fan made",
  "remake",
  "reprise (cover)",
  "piano version",
];
const OFFICIAL_LABELS = [
  "warner",
  "universal",
  "sony",
  "atlantic",
  "columbia",
  "republic",
  "interscope",
  "rca",
  "epic",
  "capitol",
  "emi",
  "bmg",
  "t-series",
  "zee music",
  "yash raj",
  "saregama",
  "tips",
  "eros",
  "venus",
  "asylum",
  "big machine",
  "harvest",
  "island",
  "polydor",
  "virgin",
  "arista",
  "bad boy",
  "def jam",
  "geffen",
  "motown",
  "pavement",
  "rhino",
  "syco",
  "v2",
  "wind-up",
];

const WORLD_CLASS_HITS: Record<string, string> = {
  "shape of you": "Ed Sheeran",
  despacito: "Luis Fonsi",
  stay: "Justin Bieber",
  "blinding lights": "The Weeknd",
  perfect: "Ed Sheeran",
  believer: "Imagine Dragons",
  lovely: "Billie Eilish",
  faded: "Alan Walker",
  "let me love you": "Justin Bieber",
  closer: "The Chainsmokers",
};

// ─── INTENT TYPES ────────────────────────────────────────────────────────────
export type IntentType =
  | "specific_song"
  | "artist_songs"
  | "movie_songs"
  | "mood_playlist"
  | "era_songs"
  | "genre_songs"
  | "bgm_search"
  | "language_top"
  | "actor_songs"
  | "director_songs"
  | "mixed";

export interface ParsedQuery {
  originalQuery: string;
  normalizedQuery: string;
  intent: IntentType;
  expandedQueries: string[];
  entities: {
    artist: string | null;
    artistConfidence: number;
    movie: string | null;
    director: string | null;
    actor: string | null;
    year: number | null;
    yearRange: [number, number] | null;
    mood: string | null;
    language: string | null;
    genre: string | null;
    format: string | null; // 'bgm'|'remix'|'lofi' etc
    songName: string | null;
    isRecent: boolean;
    relatedMovies?: string[];
    relatedArtists?: string[];
  };
  displayContext: string;
}

const MOOD_QUERIES_BY_LANG: Record<string, Record<string, string[]>> = {
  english: {
    sad: ["Lewis Capaldi Someone You Loved", "Billie Eilish lovely", "Adele Someone Like You", "Olivia Rodrigo drivers license"],
    romantic: ["Ed Sheeran Perfect", "Bruno Mars Die With A Smile", "Taylor Swift Lover", "Stephen Sanchez Until I Found You"],
    party: ["Dua Lipa Levitating", "The Weeknd Blinding Lights", "Mark Ronson Uptown Funk", "Calvin Harris Summer"],
    chill: ["Billie Eilish BIRDS OF A FEATHER", "The Neighbourhood Sweater Weather", "Lana Del Rey Summertime Sadness", "Post Malone Circles"],
    workout: ["Eminem Lose Yourself", "Imagine Dragons Believer", "The Weeknd Starboy", "Kanye West Stronger"],
    drive: ["The Weeknd Blinding Lights", "Harry Styles As It Was", "The Kid LAROI STAY", "Miley Cyrus Flowers"],
    happy: ["Sabrina Carpenter Espresso", "Pharrell Williams Happy", "Harry Styles Watermelon Sugar", "Dua Lipa Dance The Night"],
    rain: ["Adele Set Fire to the Rain", "Coldplay Yellow", "Coldplay Fix You", "Bruno Mars Talking to the Moon"],
  },
  hindi: {
    sad: ["arijit singh sad songs", "channa mereya", "agar tum saath ho", "tum hi ho"],
    romantic: ["arijit singh romantic", "kesariya", "tum hi ho", "raataan lambiyan"],
    party: ["bollywood party songs", "badshah hits", "yo yo honey singh hits", "apna time aayega"],
    chill: ["arijit singh lofi", "ilahi", "kabira", "kun faya kun"],
    workout: ["apna time aayega", "dangal title track", "ziddi dil", "bhaag milkha"],
    drive: ["ilahi", "dil chahta hai", "safarnama", "khwabon ke parindey"],
    happy: ["gallan goodiyaan", "badtameez dil", "kar gayi chull", "nashe si chadh gayi"],
    rain: ["barish bollywood", "tip tip barsa paani", "rimjhim gire sawan", "kabhi jo baadal barse"],
  },
  tamil: {
    sad: ["po nee po", "kanave kanave", "yuvan sad songs", "anirudh sad songs"],
    romantic: ["munbe vaa", "vaseegara", "ennodu nee irundhaal", "hosanna"],
    party: ["vaathi coming", "arabic kuthu", "naa ready", "rowdy baby"],
    chill: ["new york nagaram", "netru aval irundhal", "thalli pogathey"],
    workout: ["beast mode", "hukum", "badass leo", "vikram title track"],
    drive: ["neethane", "life of ram", "katchi sera"],
  },
  telugu: {
    sad: ["telugu sad songs", "em sandeham ledu", "arjun reddy sad"],
    romantic: ["butta bomma", "samajavaragamana", "inkem inkem", "srivalli"],
    party: ["pushpa pushpa", "oo antava", "ramuloo ramulaa", "naatu naatu"],
    workout: ["dhruva title song", "bheemla nayak", "naatu naatu"],
  },
  punjabi: {
    sad: ["b praak sad songs", "qismat", "filhaal"],
    romantic: ["ap dhillon excuse", "diljit dosanjh lover", "tera ban jaunga"],
    party: ["diljit dosanjh hits", "karan aujla hits", "ap dhillon hits", "brown munde"],
    workout: ["sidhu moosewala hits", "shubh elevated", "karan aujla hits"],
  },
};

const LANGUAGE_TOP_SEEDS: Record<string, string[]> = {
  english: [
    "The Weeknd Blinding Lights",
    "Ed Sheeran Shape of You",
    "Sabrina Carpenter Espresso",
    "Taylor Swift Cruel Summer",
    "Bruno Mars Die With A Smile",
    "Billie Eilish BIRDS OF A FEATHER",
  ],
  punjabi: [
    "Diljit Dosanjh",
    "Karan Aujla",
    "AP Dhillon",
    "Sidhu Moosewala",
  ],
  hindi: [
    "Arijit Singh best songs",
    "hindi trending songs",
    "bollywood hits",
    "Pritam hits",
  ],
  tamil: [
    "Anirudh Ravichander hits",
    "tamil trending songs",
    "A.R. Rahman tamil",
    "Sai Abhyankkar",
  ],
  telugu: [
    "telugu trending songs",
    "Devi Sri Prasad",
    "S. Thaman telugu",
    "Pushpa 2",
  ],
  malayalam: [
    "malayalam trending songs",
    "Sushin Shyam",
    "Aavesham songs",
    "Hesham Abdul Wahab",
  ],
  kannada: [
    "kannada trending songs",
    "KGF songs",
    "Kantara songs",
    "Arjun Janya",
  ],
  korean: ["BTS Dynamite", "BLACKPINK", "Jungkook Seven", "NewJeans Super Shy"],
  spanish: ["Luis Fonsi Despacito", "Bad Bunny", "Rosalia", "Shakira hits"],
};

const GENRE_ANCHOR_QUERIES: Record<string, Record<string, string[]>> = {
  pop: {
    english: ["The Weeknd Blinding Lights", "Dua Lipa Levitating", "Taylor Swift Cruel Summer", "Sabrina Carpenter Espresso"],
    hindi: ["bollywood pop hits", "Arijit Singh", "Armaan Malik", "Darshan Raval"],
    default: ["Dua Lipa Levitating", "Sabrina Carpenter Espresso", "The Weeknd Blinding Lights", "Harry Styles As It Was"],
  },
  rock: {
    english: ["Linkin Park In The End", "Queen Bohemian Rhapsody", "Imagine Dragons Believer", "Coldplay Yellow"],
    hindi: ["rock on", "sadda haq", "nadaan parinde", "alvida metro"],
    default: ["Linkin Park In The End", "Imagine Dragons Believer", "Queen Bohemian Rhapsody", "Coldplay Viva La Vida"],
  },
  "hip hop": {
    english: ["Eminem Lose Yourself", "Kendrick Lamar HUMBLE", "Drake Gods Plan", "Travis Scott FEIN"],
    hindi: ["DIVINE hits", "Seedhe Maut", "Raftaar", "KR$NA"],
    default: ["Eminem Lose Yourself", "Kendrick Lamar HUMBLE", "Drake Gods Plan", "Travis Scott"],
  },
  rap: {
    english: ["Eminem Lose Yourself", "Eminem Rap God", "Kendrick Lamar Not Like Us", "Travis Scott"],
    hindi: ["DIVINE", "KR$NA", "Seedhe Maut", "Raftaar"],
    default: ["Eminem Lose Yourself", "Kendrick Lamar HUMBLE", "Drake Gods Plan", "Eminem"],
  },
  edm: {
    default: ["Alan Walker Faded", "The Chainsmokers Closer", "Avicii Wake Me Up", "Calvin Harris Summer"],
  },
  phonk: {
    default: ["INTERWORLD METAMORPHOSIS", "Kordhell Murder In My Mind", "phonk drift"],
  },
  kpop: {
    default: ["BTS Dynamite", "BLACKPINK Pink Venom", "Jungkook Seven", "KATSEYE Gabriela"],
  },
  lofi: {
    english: ["lofi chill beats", "Billie Eilish ocean eyes", "Joji Slow Dancing in the Dark"],
    hindi: ["hindi lofi", "arijit singh lofi", "kesariya lofi"],
    default: ["lofi chill beats", "hindi lofi", "Joji Slow Dancing in the Dark"],
  },
  jazz: { default: ["Frank Sinatra Fly Me To The Moon", "Norah Jones", "Miles Davis"] },
  metal: { default: ["Metallica Enter Sandman", "Linkin Park Numb", "System Of A Down Chop Suey"] },
  indie: {
    english: ["Arctic Monkeys Do I Wanna Know", "Tame Impala", "Vance Joy Riptide"],
    hindi: ["Prateek Kuhad", "Anuv Jain", "When Chai Met Toast"],
    default: ["Arctic Monkeys", "Anuv Jain", "Prateek Kuhad", "The Neighbourhood"],
  },
  rnb: { default: ["The Weeknd Die For You", "SZA Kill Bill", "Bruno Mars Leave The Door Open"] },
  country: { default: ["Morgan Wallen", "Luke Combs", "Taylor Swift Love Story"] },
  sufi: { default: ["Kun Faya Kun", "Tere Bina", "Nusrat Fateh Ali Khan", "Arziyan"] },
  ghazal: { default: ["Jagjit Singh ghazals", "Mehdi Hassan", "Pankaj Udhas"] },
  classical: { default: ["indian classical instrumental", "Pandit Ravi Shankar", "Zakir Hussain"] },
};

export function parseQuery(raw: string, preferredLang?: string): ParsedQuery {
  const originalQuery = raw.trim();

  // Run typo resilience and entity normalization
  const correctedRaw = correctTypoEnhanced(originalQuery);

  const lower = correctedRaw
    .toLowerCase()
    .replace(/[^a-z0-9\s\-'.]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const words = lower.split(/\s+/);

  let artist: string | null = null;
  let artistConfidence = 0;
  let movie: string | null = null;
  let director: string | null = null;
  let year: number | null = null;
  let yearRange: [number, number] | null = null;
  let mood: string | null = null;
  let language: string | null = null;
  let genre: string | null = null;
  let format: string | null = null;
  let isRecent: boolean = false;
  let actor: string | null = null;
  let actorExpansion: string[] = [];
  let relatedMovies: string[] = [];
  let relatedArtists: string[] = [];
  const expandedQueries: string[] = [];

  // ── 0. Director Detection ──
  for (const [key, d] of Object.entries(DIRECTOR_DICT)) {
    const escapedKey = key.replace(/[-\/\\^$*+?.()|[\]{}]/g, "\\$&");
    if (new RegExp(`\\b${escapedKey}\\b`, "i").test(lower)) {
      director = d.name;
      relatedMovies = [...d.movies];
      relatedArtists = [...d.topComposers];
      break;
    }
  }

  // ── 0.2. Project Code Interception ──
  for (const [code, props] of Object.entries(PROJECT_DICT)) {
    if (lower.includes(code)) {
      if (props.movie) movie = props.movie;
      if (props.actor) {
        actor = props.actor;
        actorExpansion = ACTOR_DICT[props.actor] || [];
      }
      if (props.isRecent) isRecent = true;
      break;
    }
  }

  // ── 0.5. Recency & Trending Detection ──
  if (
    words.some((w) =>
      ["recent", "new", "latest", "trending", "fresh", "viral", "top"].includes(w),
    )
  ) {
    isRecent = true;
  }

  // ── 1. Artist detection (multi-word first) ──
  const sortedArtistKeys = Object.keys(ARTIST_DICT).sort(
    (a, b) => b.length - a.length,
  );
  for (const key of sortedArtistKeys) {
    const pattern = new RegExp(
      `\\b${key.replace(/[-\/\\^$*+?.()|[\]{}]/g, "\\$&")}\\b`,
      "i",
    );
    if (pattern.test(lower) && !artist) {
      artist = ARTIST_DICT[key];
      artistConfidence = key.split(" ").length > 1 ? 0.95 : 0.8;
      break;
    }
  }

  // ── 1.5. Actor detection ──
  for (const [key, aGraph] of Object.entries(ACTOR_GRAPH)) {
    const pattern = new RegExp(
      `\\b${key.replace(/[-\/\\^$*+?.()|[\]{}]/g, "\\$&")}\\b`,
      "i",
    );
    if (pattern.test(lower) && !actor && !artist) {
      actor = aGraph.name;
      actorExpansion = aGraph.associatedArtists;
      relatedMovies = Array.from(new Set([...relatedMovies, ...aGraph.movies]));
      relatedArtists = Array.from(
        new Set([...relatedArtists, ...aGraph.associatedArtists]),
      );
      if (!movie && aGraph.movies.length > 0 && (lower.includes("movie") || lower.includes("new") || lower.includes("song"))) {
        movie = aGraph.movies[0]; // Default to top/latest movie if movie context
      }
      break;
    }
  }

  // ── 2. Language detection ──
  for (const [kw, lang] of Object.entries(LANGUAGE_MAP)) {
    if (words.includes(kw)) {
      language = lang;
      break;
    }
  }

  // ── 3. Mood & Genre detection ──
  for (const [kw, m] of Object.entries(MOOD_MAP)) {
    if (words.includes(kw)) {
      mood = m;
      break;
    }
  }
  for (const [gKey, gVal] of Object.entries(GENRE_MAP)) {
    const escaped = gKey.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`\\b${escaped}\\b`, "i").test(lower)) {
      genre = gVal;
      break;
    }
  }

  // ── 4. BGM / version detection ──
  for (const kw of BGM_KEYWORDS) {
    if (lower.includes(kw)) {
      format = "bgm";
      break;
    }
  }
  if (!format) {
    for (const [kw, ver] of Object.entries(VERSION_KEYWORDS)) {
      if (lower.includes(kw)) {
        format = ver;
        break;
      }
    }
  }

  // ── 5. Movie details lookup ──
  for (const [mKey, mVal] of Object.entries(MOVIE_DICT)) {
    if (lower.includes(mKey) && !movie) {
      movie = mVal.name;
      if (mVal.director && !director) director = mVal.director;
      if (mVal.composer && !artist) artist = mVal.composer;
      break;
    }
  }

  // ── 6. Number detection (movie or year) ──
  const numberMatch = lower.match(/\b(\d{2,4})\b/);
  if (numberMatch) {
    const num = parseInt(numberMatch[1], 10);
    const curYear = new Date().getFullYear();
    if (num >= 1950 && num <= curYear + 1) {
      const hasYearContext = words.some((w) =>
        ["songs", "hits", "music", "trending", "best"].includes(w),
      );
      if (hasYearContext) {
        year = num;
      } else if (!movie) {
        movie = numberMatch[1];
      }
    } else if (num >= 10 && num < 1950 && !movie) {
      movie = numberMatch[1];
    }
  }

  // ── 7. Era detection ──
  const eraMatch = lower.match(/\b(60s|70s|80s|90s|2000s|2010s|2020s)\b/);
  if (eraMatch) {
    const eraMap: Record<string, [number, number]> = {
      "60s": [1960, 1969],
      "70s": [1970, 1979],
      "80s": [1980, 1989],
      "90s": [1990, 1999],
      "2000s": [2000, 2009],
      "2010s": [2010, 2019],
      "2020s": [2020, 2029],
    };
    yearRange = eraMap[eraMatch[1]] || null;
  }
  if (
    lower.includes("old songs") ||
    lower.includes("classics") ||
    lower.includes("classic") ||
    lower.includes("retro")
  ) {
    yearRange = yearRange || [1970, 1999];
  }

  // Extract song title residual
  let songTokens = words.filter((w) => {
    if (artist && artist.toLowerCase().includes(w)) return false;
    if (director && director.toLowerCase().includes(w)) return false;
    if (actor && actor.toLowerCase().includes(w)) return false;
    if (movie && movie.toLowerCase().includes(w)) return false;
    if (language && LANGUAGE_MAP[w]) return false;
    if (mood && MOOD_MAP[w]) return false;
    if (genre && (GENRE_MAP[w] || genre.split(" ").includes(w))) return false;
    if (yearRange && /^(60s|70s|80s|90s|2000s|2010s|2020s|old|classic|classics|retro)$/i.test(w)) {
      return false;
    }
    if (year && w === String(year)) return false;
    if (BGM_KEYWORDS.includes(w)) return false;
    if (VERSION_KEYWORDS[w]) return false;
    if (
      [
        "songs",
        "song",
        "hits",
        "hit",
        "best",
        "top",
        "new",
        "latest",
        "recent",
        "trending",
        "viral",
        "music",
        "vibes",
        "vibe",
        "tunes",
        "beats",
        "tracks",
        "track",
        "playlist",
        "mix",
        "numbers",
        "collections",
        "collection",
        "favorites",
        "fav",
        "all",
        "time",
        "from",
        "movie",
        "movies",
        "film",
        "that",
      ].includes(w)
    )
      return false;
    return true;
  });
  const songName = songTokens.join(" ").trim() || null;

  // ── Intent classification ──
  let intent: IntentType = "mixed";
  if (format === "bgm") intent = "bgm_search";
  else if (director) intent = "director_songs";
  else if (movie && songName) intent = "specific_song";
  else if (movie && !songName) intent = "movie_songs";
  else if (artist && songName) intent = "specific_song";
  else if (artist && !songName) intent = "artist_songs";
  else if (actor) intent = "actor_songs";
  else if (mood && !songName) intent = "mood_playlist";
  else if (yearRange || year) intent = "era_songs";
  else if (genre && !songName) intent = "genre_songs";
  else if (language && !songName) intent = "language_top";
  else if (songName) intent = "specific_song";

  // ── Query expansion (semantic queries come FIRST when intent is semantic) ──
  const isSemanticIntent = [
    "director_songs",
    "actor_songs",
    "movie_songs",
    "mood_playlist",
    "bgm_search",
    "language_top",
    "era_songs",
    "genre_songs",
  ].includes(intent);

  if (!isSemanticIntent) {
    expandedQueries.push(originalQuery);
    if (correctedRaw.toLowerCase() !== originalQuery.toLowerCase()) {
      expandedQueries.push(correctedRaw);
    }
  }

  switch (intent) {
    case "director_songs":
      if (director) {
        const dObj = DIRECTOR_DICT[director.toLowerCase()] || Object.values(DIRECTOR_DICT).find(d => d.name === director);
        if (dObj) {
          const wantsOdyssey = /\b(odyssey|odessy|odysey|2026)\b/i.test(lower);
          const moviesToUse = wantsOdyssey
            ? dObj.movies
            : dObj.movies.filter((m) => m.toLowerCase() !== "the odyssey");
          if (!wantsOdyssey) {
            relatedMovies = moviesToUse;
          }
          dObj.topComposers.forEach((c, idx) =>
            expandedQueries.push(`${c} ${moviesToUse[idx] || moviesToUse[0] || ""}`.trim()),
          );
          moviesToUse.slice(0, 3).forEach((m) => expandedQueries.push(`${m} soundtrack`, `${m} songs`));
          dObj.topComposers.forEach((c) => expandedQueries.push(`${c} best`));
        } else {
          expandedQueries.push(`${director} movie soundtrack`, `${director} songs`);
        }
      }
      break;

    case "specific_song":
      if (movie) {
        expandedQueries.push(
          `${songName || ""} ${movie}`.trim(),
          `${movie} ${songName || ""}`.trim(),
          `${movie} soundtrack`,
        );
      }
      if (artist) {
        expandedQueries.push(
          `${songName || ""} ${artist}`.trim(),
          `${artist} ${songName || ""}`.trim(),
        );
      }
      if (!movie && !artist && songName) {
        // Avoid generic "<word> song" / "<word> songs" playlist pollution on single-word song titles
        if (songName.split(/\s+/).length >= 2) {
          expandedQueries.push(`${songName} official`);
        } else {
          expandedQueries.push(`${songName} official audio`);
        }
      }
      break;

    case "artist_songs":
      if (artist) {
        const timeQ = isRecent ? ` ${new Date().getFullYear()}` : "";
        expandedQueries.push(
          `${artist} best songs${timeQ}`,
          `${artist} hits${timeQ}`,
          `best of ${artist}`,
        );
      }
      break;

    case "actor_songs":
      if (actor) {
        const timeQ = isRecent ? ` ${new Date().getFullYear()}` : "";
        expandedQueries.push(`${actor} hits${timeQ}`, `${actor} movie songs${timeQ}`);
        if (movie) expandedQueries.push(`${movie} songs`, `${movie} ${actor}`);
        actorExpansion.forEach((a) => expandedQueries.push(`${a} ${actor}${timeQ}`));
      }
      break;

    case "movie_songs":
      if (movie) {
        expandedQueries.push(
          `${movie} movie songs`,
          `${movie} soundtrack`,
          `${movie} album`,
          `${movie} bgm`,
        );
      }
      break;

    case "mood_playlist":
      if (mood) {
        const langKey = (language || preferredLang || "").toLowerCase();
        const langMoodSeeds = langKey
          ? MOOD_QUERIES_BY_LANG[langKey]?.[mood]
          : undefined;
        if (langMoodSeeds && langMoodSeeds.length > 0) {
          expandedQueries.push(
            ...langMoodSeeds,
            `${langKey} ${mood} songs`,
            `best ${langKey} ${mood} songs`,
          );
        } else {
          // Balanced international + Hindi mix when user has no explicit/profile language
          const enSeeds = MOOD_QUERIES_BY_LANG.english?.[mood]?.slice(0, 3) || [];
          const hiSeeds = MOOD_QUERIES_BY_LANG.hindi?.[mood]?.slice(0, 2) || [];
          expandedQueries.push(
            ...enSeeds,
            ...hiSeeds,
            `${mood}${langKey ? ` ${langKey}` : ""} songs`,
          );
        }
      }
      break;

    case "genre_songs":
      if (genre) {
        const langKey = (language || "").toLowerCase();
        const genreByLang = GENRE_ANCHOR_QUERIES[genre];
        const seeds =
          (langKey && genreByLang?.[langKey]) || genreByLang?.default || [];
        expandedQueries.push(
          ...seeds,
          `${langKey ? `${langKey} ` : ""}${genre} hits`.trim(),
          `${langKey ? `${langKey} ` : ""}${genre} songs`.trim(),
        );
      }
      break;

    case "era_songs": {
      const langKey = (language || preferredLang || "").toLowerCase();
      const eraLabel = year
        ? String(year)
        : yearRange
          ? `${yearRange[0]}s`
          : "classic";
      if (langKey === "english") {
        if (yearRange?.[0] === 1990) {
          expandedQueries.push(
            "Backstreet Boys I Want It That Way",
            "Nirvana Smells Like Teen Spirit",
            "Celine Dion My Heart Will Go On",
            "90s english hits",
          );
        } else if (yearRange?.[0] === 2000) {
          expandedQueries.push(
            "Linkin Park In The End",
            "Coldplay Yellow",
            "Eminem Lose Yourself",
            "2000s english hits",
          );
        } else if (yearRange?.[0] === 1980) {
          expandedQueries.push(
            "Michael Jackson Billie Jean",
            "a-ha Take On Me",
            "Queen Bohemian Rhapsody",
            "80s english hits",
          );
        } else {
          expandedQueries.push(
            `${eraLabel} english hits`,
            `best ${eraLabel} english songs`,
          );
        }
      } else if (langKey) {
        expandedQueries.push(
          `${eraLabel} ${langKey} hits`,
          `best ${eraLabel} ${langKey} songs`,
          `${langKey} classics`,
        );
      } else {
        expandedQueries.push(
          `${eraLabel} hits`,
          `best ${eraLabel} songs`,
          "Backstreet Boys I Want It That Way",
          "90s bollywood hits",
        );
      }
      break;
    }

    case "bgm_search":
      const cleanBGM = lower
        .replace(/bgm|background|instrumental|theme|ost|score|ringtone|music/g, "")
        .trim();
      expandedQueries.push(
        `${cleanBGM} bgm`,
        `${cleanBGM} theme`,
        `${cleanBGM} background score`,
      );
      break;

    case "language_top":
      if (language) {
        const langKey = language.toLowerCase();
        const seeds = LANGUAGE_TOP_SEEDS[langKey] || [];
        expandedQueries.push(
          ...seeds,
          `${langKey} trending songs`,
          `best ${langKey} songs`,
        );
      }
      break;

    default:
      if (isRecent) {
        expandedQueries.push(
          `${originalQuery.replace(/latest|new|recent|viral/g, "").trim()} ${new Date().getFullYear()}`,
        );
      }
  }

  const uniqueQueries = [...new Set(expandedQueries)].filter(Boolean).slice(0, 6);

  let displayContext = `Results for "${originalQuery}"`;
  if (director) displayContext = `Soundtracks & songs from ${director} movies`;
  else if (artist && movie) displayContext = `Songs from "${movie}" · ${artist}`;
  else if (movie) displayContext = `Official soundtrack for "${movie}"`;
  else if (artist) displayContext = `Top songs by ${artist}`;
  else if (actor) displayContext = `Movies & songs featuring ${actor}`;
  else if (mood) displayContext = `${language ? `${language} ` : ""}${mood.toUpperCase()} playlist`;
  else if (genre) displayContext = `${language ? `${language} ` : ""}${genre.toUpperCase()} hits`;
  else if (language && intent === "language_top") displayContext = `Top ${language} hits`;

  return {
    originalQuery,
    normalizedQuery: lower,
    intent,
    expandedQueries: uniqueQueries,
    entities: {
      artist,
      artistConfidence,
      movie,
      director,
      actor,
      year,
      yearRange,
      mood,
      language,
      genre,
      format,
      songName,
      isRecent,
      relatedMovies,
      relatedArtists,
    },
    displayContext,
  };
}

// ─── RESULT SCORER ───────────────────────────────────────────────────────────

export interface ScoredSong extends JioSaavnSong {
  relevanceScore: number;
  matchReasons: string[];
  isTopResult: boolean;
}

export function scoreSong(song: JioSaavnSong, parsed: ParsedQuery): ScoredSong {
  let score = 0;
  const reasons: string[] = [];
  const titleLower = (song.name || "").toLowerCase();
  const albumLower = (
    typeof song.album === "string" ? song.album : song.album?.name || ""
  ).toLowerCase();
  const queryLower = parsed.normalizedQuery;
  const queryWords = queryLower.split(/\s+/).filter((w) => w.length > 1);

  const getArtistsFromField = (field: any): string[] => {
    if (!field) return [];
    if (typeof field === "string")
      return field
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
    if (Array.isArray(field)) {
      return field
        .map((a) => (typeof a === "string" ? a : a.name || "").toLowerCase())
        .filter(Boolean);
    }
    return [];
  };

  const primaryArtists = [
    ...getArtistsFromField(song.artists?.primary),
    ...getArtistsFromField((song as any).primaryArtists),
  ];
  const featuredArtists = [
    ...getArtistsFromField(song.artists?.featured),
    ...getArtistsFromField((song as any).featuredArtists),
  ];
  const mapArtists = getArtistsFromField(song.artist_map?.primary_artists);

  const allArtists = [
    ...new Set([...primaryArtists, ...featuredArtists, ...mapArtists]),
  ];
  const allArtistStr = allArtists.join(" ");

  // ═══ TITLE MATCHING ═══
  if (titleLower === queryLower) {
    score += 100;
    reasons.push("exact_title");
  } else {
    const songNameTokens =
      parsed.entities.songName?.toLowerCase().split(/\s+/).filter(Boolean) ||
      queryWords;
    const allWordsMatch =
      songNameTokens.length > 0 &&
      songNameTokens.every((t) => titleLower.includes(t));
    if (allWordsMatch) {
      score += 80;
      reasons.push("all_words_title");
    } else {
      const matched = songNameTokens.filter((t) => titleLower.includes(t));
      if (matched.length > 0) {
        score += Math.round(
          (matched.length / Math.max(songNameTokens.length, 1)) * 40,
        );
        reasons.push("partial_title");
      }
    }
  }

  // ═══ ARTIST MATCHING ═══
  if (parsed.entities.artist) {
    const intentArtistLower = parsed.entities.artist.toLowerCase();
    const intentArtistFirst = intentArtistLower.split(" ")[0];
    if (
      allArtists.some(
        (a) => a === intentArtistLower || a.includes(intentArtistLower),
      )
    ) {
      score += 90;
      reasons.push("exact_artist");
    } else if (allArtistStr.includes(intentArtistFirst)) {
      score += 50;
      reasons.push("partial_artist");
    }
  }

  // ═══ DIRECTOR / MOVIE / ALBUM MATCHING ═══
  if (parsed.entities.director) {
    const dLower = parsed.entities.director.toLowerCase();
    if (albumLower.includes(dLower) || titleLower.includes(dLower)) {
      score += 95;
      reasons.push("director_match");
    }
  }

  if (parsed.entities.movie) {
    const movieLower = parsed.entities.movie.toLowerCase();
    if (albumLower.includes(movieLower)) {
      score += 85;
      reasons.push("official_movie_album");
    }
    if (titleLower.includes(movieLower)) {
      score += 35;
      reasons.push("movie_in_title");
    }
  }

  // ═══ LANGUAGE MATCHING ═══
  if (parsed.entities.language) {
    const targetLang = parsed.entities.language.toLowerCase();
    const songLang = (song.language || "").toLowerCase();
    const isKpopAllowed =
      parsed.entities.genre === "kpop" &&
      (songLang === "korean" || songLang === "english");
    if (songLang === targetLang || isKpopAllowed) {
      score += 85;
      reasons.push("language");
    } else if (songLang && songLang !== "unknown") {
      score -= 220;
      reasons.push("wrong_language_penalty");
    }
  }

  // ═══ FORMAT / BGM MATCHING ═══
  if (parsed.entities.format === "bgm") {
    const bgmKeys = ["bgm", "theme", "instrumental", "score", "background"];
    if (bgmKeys.some((k) => titleLower.includes(k))) {
      score += 65;
      reasons.push("bgm_format");
    }
  }

  // ═══ POPULARITY BOOST / SPAM DAMPING ═══
  const playCount = (song as any).play_count || (song as any).playCount || 0;
  if (playCount <= 0) {
    score -= 60;
    reasons.push("zero_plays_penalty");
  } else if (playCount > 50_000_000) {
    score += 55;
    reasons.push("mega_hit");
  } else if (playCount > 10_000_000) {
    score += 40;
    reasons.push("very_popular");
  } else if (playCount > 1_000_000) {
    score += 20;
  } else if (playCount < 1_000) {
    score -= 35;
    reasons.push("low_plays_penalty");
  } else if (playCount < 10_000) {
    score -= 10;
  }

  const songLangLower = (song.language || "").toLowerCase();
  if (
    songLangLower === "instrumental" &&
    parsed.entities.format !== "bgm" &&
    !/\b(instrumental|bgm|piano|theme|karaoke|ost)\b/i.test(queryLower)
  ) {
    score -= 90;
    reasons.push("instrumental_spam_penalty");
  }

  // ═══ LABEL & PUBLISHER MATCHING ═══
  const labelLower = (song.label || "").toLowerCase();
  if (
    BLACKLISTED_LABELS.some((l) => labelLower.includes(l) || allArtistStr.includes(l))
  ) {
    score -= 250;
    reasons.push("blacklisted_label_penalty");
  } else if (OFFICIAL_LABELS.some((l) => labelLower.includes(l))) {
    score += 80;
    reasons.push("official_label_boost");
  }

  // ═══ PENALIZE COVERS & JUNK ═══
  const isExplicitCover =
    parsed.normalizedQuery.includes("cover") ||
    parsed.normalizedQuery.includes("unplugged") ||
    parsed.normalizedQuery.includes("karaoke");

  const hasCoverKeyword = COVER_KEYWORDS.some(
    (kw) =>
      titleLower.includes(kw) ||
      albumLower.includes(kw) ||
      allArtistStr.includes(kw) ||
      labelLower.includes(kw),
  );
  const hasJunkKeyword = JUNK_KEYWORDS.some(
    (kw) =>
      titleLower.includes(kw) ||
      albumLower.includes(kw) ||
      allArtistStr.includes(kw) ||
      labelLower.includes(kw),
  );

  if (!isExplicitCover && (hasCoverKeyword || titleLower.includes("originally performed by"))) {
    score -= 500;
    reasons.push("aggressive_cover_penalty");
  } else if (!isExplicitCover && hasJunkKeyword) {
    score -= 150;
    reasons.push("junk_version_penalty");
  }

  // ═══ TELEMETRY ADAPTIVE BOOST ═══
  if (song.id) {
    const telemetryBoost = getTelemetryScoreBoost(parsed.originalQuery, song.id);
    if (telemetryBoost !== 0) {
      score += telemetryBoost;
      reasons.push(`telemetry_signal:${telemetryBoost}`);
    }
  }

  return {
    ...song,
    relevanceScore: Math.max(score, 0),
    matchReasons: reasons,
    isTopResult: score > 120,
  };
}

export function normalizeSearchKey(q: string): string {
  return q
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, "")
    .split(/\s+/)
    .filter(Boolean)
    .sort()
    .join("_");
}

export async function enhancedSearch(
  query: string,
  type: string = "all",
  limit = 50,
): Promise<{
  query: string;
  parsedIntent: ParsedQuery;
  topResult: ScoredSong | null;
  songs: ScoredSong[];
  albums: any[];
  artists: any[];
  total: number;
  displayContext: string;
}> {
  const ck = `search:v12:${normalizeSearchKey(query)}:${type}`;

  const l1 = l1Get(ck);
  if (l1) return l1;
  const cached = await redisGet(ck);
  if (cached) {
    try {
      const parsed = JSON.parse(cached);
      l1Set(ck, parsed);
      return parsed;
    } catch {}
  }

  const parsed = parseQuery(query);
  let allResults: JioSaavnSong[] = [];
  let albums: any[] = [];
  let artists: any[] = [];

  let primaryQueries = [...parsed.expandedQueries.slice(0, 3)];

  for (const [hit, art] of Object.entries(WORLD_CLASS_HITS)) {
    if (query.toLowerCase().includes(hit) && !parsed.entities.artist) {
      primaryQueries.push(`${hit} ${art}`);
      break;
    }
  }

  const [songSettled, catalogHits, albumSettled, artistSettled] = await Promise.allSettled([
    Promise.allSettled(
      primaryQueries.map((q) => searchSongs(q, Math.min(limit, 30))),
    ),
    searchCatalogSongs([parsed.normalizedQuery, ...primaryQueries], 25),
    searchAlbums(query, 12),
    searchArtists(query, 10),
  ]);

  if (songSettled.status === "fulfilled") {
    for (const res of songSettled.value) {
      if (res.status === "fulfilled") {
        allResults.push(...(res.value as any));
      }
    }
  }
  if (catalogHits.status === "fulfilled" && Array.isArray(catalogHits.value)) {
    allResults.push(...(catalogHits.value as any));
  }

  if (albumSettled.status === "fulfilled") albums = albumSettled.value || [];
  if (artistSettled.status === "fulfilled") {
    artists = (artistSettled.value || []).filter((a: any) => !isSpamOrLabelArtist(a?.name || a?.title || ""));
  }

  const seen = new Set<string>();
  const dedupedRaw: JioSaavnSong[] = [];
  for (const s of allResults) {
    if (s && s.id && !seen.has(s.id)) {
      seen.add(s.id);
      dedupedRaw.push(s);
    }
  }
  const canonical = normalizeSongsToCanonical(dedupedRaw);
  const deduped = (deduplicateResults(canonical as any) as unknown) as JioSaavnSong[];
  let scored = deduped.map((s) => scoreSong(s, parsed));
  scored.sort((a, b) => b.relevanceScore - a.relevanceScore);

  if (
    (scored.length === 0 || scored[0].relevanceScore < 60) &&
    parsed.expandedQueries.length > 3
  ) {
    const moreQueries = parsed.expandedQueries.slice(3, 6);
    const moreSettled = await Promise.allSettled(
      moreQueries.map((q) => searchSongs(q, 15)),
    );
    for (const res of moreSettled) {
      if (res.status === "fulfilled") {
        for (const s of res.value as any) {
          if (s && s.id && !seen.has(s.id)) {
            seen.add(s.id);
            deduped.push(s);
          }
        }
      }
    }
    const reDeduped = (deduplicateResults(deduped as any) as unknown) as JioSaavnSong[];
    scored = reDeduped.map((s) => scoreSong(s, parsed));
    scored.sort((a, b) => b.relevanceScore - a.relevanceScore);
  }

  const filtered = scored.filter((s) => s.relevanceScore >= 5).slice(0, limit);

  let topResult =
    filtered.length > 0 && filtered[0].relevanceScore > 80 ? filtered[0] : null;

  const result = {
    query,
    parsedIntent: parsed,
    topResult,
    songs: filtered,
    albums,
    artists,
    total: filtered.length,
    displayContext: parsed.displayContext,
  };

  if (filtered.length > 0 || albums.length > 0 || artists.length > 0) {
    l1Set(ck, result);
    await redisSet(ck, JSON.stringify(result), 3600).catch(() => {});
  }
  return result;
}
