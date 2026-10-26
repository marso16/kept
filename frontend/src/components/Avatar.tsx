import { useAvatar, userAvatar } from "../avatars";
import { avatarColour, initial } from "../format";
import { useStore } from "../store";

/** One letter for a person; two for a group ("Saturday dinner" is "SD"). */
function letters(name: string, group: boolean): string {
  if (!group) return initial(name);
  const words = name.trim().split(/\s+/).filter(Boolean);
  return words.length > 1 ? (initial(words[0]) + initial(words[1])).toUpperCase() : initial(name);
}

/**
 * A round picture of a person or group, or their initials on their colour
 * when there is no picture. `convoId` lets a group's own picture show;
 * `color` overrides the colour (a chat's chosen colour).
 */
export function Avatar({
  name,
  size = 36,
  group = false,
  convoId,
  color,
}: {
  name: string;
  size?: number;
  group?: boolean;
  convoId?: number;
  color?: string;
}) {
  const version = useStore((s) =>
    group ? (convoId !== undefined ? (s.convos[convoId]?.avatar ?? null) : null) : userAvatar(s, name),
  );
  const path = version
    ? group
      ? `/api/avatars/groups/${convoId}?v=${version}`
      : `/api/avatars/users/${encodeURIComponent(name)}?v=${version}`
    : null;
  const url = useAvatar(path);
  const text = letters(name, group);
  return (
    <span
      className={`avatar${group ? " is-group" : ""}${url ? " has-picture" : ""}`}
      style={{
        width: size,
        height: size,
        background: color ?? avatarColour(name),
        fontSize: size * (text.length > 1 ? 0.36 : 0.42),
      }}
      aria-hidden="true"
    >
      {url ? <img src={url} alt="" draggable={false} /> : text}
    </span>
  );
}
