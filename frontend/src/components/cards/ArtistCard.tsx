import { useNavigate } from "react-router-dom";
import { bestImg, onImgErr } from "../../lib/helpers";
import { FALLBACK_IMG } from "../../lib/constants";

interface ArtistCardProps {
  artist: any;
  onClick?: () => void;
}

export const ArtistCard = ({ artist, onClick }: ArtistCardProps) => {
  const navigate = useNavigate();
  const img = bestImg(artist.image) || FALLBACK_IMG;

  const handleOpen = () => {
    if (onClick) {
      onClick();
    } else if (artist?.id) {
      navigate(`/artist/${artist.id}`);
    }
  };

  return (
    <div
      onClick={handleOpen}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          handleOpen();
        }
      }}
      className="flex-shrink-0 flex flex-col items-center gap-2.5 w-[7rem] cursor-pointer group"
    >
      <div className="relative w-[5.5rem] h-[5.5rem] rounded-full overflow-hidden ring-2 ring-transparent group-hover:ring-sp-green/50 transition-all">
        <img
          src={img}
          onError={onImgErr}
          loading="lazy"
          className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
        />
      </div>
      <div className="text-center w-full">
        <p className="text-[12px] font-semibold text-white truncate group-hover:text-sp-green transition-colors">
          {artist.name}
        </p>
        <p className="text-[10px] text-white/25 mt-0.5">Artist</p>
      </div>
    </div>
  );
};
