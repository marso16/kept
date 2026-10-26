import { type FormEvent, type ReactNode, useState } from "react";
import {
  addMember,
  createGroup,
  errorText,
  leaveGroup,
  removeMember,
  renameGroup,
  setDescription,
  setGroupAvatar,
} from "../actions";
import { useStore } from "../store";
import type { Conversation } from "../types";
import { Avatar } from "./Avatar";
import { ConfirmButton } from "./ConfirmButton";
import { PictureButtons } from "./PictureButtons";
import { CloseIcon } from "./Icons";
import { useBackClose } from "../back";
import { AvatarButton } from "./AvatarButton";

function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  useBackClose(onClose);
  return (
    <div
      className="overlay"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={(e) => e.target === e.currentTarget && onClose()}
      onKeyDown={(e) => e.key === "Escape" && onClose()}
    >
      <div className="dialog dialog-wide">
        <button className="icon-btn dialog-close" onClick={onClose} aria-label="Close">
          <CloseIcon />
        </button>
        {children}
      </div>
    </div>
  );
}

/** Pick a name and some of your contacts. */
export function NewGroupDialog({ onClose }: { onClose: () => void }) {
  const contacts = useStore((s) => s.contacts.contacts);
  const [title, setTitle] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      await createGroup(title, picked);
      onClose();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  }

  return (
    <Dialog title="New group" onClose={onClose}>
      <form onSubmit={submit} className="dialog-form">
        <p className="eyebrow">New group</p>
        <label className="field">
          <span className="field-label">Name</span>
          <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={64} autoFocus />
        </label>
        <p className="field-label">People ({picked.length} picked)</p>
        {contacts.length === 0 ? (
          <p className="hint">You need contacts first. Only your contacts can be added to a group.</p>
        ) : (
          <ul className="list pick-list">
            {contacts.map((c) => (
              <li key={c.username}>
                <label className="check pick">
                  <input
                    type="checkbox"
                    checked={picked.includes(c.username)}
                    onChange={(e) =>
                      setPicked((p) => (e.target.checked ? [...p, c.username] : p.filter((u) => u !== c.username)))
                    }
                  />
                  <Avatar name={c.username} size={28} />
                  <span>{c.username}</span>
                </label>
              </li>
            ))}
          </ul>
        )}
        <p className="error">{error}</p>
        <div className="card-actions">
          <button className="btn btn-primary" disabled={busy || !title.trim() || picked.length === 0}>
            Create group
          </button>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/** Members, and for the owner: rename, add and remove. Anyone can leave. */
export function GroupInfoDialog({ convo, onClose }: { convo: Conversation; onClose: () => void }) {
  const me = useStore((s) => s.session?.username);
  const contacts = useStore((s) => s.contacts.contacts);
  const owner = convo.members.some((m) => m.username === me && m.role === "owner");
  const [title, setTitle] = useState(convo.title ?? "");
  const [adding, setAdding] = useState("");
  const inGroup = new Set(convo.members.map((m) => m.username));
  const addable = contacts.filter((c) => !inGroup.has(c.username));

  return (
    <Dialog title="Group info" onClose={onClose}>
      <p className="eyebrow">Group</p>
      <div className="group-picture">
        <AvatarButton name={convo.title ?? "Group"} size={64} group convoId={convo.id} />
        {owner ? (
          <PictureButtons hasPicture={!!convo.avatar} onPick={(file) => setGroupAvatar(convo.id, file)} />
        ) : (
          <p className="hint">Only the owner can change the group picture.</p>
        )}
      </div>
      {owner ? (
        <form
          className="input-row"
          onSubmit={(e) => {
            e.preventDefault();
            if (title.trim() && title !== convo.title) void renameGroup(convo.id, title);
          }}
        >
          <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={64} />
          <button className="btn" disabled={!title.trim() || title === convo.title}>
            Rename
          </button>
        </form>
      ) : (
        <h2>{convo.title}</h2>
      )}
      {owner ? (
        <DescriptionEditor convo={convo} />
      ) : (
        convo.description && <p className="group-description">{convo.description}</p>
      )}

      <h3 className="section-title">
        Members <span className="section-count">{convo.members.length}</span>
      </h3>
      <ul className="list">
        {convo.members.map((m) => (
          <li key={m.username} className="contact">
            <span className="contact-name">
              <AvatarButton name={m.username} size={32} />
              {m.username === me ? `${m.username} (you)` : m.username}
              {m.role === "owner" && <span className="tag">Owner</span>}
            </span>
            {owner && m.username !== me && (
              <ConfirmButton
                className="btn btn-quiet btn-small"
                label="Remove"
                confirmLabel="Remove?"
                onConfirm={() => void removeMember(convo.id, m.username)}
              />
            )}
          </li>
        ))}
      </ul>

      {owner && addable.length > 0 && (
        <form
          className="input-row"
          onSubmit={(e) => {
            e.preventDefault();
            if (adding) void addMember(convo.id, adding).then(() => setAdding(""));
          }}
        >
          <select
            className="input"
            value={adding}
            onChange={(e) => setAdding(e.target.value)}
            aria-label="Contact to add"
          >
            <option value="">Add one of your contacts</option>
            {addable.map((c) => (
              <option key={c.username} value={c.username}>
                {c.username}
              </option>
            ))}
          </select>
          <button className="btn" disabled={!adding}>
            Add
          </button>
        </form>
      )}

      <div className="card-actions">
        <ConfirmButton
          className="btn"
          label="Leave group"
          confirmLabel="Leave for good?"
          onConfirm={() => {
            onClose();
            void leaveGroup(convo.id);
          }}
        />
      </div>
      {owner && <p className="hint">If you leave, the longest-standing member becomes the owner.</p>}
    </Dialog>
  );
}

/** The owner's description of the group, shown in its info and full-screen picture. */
function DescriptionEditor({ convo }: { convo: Conversation }) {
  const current = convo.description ?? "";
  const [text, setText] = useState(current);
  const changed = text.trim() !== current.trim();
  return (
    <form
      className="dialog-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (changed) void setDescription(convo.id, text);
      }}
    >
      <label className="field-label" htmlFor="group-description">
        Description
      </label>
      <textarea
        id="group-description"
        className="input"
        rows={2}
        value={text}
        maxLength={300}
        placeholder="What this group is for"
        onChange={(e) => setText(e.target.value)}
      />
      <div className="card-actions">
        <button className="btn btn-small" disabled={!changed}>
          Save description
        </button>
      </div>
    </form>
  );
}
