import { useEffect, useState } from "react";
import { errorText, openMessage } from "../actions";
import { api } from "../api";
import { useFileUrl } from "../files";
import { listTime } from "../format";
import { useStore } from "../store";
import type { Attachment, Conversation, MediaKind, Message } from "../types";
import { AttachmentList, Lightbox } from "./Attachments";
import { CloseIcon } from "./Icons";
import { linksIn } from "./RichText";
import { useBackClose } from "../back";

const TABS: { kind: MediaKind; label: string }[] = [
  { kind: "photos", label: "Photos" },
  { kind: "files", label: "Files" },
  { kind: "voice", label: "Voice" },
  { kind: "links", label: "Links" },
];
/** Matches the server's page size. */
const PAGE = 60;

const EMPTY: Record<MediaKind, string> = {
  photos: "No photos in this chat yet.",
  files: "No files in this chat yet.",
  voice: "No voice messages in this chat yet.",
  links: "No links in this chat yet.",
};

/** Every photo, file, voice message and link in a chat, newest first. */
export function MediaDialog({ convo, onClose }: { convo: Conversation; onClose: () => void }) {
  useBackClose(onClose);
  const [kind, setKind] = useState<MediaKind>("photos");
  const [pages, setPages] = useState<Partial<Record<MediaKind, { messages: Message[]; done: boolean }>>>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [viewing, setViewing] = useState<Attachment | null>(null);
  const page = pages[kind];

  async function load(which: MediaKind, before?: number) {
    setLoading(true);
    setError("");
    try {
      const messages = await api.media(convo.id, which, before);
      setPages((all) => ({
        ...all,
        [which]: { messages: [...(all[which]?.messages ?? []), ...messages], done: messages.length < PAGE },
      }));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (!pages[kind]) void load(kind);
  }, [kind]);

  function show(m: Message) {
    onClose();
    void openMessage(convo.id, m.id);
  }

  const messages = page?.messages ?? [];
  return (
    <div
      className="overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Media in this chat"
      onClick={(e) => e.target === e.currentTarget && onClose()}
      onKeyDown={(e) => e.key === "Escape" && !viewing && onClose()}
    >
      <div className="dialog dialog-wide media-dialog">
        <button type="button" className="icon-btn dialog-close" onClick={onClose} aria-label="Close">
          <CloseIcon />
        </button>
        <p className="eyebrow">In this chat</p>
        <h2>Media</h2>
        <div className="tabs" role="tablist">
          {TABS.map((t) => (
            <button
              key={t.kind}
              role="tab"
              aria-selected={kind === t.kind}
              className={`tab${kind === t.kind ? " is-active" : ""}`}
              onClick={() => setKind(t.kind)}
            >
              {t.label}
            </button>
          ))}
        </div>

        {error && <p className="error">{error}</p>}
        {page && messages.length === 0 && <p className="hint">{EMPTY[kind]}</p>}

        {kind === "photos" && (
          <div className="media-grid">
            {messages.flatMap((m) =>
              m.attachments
                .filter((a) => a.has_thumb)
                .map((a) => <MediaThumb key={a.id} file={a} onOpen={() => setViewing(a)} />),
            )}
          </div>
        )}

        {(kind === "files" || kind === "voice") && (
          <ul className="list media-list">
            {messages.map((m) => (
              <li key={m.id} className="media-item">
                <MediaMeta message={m} onShow={() => show(m)} />
                <AttachmentList
                  files={m.attachments.filter((a) => (kind === "voice" ? !!a.voice : !a.has_thumb && !a.voice))}
                  onOpen={setViewing}
                />
              </li>
            ))}
          </ul>
        )}

        {kind === "links" && (
          <ul className="list media-list">
            {messages.map((m) => (
              <li key={m.id} className="media-item">
                <MediaMeta message={m} onShow={() => show(m)} />
                {linksIn(m.body).map((url, i) => (
                  <a key={i} className="media-link" href={url} target="_blank" rel="noopener noreferrer nofollow">
                    {url}
                  </a>
                ))}
              </li>
            ))}
          </ul>
        )}

        {loading && <p className="hint">Loading...</p>}
        {page && !page.done && !loading && (
          <button
            className="btn btn-small media-more"
            onClick={() => void load(kind, messages[messages.length - 1]?.id)}
          >
            Show older
          </button>
        )}
      </div>
      {viewing && <Lightbox file={viewing} onClose={() => setViewing(null)} />}
    </div>
  );
}

function MediaThumb({ file, onOpen }: { file: Attachment; onOpen: () => void }) {
  const url = useFileUrl(file.id, true);
  return (
    <button className="media-thumb" onClick={onOpen} aria-label={`Open ${file.name}`}>
      {url ? <img src={url} alt={file.name} draggable={false} /> : <span className="thumb-loading" />}
    </button>
  );
}

function MediaMeta({ message, onShow }: { message: Message; onShow: () => void }) {
  const me = useStore((s) => s.session?.username);
  return (
    <p className="media-meta">
      <span>
        {message.from === me ? "You" : message.from}, {listTime(message.sent_at)}
      </span>
      <button className="poll-link" onClick={onShow}>
        Show in chat
      </button>
    </p>
  );
}
