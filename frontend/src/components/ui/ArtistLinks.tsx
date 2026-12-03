import React from "react";
import { useNavigate } from "react-router-dom";
import { getArtistsList, ArtistItem } from "../../lib/helpers";

interface ArtistLinksProps {
  song: any;
  className?: string;
  linkClassName?: string;
  onArtistClick?: () => void;
}

export const ArtistLinks = ({
  song,
  className = "",
  linkClassName = "",
  onArtistClick,
}: ArtistLinksProps) => {
  const navigate = useNavigate();
  const list = getArtistsList(song);

  if (!list.length) return <span className={className}>—</span>;

  const openArtist = (e: React.SyntheticEvent, artist: ArtistItem) => {
    e.stopPropagation();
    if (artist.id) {
      navigate(`/artist/${encodeURIComponent(artist.id)}`);
    } else {
      navigate(`/search?q=${encodeURIComponent(artist.name)}`);
    }
    onArtistClick?.();
  };

  return (
    <span className={className}>
      {list.map((artist: ArtistItem, idx: number) => (
        <React.Fragment key={`${artist.name}-${idx}`}>
          <span
            role="link"
            tabIndex={0}
            onClick={(e) => openArtist(e, artist)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                openArtist(e, artist);
              }
            }}
            className={`cursor-pointer hover:underline hover:text-white transition-colors ${linkClassName}`}
          >
            {artist.name}
          </span>
          {idx < list.length - 1 && <span className="text-white/40 select-none">, </span>}
        </React.Fragment>
      ))}
    </span>
  );
};
