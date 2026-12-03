interface OrbFallbackProps {
  isPlaying?: boolean;
  reducedMotion?: boolean;
  className?: string;
}

export function OrbFallback({
  isPlaying = false,
  reducedMotion = false,
  className = "",
}: OrbFallbackProps) {
  return (
    <div
      className={`relative flex items-center justify-center select-none ${className}`}
      aria-label="Sonic Glass Orb"
    >
      {/* Ambient iridescent glow */}
      <div
        className={`absolute w-52 h-52 sm:w-60 sm:h-60 rounded-full blur-2xl pointer-events-none transition-transform duration-700 ${
          !reducedMotion && isPlaying ? "scale-110 opacity-85" : "scale-100 opacity-65"
        }`}
        style={{
          background:
            "radial-gradient(circle at 32% 32%, rgba(29,185,84,0.28), rgba(168,85,247,0.22) 48%, rgba(99,102,241,0.14) 78%, transparent 100%)",
        }}
      />

      {/* Outer tilted harmonic ring */}
      <svg
        viewBox="0 0 260 260"
        className={`w-56 h-56 sm:w-64 sm:h-64 drop-shadow-[0_12px_40px_rgba(96,165,250,0.18)] ${
          reducedMotion ? "" : "animate-breathe"
        }`}
      >
        <defs>
          <radialGradient id="orbGlassGrad" cx="35%" cy="30%" r="70%">
            <stop offset="0%" stopColor="#dcfce7" stopOpacity="0.4" />
            <stop offset="40%" stopColor="#8b5cf6" stopOpacity="0.22" />
            <stop offset="78%" stopColor="#09090b" stopOpacity="0.78" />
            <stop offset="100%" stopColor="#1db954" stopOpacity="0.38" />
          </radialGradient>
          <linearGradient id="orbRingGrad" x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="#1db954" stopOpacity="0.85" />
            <stop offset="50%" stopColor="#a855f7" stopOpacity="0.55" />
            <stop offset="100%" stopColor="#6366f1" stopOpacity="0.8" />
          </linearGradient>
        </defs>

        {/* Orbital Ring Back */}
        <ellipse
          cx="130"
          cy="130"
          rx="112"
          ry="34"
          transform="rotate(-24 130 130)"
          fill="none"
          stroke="url(#orbRingGrad)"
          strokeWidth="1.4"
          strokeOpacity="0.5"
        />

        {/* Faceted Glass Sphere */}
        <circle
          cx="130"
          cy="130"
          r="74"
          fill="url(#orbGlassGrad)"
          stroke="rgba(255,255,255,0.22)"
          strokeWidth="1.2"
        />

        {/* Geometric Facets */}
        <polygon
          points="130,58 186,98 164,168 96,168 74,98"
          fill="none"
          stroke="rgba(255,255,255,0.12)"
          strokeWidth="0.9"
        />
        <polygon
          points="130,58 164,168 96,168"
          fill="rgba(255,255,255,0.03)"
          stroke="rgba(165,180,252,0.18)"
          strokeWidth="0.8"
        />

        {/* Inner Sonic Vinyl Core */}
        <ellipse
          cx="130"
          cy="130"
          rx="48"
          ry="24"
          transform="rotate(20 130 130)"
          fill="#111114"
          stroke="rgba(255,255,255,0.2)"
          strokeWidth="1"
        />
        <ellipse
          cx="130"
          cy="130"
          rx="34"
          ry="17"
          transform="rotate(20 130 130)"
          fill="none"
          stroke="rgba(255,255,255,0.1)"
          strokeWidth="0.8"
        />
        <ellipse
          cx="130"
          cy="130"
          rx="14"
          ry="7"
          transform="rotate(20 130 130)"
          fill="#1db954"
          fillOpacity="0.85"
        />

        {/* Specular Highlight */}
        <ellipse
          cx="104"
          cy="94"
          rx="18"
          ry="8"
          transform="rotate(-32 104 94)"
          fill="rgba(255,255,255,0.24)"
        />
      </svg>
    </div>
  );
}
