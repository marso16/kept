import { useState } from "react";
import { openChat } from "../actions";
import { useBackClose } from "../back";
import { cancelShare, shareTo } from "../share";
import { type IncomingShare, convoTitle, otherMember, useStore } from "../store";
import { Avatar } from "./Avatar";
import { CloseIcon } from "./Icons";

/** "2 photos and a link", for the dialog's heading. */
function describe(share: IncomingShare): string {
  const photos = share.files.filter((f) => f.type.startsWith("image/")).length;
  const others = share.files.length - photos;
  const parts: string[] = [];
  if (photos) parts.push(photos === 1 ? "a photo" : `${photos} photos`);
  if (others) parts.push(others === 1 ? "a file" : `${others} files`);
  if (share.text.trim()) parts.push(/https?:\/\//.test(share.text) ? "a link" : "some text");
  return parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : parts[0];
}

/** Shared from another app: pick the chat it goes to. */
export function ShareDialog() {
  const share = useStore((s) => s.share);
  if (!share || share.conversationId !== null) return null;
  return <Picker share={share} />;
}

function Picker({ share }: { share: IncomingShare }) {
  const me = useStore((s) => s.session?.username);
  const convos = useStore((s) => s.convos);
  const contacts = useStore((s) => s.contacts.contacts);
  const [query, setQuery] = useState("");
  // Only chats you can write in: groups, and direct chats with current contacts.
  const writable = (c: (typeof convos)[number]) =>
    c.kind === "group" || contacts.some((x) => x.username === otherMember(c, me));
  useBackClose(cancelShare);

  const list = Object.values(convos)
    .filter(writable)
    .map((c) => ({ convo: c, title: convoTitle(c, me) }))
    .filter(({ title }) => title.toLowerCase().includes(query.trim().toLowerCase()))
    .sort(
      (a, b) =>
        (b.convo.last_message?.sent_at ?? b.convo.created_at) - (a.convo.last_message?.sent_at ?? a.convo.created_at),
    );

  function pick(id: number) {
    shareTo(id);
    void openChat(id);
  }

  return (
    <div
      className="overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Share to a chat"
      onClick={(e) => e.target === e.currentTarget && cancelShare()}
      onKeyDown={(e) => e.key === "Escape" && cancelShare()}
    >
      <div className="dialog dialog-wide share-dialog">
        <button className="icon-btn dialog-close" onClick={cancelShare} aria-label="Cancel">
          <CloseIcon />
        </button>
        <p className="eyebrow">Share to</p>
        <h2>Send {describe(share)}</h2>
        <input
          className="input"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search chats"
          aria-label="Search chats"
        />
        {list.length === 0 ? (
          <p className="hint">{query ? "No chat by that name." : "No chats yet. Start one from Contacts."}</p>
        ) : (
          <ul className="list share-list">
            {list.map(({ convo, title }) => (
              <li key={convo.id}>
                <button className="share-row" onClick={() => pick(convo.id)}>
                  <Avatar name={title} size={36} group={convo.kind === "group"} convoId={convo.id} />
                  <span className="share-name">{title}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
        <p className="hint">It goes into the message box first, so you can add a note before sending.</p>
      </div>
    </div>
  );
}
