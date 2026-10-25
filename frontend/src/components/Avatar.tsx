import { useAvatar, userAvatar } from "../avatars";
import { avatarColour, initial } from "../format";
import { useStore } from "../store";

/**
 * A person's or group's picture, or a square initial tile when there is none.
 * Groups get a corner mark so they read differently from people; pass
 * `convoId` for a group so its own picture can show.
 */
export function Avatar({
  name,
  size = 36,
  group = false,
  convoId,
}: {
  name: string;
  size?: number;
  group?: boolean;
  convoId?: number;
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
  return (
    <span
      className={`avatar${group ? " is-group" : ""}${url ? " has-picture" : ""}`}
      style={{ width: size, height: size, background: avatarColour(name), fontSize: size * 0.42 }}
      aria-hidden="true"
    >
      {url ? <img src={url} alt="" draggable={false} /> : initial(name)}
    </span>
  );
}
