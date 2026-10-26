import { setState } from "../store";
import { Avatar } from "./Avatar";

/** An avatar you can tap to see the picture full screen. */
export function AvatarButton({
  name,
  size,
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
  return (
    <button
      type="button"
      className="avatar-btn"
      onClick={(e) => {
        e.stopPropagation();
        setState({ viewing: group && convoId !== undefined ? { kind: "group", id: convoId } : { kind: "user", name } });
      }}
      aria-label={`See ${name}'s picture`}
    >
      <Avatar name={name} size={size} group={group} convoId={convoId} color={color} />
    </button>
  );
}
