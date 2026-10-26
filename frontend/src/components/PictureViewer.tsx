import { userAbout, useAvatar, userAvatar } from "../avatars";
import { useBackClose } from "../back";
import { avatarColour } from "../format";
import { useNoScreenshots } from "../secure";
import { type Viewing, chatColour, convoTitle, setState, useStore } from "../store";
import { CloseIcon } from "./Icons";

/** A profile or group picture full screen, with the name and about line. */
export function PictureViewer() {
  const viewing = useStore((s) => s.viewing);
  if (!viewing) return null;
  return <Viewer viewing={viewing} />;
}

function Viewer({ viewing }: { viewing: Viewing }) {
  const close = () => setState({ viewing: null });
  useBackClose(close);
  useNoScreenshots();
  const me = useStore((s) => s.session?.username);
  const group = useStore((s) => (viewing.kind === "group" ? s.convos[viewing.id] : undefined));
  const name = viewing.kind === "user" ? viewing.name : group ? convoTitle(group, me) : "Group";
  const version = useStore((s) =>
    viewing.kind === "user" ? userAvatar(s, viewing.name) : (s.convos[viewing.id]?.avatar ?? null),
  );
  const about = useStore((s) => (viewing.kind === "user" ? userAbout(s, viewing.name) : (group?.description ?? null)));
  const path = version
    ? viewing.kind === "user"
      ? `/api/avatars/users/${encodeURIComponent(viewing.name)}?v=${version}&size=large`
      : `/api/avatars/groups/${viewing.id}?v=${version}&size=large`
    : null;
  const url = useAvatar(path);
  const colour = group ? chatColour(group, me) : avatarColour(name);
  const letters =
    viewing.kind === "group"
      ? name
          .split(/\s+/)
          .slice(0, 2)
          .map((w) => w[0]?.toUpperCase() ?? "")
          .join("")
      : (name[0] ?? "?").toUpperCase();

  return (
    <div
      className="picture-viewer"
      role="dialog"
      aria-modal="true"
      aria-label={`${name}'s picture`}
      onClick={(e) => e.target === e.currentTarget && close()}
      onKeyDown={(e) => e.key === "Escape" && close()}
      onContextMenu={(e) => e.preventDefault()}
    >
      <button className="icon-btn picture-close" onClick={close} aria-label="Close" autoFocus>
        <CloseIcon />
      </button>
      <div className="picture-frame">
        {url ? (
          <img src={url} alt={`${name}'s picture`} draggable={false} />
        ) : (
          <span className="picture-initials" style={{ background: colour }} aria-hidden="true">
            {letters}
          </span>
        )}
      </div>
      <div className="picture-text">
        <p className="picture-name">{name}</p>
        {about && <p className="picture-about">{about}</p>}
        {group && <p className="picture-meta">{group.members.length} members</p>}
      </div>
    </div>
  );
}
