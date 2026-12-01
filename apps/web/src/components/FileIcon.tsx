import { fileIconName } from "../file-icons";
import sprite from "../assets/file-icons/catppuccin.svg";
import "./file-icon.css";

export function FileIcon({
  name,
  mediaType,
  icon = fileIconName(name, mediaType),
}: {
  name: string;
  mediaType?: string;
  /** A sprite symbol id that skips the file name lookup. */
  icon?: string;
}) {
  return (
    <svg
      className="file-icon"
      data-file-icon={icon}
      viewBox="0 0 16 16"
      aria-hidden="true"
      focusable="false"
    >
      <use href={`${sprite}#${icon}`} />
    </svg>
  );
}
