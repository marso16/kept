import {
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  closeChat,
  contactAction,
  deleteMessage,
  editMessage,
  errorText,
  setKept,
  loadOlder,
  notifyTyping,
  react,
  sendMessage,
  toast,
} from "../actions";
import { uploadFile } from "../api";
import { humanSize } from "../files";
import { MAX_VOICE_MS, type Recorder, micError, startRecording, voiceTime } from "../voice";
import { clock, dayLabel, lastSeen, lastSeenShort, startOfDay } from "../format";
import { chatOf, convoTitle, otherMember, setState, typingIn, useStore } from "../store";
import {
  type Attachment,
  type Conversation,
  EDIT_WINDOW_MS,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  type Message,
  type Presence,
  QUICK_REACTIONS,
  fadeLabel,
} from "../types";
import { AttachmentList, Lightbox } from "./Attachments";
import { Avatar } from "./Avatar";
import { ConfirmButton } from "./ConfirmButton";
import { GroupInfoDialog } from "./GroupDialogs";
import { KeptDialog } from "./KeptDialog";
import { ReportDialog, type ReportTarget } from "./ReportDialog";
import { AttachIcon, BackIcon, CloseIcon, MicIcon, MoreIcon, PhoneIcon, SendIcon, VideoIcon } from "./Icons";
import { startCall, useCall } from "../calls";

const MAX_CHARS = 4000;
/** Messages from one person this close together are drawn as one group. */
const GROUP_MS = 5 * 60 * 1000;

/** What the composer is doing besides writing a new message. */
type Draft = { mode: "reply" | "edit"; message: Message } | null;

/** The status under a contact's name, with a shorter form for small screens. */
function statusLine(presence: Presence | null): ReactNode {
  if (!presence) return "Contact";
  if (presence.online) return "Online";
  if (!presence.last_seen) return "Contact";
  return (
    <>
      <span className="sub-long">Last seen {lastSeen(presence.last_seen)}</span>
      <span className="sub-short">Seen {lastSeenShort(presence.last_seen)}</span>
    </>
  );
}

function typingLine(names: string[], group: boolean): string {
  if (!group) return "typing...";
  if (names.length === 1) return `${names[0]} is typing...`;
  if (names.length === 2) return `${names[0]} and ${names[1]} are typing...`;
  return "Several people are typing...";
}

export function ChatView({ id }: { id: number }) {
  const convo = useStore((s) => s.convos[id]);
  if (!convo) return null;
  return <ChatScreen convo={convo} />;
}

function ChatScreen({ convo }: { convo: Conversation }) {
  const me = useStore((s) => s.session?.username);
  const group = convo.kind === "group";
  const peer = group ? null : otherMember(convo, me);
  const contact = useStore((s) => (peer ? s.contacts.contacts.find((c) => c.username === peer) : undefined));
  const typingMap = useStore((s) => typingIn(s, convo.id));
  const online = useStore((s) => s.online);
  const [draft, setDraft] = useState<Draft>(null);
  const [info, setInfo] = useState(false);
  const [reporting, setReporting] = useState<ReportTarget | null>(null);
  const [dropped, setDropped] = useState<File[]>([]);
  const [dragging, setDragging] = useState(false);
  const [menu, setMenu] = useState(false);
  const [shelf, setShelf] = useState(false);
  const call = useCall();
  const menuRef = useRef<HTMLDivElement>(null);

  // The small-screen menu closes on any click outside it.
  useEffect(() => {
    if (!menu) return;
    const close = (e: PointerEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenu(false);
    };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [menu]);
  useEffect(() => {
    setMenu(false);
  }, [convo.id]);
  const title = convoTitle(convo, me);
  const typers = Object.entries(typingMap)
    .filter(([, until]) => until > Date.now())
    .map(([name]) => name);
  const canWrite = group || !!contact;

  let sub: ReactNode;
  if (typers.length) sub = typingLine(typers, group);
  else if (group) sub = `${convo.members.length} members`;
  else sub = contact ? statusLine(contact.presence) : "Not a contact";

  // Files dropped anywhere on the chat go to the composer.
  const dropProps = canWrite
    ? {
        onDragOver: (e: DragEvent) => {
          if (!e.dataTransfer.types.includes("Files")) return;
          e.preventDefault();
          setDragging(true);
        },
        onDragLeave: (e: DragEvent) => {
          if (e.currentTarget === e.target) setDragging(false);
        },
        onDrop: (e: DragEvent) => {
          if (!e.dataTransfer.files.length) return;
          e.preventDefault();
          setDragging(false);
          setDropped([...e.dataTransfer.files]);
        },
      }
    : {};

  return (
    <section className={`chat${dragging ? " is-dropping" : ""}`} {...dropProps}>
      <header className="chat-head">
        <button className="icon-btn back" onClick={closeChat} aria-label="Back to list">
          <BackIcon />
        </button>
        <Avatar name={title} size={36} group={group} />
        <div className="chat-who">
          <p className="chat-name">{title}</p>
          <p className={`chat-sub${typers.length ? " is-typing" : ""}${contact?.presence?.online ? " is-online" : ""}`}>
            {sub}
          </p>
        </div>
        {!online && <span className="tag tag-warn">Reconnecting</span>}
        {peer && contact && (
          <button
            className="icon-btn head-call"
            onClick={() => void startCall(convo.id, peer)}
            disabled={!!call || !online}
            aria-label={`Call ${peer}`}
            title={call ? "You are in a call" : `Voice call ${peer}`}
          >
            <PhoneIcon />
          </button>
        )}
        {peer && contact && (
          <button
            className="icon-btn head-call"
            onClick={() => void startCall(convo.id, peer, true)}
            disabled={!!call || !online}
            aria-label={`Video call ${peer}`}
            title={call ? "You are in a call" : `Video call ${peer}`}
          >
            <VideoIcon />
          </button>
        )}
        {/* Inline on wide screens; behind the "more" button on small ones. */}
        <div ref={menuRef} className={`head-actions${menu ? " is-open" : ""}`}>
          <button
            className="icon-btn head-more"
            onClick={() => setMenu(!menu)}
            aria-label="More actions"
            aria-expanded={menu}
          >
            <MoreIcon />
          </button>
          <div className="head-menu">
            <button
              className="btn btn-quiet btn-small"
              onClick={() => {
                setMenu(false);
                setShelf(true);
              }}
              title="Kept messages and fading"
            >
              Kept
            </button>
            {group && (
              <button
                className="btn btn-quiet btn-small"
                onClick={() => {
                  setMenu(false);
                  setInfo(true);
                }}
              >
                Info
              </button>
            )}
            {peer && peer !== me && (
              <button
                className="btn btn-quiet btn-small"
                onClick={() => {
                  setMenu(false);
                  setReporting({ username: peer });
                }}
              >
                Report
              </button>
            )}
            {peer && contact && (
              <ConfirmButton
                className="btn btn-quiet btn-small"
                label="Block"
                confirmLabel="Block them?"
                onConfirm={() => {
                  void contactAction("block", peer);
                  closeChat();
                }}
              />
            )}
          </div>
        </div>
      </header>
      {convo.fade_after_secs ? (
        <p className="fade-banner">
          <span className="fade-banner-mark" aria-hidden="true" />
          New messages fade after {fadeLabel(convo.fade_after_secs)}
          {convo.fade_set_by ? ` (set by ${convo.fade_set_by === me ? "you" : convo.fade_set_by})` : ""}. Keep the ones
          that matter.
          <button className="fade-banner-link" onClick={() => setShelf(true)}>
            Change
          </button>
        </p>
      ) : null}
      <MessageList convo={convo} canWrite={canWrite} onDraft={setDraft} onReport={setReporting} />
      {canWrite ? (
        <Composer
          convo={convo}
          title={title}
          draft={draft}
          setDraft={setDraft}
          dropped={dropped}
          onTakeDropped={() => setDropped([])}
        />
      ) : (
        <p className="composer-closed">
          You can read this conversation, but you can only write to people in your contacts.
        </p>
      )}
      {info && group && <GroupInfoDialog convo={convo} onClose={() => setInfo(false)} />}
      {reporting && <ReportDialog target={reporting} onClose={() => setReporting(null)} />}
      {shelf && <KeptDialog convo={convo} onClose={() => setShelf(false)} />}
    </section>
  );
}

function MessageList({
  convo,
  canWrite,
  onDraft,
  onReport,
}: {
  convo: Conversation;
  canWrite: boolean;
  onDraft: (draft: Draft) => void;
  onReport: (target: ReportTarget) => void;
}) {
  const id = convo.id;
  const chat = useStore((s) => chatOf(s, id));
  const me = useStore((s) => s.session?.username);
  const [selected, setSelected] = useState<number | null>(null);
  const [viewing, setViewing] = useState<Attachment | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const snapshot = useRef({ id: 0, count: 0, firstId: 0, height: 0, top: 0, nearBottom: true });
  const group = convo.kind === "group";
  const title = convoTitle(convo, me);

  // Keep the view where the reader expects it: at the bottom for new messages,
  // and anchored in place when older ones are added above.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const prev = snapshot.current;
    const first = chat.messages[0]?.id ?? 0;
    const last = chat.messages[chat.messages.length - 1];
    if (prev.id !== id) {
      el.scrollTop = el.scrollHeight;
    } else if (first !== prev.firstId && prev.count > 0 && first < prev.firstId) {
      el.scrollTop = el.scrollHeight - prev.height + prev.top;
    } else if (chat.messages.length > prev.count && (prev.nearBottom || last?.from === me)) {
      el.scrollTop = el.scrollHeight;
    }
    snapshot.current = {
      id,
      count: chat.messages.length,
      firstId: first,
      height: el.scrollHeight,
      top: el.scrollTop,
      nearBottom: el.scrollHeight - el.scrollTop - el.clientHeight < 120,
    };
  }, [chat.messages, id, me]);

  function onScroll() {
    const el = box.current;
    if (!el) return;
    snapshot.current.top = el.scrollTop;
    snapshot.current.height = el.scrollHeight;
    snapshot.current.nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
    if (el.scrollTop < 80) void loadOlder(id);
  }

  // A message picked in search: scroll to it once it is rendered.
  const focus = useStore((s) => s.focusMessage);
  useEffect(() => {
    if (focus === null || !chat.messages.some((m) => m.id === focus)) return;
    setState({ focusMessage: null });
    requestAnimationFrame(() => jumpTo(focus));
  }, [focus, chat.messages]);

  function jumpTo(messageId: number) {
    const target = document.getElementById(`msg-${messageId}`);
    if (!target) {
      toast("That message is further up. Scroll up to load it.");
      return;
    }
    target.scrollIntoView({ block: "center", behavior: "smooth" });
    target.classList.add("is-flash");
    setTimeout(() => target.classList.remove("is-flash"), 1400);
  }

  // The receipt goes under my newest message only.
  const lastMine = [...chat.messages].reverse().find((m) => m.from === me && !m.deleted);
  // Only people who share read receipts with you count.
  const others = convo.members.filter((m) => m.username !== me && m.shares_receipts);
  function receipt(m: Message): string | null {
    if (m.id !== lastMine?.id || others.length === 0) return null;
    const seen = others.filter((o) => o.last_read_id >= m.id).length;
    if (!group) return seen ? "Seen" : "Sent";
    if (seen === 0) return "Sent";
    return seen === others.length ? "Seen by everyone" : `Seen by ${seen} of ${others.length}`;
  }

  return (
    <div className="messages" ref={box} onScroll={onScroll} aria-live="polite">
      {!chat.loaded && !chat.messages.length && <p className="messages-note">Loading</p>}
      {chat.loaded && (chat.done || !chat.messages.length) && (
        <div className="messages-start">
          <Avatar name={title} size={56} group={group} />
          <p className="messages-start-name">{title}</p>
          <p className="hint">
            {chat.messages.length
              ? "This is where your conversation began."
              : group
                ? "Say hello to the group."
                : `Say hello to ${title}.`}
          </p>
        </div>
      )}
      {chat.loading && <p className="messages-note">Loading earlier messages</p>}
      {groupByDay(chat.messages).map(([day, messages]) => (
        <div key={day} className="day">
          <p className="day-label">
            <span>{dayLabel(day)}</span>
          </p>
          {messages.map((m, i) => {
            const joined = joins(messages[i - 1], m);
            const r = receipt(m);
            return (
              <Bubble
                key={m.id}
                message={m}
                me={me}
                joined={joined}
                showName={group && !joined && m.from !== me}
                selected={selected === m.id}
                canWrite={canWrite}
                receipt={r}
                onSelect={() => setSelected((cur) => (cur === m.id ? null : m.id))}
                onReply={() => {
                  setSelected(null);
                  onDraft({ mode: "reply", message: m });
                }}
                onEdit={() => {
                  setSelected(null);
                  onDraft({ mode: "edit", message: m });
                }}
                onJump={jumpTo}
                onOpenFile={setViewing}
                onReport={() => {
                  setSelected(null);
                  onReport({ username: m.from, message: m });
                }}
              />
            );
          })}
        </div>
      ))}
      {viewing && <Lightbox file={viewing} onClose={() => setViewing(null)} />}
    </div>
  );
}

const joins = (prev: Message | undefined, m: Message) =>
  !!prev && prev.from === m.from && m.sent_at - prev.sent_at < GROUP_MS;

function groupByDay(messages: Message[]): [number, Message[]][] {
  const days = new Map<number, Message[]>();
  for (const m of messages) {
    const day = startOfDay(m.sent_at);
    days.set(day, [...(days.get(day) ?? []), m]);
  }
  return [...days];
}

function Bubble({
  message,
  me,
  joined,
  showName,
  selected,
  canWrite,
  receipt,
  onSelect,
  onReply,
  onEdit,
  onJump,
  onOpenFile,
  onReport,
}: {
  message: Message;
  me: string | undefined;
  joined: boolean;
  showName: boolean;
  selected: boolean;
  canWrite: boolean;
  receipt: string | null;
  onSelect: () => void;
  onReply: () => void;
  onEdit: () => void;
  onJump: (id: number) => void;
  onOpenFile: (file: Attachment) => void;
  onReport: () => void;
}) {
  const mine = message.from === me;
  const quote = message.reply_to;
  const editable = mine && canWrite && Date.now() - message.sent_at < EDIT_WINDOW_MS;
  // Keeping needs no write access, so even a chat you can no longer write in has actions.
  const actions = !message.deleted;
  const fadeSoon =
    !message.kept && message.fade_at && message.fade_at - Date.now() < 24 * 3600 * 1000 ? message.fade_at : null;
  const hover = [
    new Date(message.sent_at).toLocaleString(),
    message.kept ? `Kept${message.kept_by ? ` by ${message.kept_by === me ? "you" : message.kept_by}` : ""}` : "",
    !message.kept && message.fade_at ? `Fades ${new Date(message.fade_at).toLocaleString()}` : "",
  ]
    .filter(Boolean)
    .join("\n");
  const [tray, setTray] = useState(false);

  return (
    <div
      id={`msg-${message.id}`}
      className={`msg${mine ? " is-mine" : ""}${joined ? " is-joined" : ""}${selected ? " is-selected" : ""}${message.kept ? " is-kept" : ""}`}
    >
      {showName && <p className="msg-sender">{message.from}</p>}
      <div className="msg-body">
        <div className="bubble" title={hover} onClick={onSelect}>
          {quote && (
            <button
              className="quote"
              onClick={(e) => {
                e.stopPropagation();
                onJump(quote.id);
              }}
            >
              <span className="quote-from">{quote.from === me ? "You" : quote.from}</span>
              <span className="quote-text">{quote.deleted ? "Message deleted" : quote.body || "Attachment"}</span>
            </button>
          )}
          {message.attachments.length > 0 && <AttachmentList files={message.attachments} onOpen={onOpenFile} />}
          {message.deleted ? (
            <span className="bubble-text is-deleted">Message deleted</span>
          ) : (
            message.body && <span className="bubble-text">{message.body}</span>
          )}
          <span className="bubble-time">
            {message.kept && <span className="kept-mark" aria-label="Kept" />}
            {fadeSoon && <span className="fade-hint">{fadesIn(fadeSoon)} </span>}
            {message.edited_at && !message.deleted ? "edited " : ""}
            {clock(message.sent_at)}
          </span>
        </div>
        {actions && (
          <div className="msg-actions">
            {canWrite && (
              <button className="msg-action" onClick={onReply}>
                Reply
              </button>
            )}
            {canWrite && (
              <button className="msg-action" onClick={() => setTray((t) => !t)} aria-expanded={tray}>
                React
              </button>
            )}
            <button className="msg-action" onClick={() => void setKept(message, !message.kept)}>
              {message.kept ? "Unkeep" : "Keep"}
            </button>
            {editable && (
              <button className="msg-action" onClick={onEdit}>
                Edit
              </button>
            )}
            {!mine && (
              <button className="msg-action" onClick={onReport}>
                Report
              </button>
            )}
            {mine && (
              <ConfirmButton
                className="msg-action"
                label="Delete"
                confirmLabel="Delete for everyone?"
                onConfirm={() => void deleteMessage(message.id)}
              />
            )}
          </div>
        )}
      </div>
      {tray && (
        <div className="react-tray" role="group" aria-label="Pick a reaction">
          {QUICK_REACTIONS.map((emoji) => (
            <button
              key={emoji}
              className="react-pick"
              onClick={() => {
                setTray(false);
                void react(message.id, emoji);
              }}
              aria-label={`React with ${emoji}`}
            >
              {emoji}
            </button>
          ))}
        </div>
      )}
      {message.reactions.length > 0 && (
        <div className="reactions">
          {message.reactions.map((r) => {
            const minePick = me !== undefined && r.users.includes(me);
            return (
              <button
                key={r.emoji}
                className={`reaction${minePick ? " is-mine" : ""}`}
                title={r.users.join(", ")}
                disabled={!canWrite}
                onClick={() => void react(message.id, r.emoji)}
              >
                <span>{r.emoji}</span>
                <span className="reaction-count">{r.users.length}</span>
              </button>
            );
          })}
        </div>
      )}
      {receipt && <p className={`receipt${receipt.startsWith("Seen") ? " is-seen" : ""}`}>{receipt}</p>}
    </div>
  );
}

/** A file being uploaded (or ready) for the next message. */
interface Pending {
  key: number;
  file: File;
  progress: number;
  /** Local preview for images, shown before the upload finishes. */
  preview: string | null;
  done: Attachment | null;
  error: string | null;
  abort: () => void;
}

let pendingKey = 0;

function Composer({
  convo,
  title,
  draft,
  setDraft,
  dropped,
  onTakeDropped,
}: {
  convo: Conversation;
  title: string;
  draft: Draft;
  setDraft: (draft: Draft) => void;
  dropped: File[];
  onTakeDropped: () => void;
}) {
  const me = useStore((s) => s.session?.username);
  const [text, setText] = useState("");
  const [pending, setPending] = useState<Pending[]>([]);
  const area = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const editing = draft?.mode === "edit";
  const uploading = pending.some((p) => !p.done && !p.error);
  const ready = pending.filter((p) => p.done).map((p) => p.done!.id);
  const [recorder, setRecorder] = useState<Recorder | null>(null);
  const [voiceProgress, setVoiceProgress] = useState<number | null>(null);
  const showMic = !editing && !text.trim() && pending.length === 0;

  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 168)}px`;
  }, [text]);

  // Starting an edit loads the message into the box; any new draft takes focus.
  useEffect(() => {
    if (draft?.mode === "edit") setText(draft.message.body);
    if (draft) area.current?.focus();
  }, [draft]);

  useEffect(() => {
    if (!dropped.length) return;
    addFiles(dropped);
    onTakeDropped();
  }, [dropped]);

  // Leaving the chat cancels unfinished uploads and recordings, and frees previews.
  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  const recorderRef = useRef(recorder);
  recorderRef.current = recorder;
  useEffect(
    () => () => {
      for (const p of pendingRef.current) {
        if (!p.done) p.abort();
        if (p.preview) URL.revokeObjectURL(p.preview);
      }
      recorderRef.current?.discard();
    },
    [],
  );

  async function startVoice() {
    try {
      setRecorder(await startRecording());
    } catch (e) {
      toast(micError(e));
    }
  }

  function discardVoice() {
    recorder?.discard();
    setRecorder(null);
  }

  /** Stops recording, uploads, and sends the voice message on its own. */
  async function finishVoice() {
    const rec = recorderRef.current;
    if (!rec) return;
    setRecorder(null);
    const replyTo = draft?.mode === "reply" ? draft.message.id : undefined;
    try {
      const { file, voice } = await rec.finish();
      if (voice.duration_ms < 700) {
        toast("That was too short to send.");
        return;
      }
      setVoiceProgress(0);
      const done = await uploadFile(convo.id, file, setVoiceProgress, voice).promise;
      sendMessage(convo.id, "", replyTo, [done.id]);
      if (replyTo) setDraft(null);
    } catch (e) {
      toast(`Voice message not sent: ${errorText(e)}`);
    } finally {
      setVoiceProgress(null);
    }
  }

  function update(key: number, patch: Partial<Pending>) {
    setPending((list) => list.map((p) => (p.key === key ? { ...p, ...patch } : p)));
  }

  function addFiles(files: File[]) {
    if (editing) {
      toast("Files cannot be added while editing a message.");
      return;
    }
    const room = MAX_ATTACHMENTS_PER_MESSAGE - pending.length;
    if (files.length > room) toast(`A message can carry at most ${MAX_ATTACHMENTS_PER_MESSAGE} files.`);
    for (const file of files.slice(0, Math.max(room, 0))) {
      if (file.size > MAX_ATTACHMENT_BYTES) {
        toast(`${file.name} is larger than ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB.`);
        continue;
      }
      const key = ++pendingKey;
      const upload = uploadFile(convo.id, file, (progress) => update(key, { progress }));
      const preview = file.type.startsWith("image/") ? URL.createObjectURL(file) : null;
      setPending((list) => [
        ...list,
        { key, file, progress: 0, preview, done: null, error: null, abort: upload.abort },
      ]);
      upload.promise.then(
        (done) => update(key, { done, progress: 1 }),
        (e: Error) => update(key, { error: e.message }),
      );
    }
  }

  function removePending(key: number) {
    setPending((list) => {
      const p = list.find((x) => x.key === key);
      if (p && !p.done) p.abort();
      if (p?.preview) URL.revokeObjectURL(p.preview);
      return list.filter((x) => x.key !== key);
    });
  }

  function clearPending() {
    for (const p of pending) if (p.preview) URL.revokeObjectURL(p.preview);
    setPending([]);
  }

  function cancel() {
    if (editing) setText("");
    setDraft(null);
  }

  const canSend = !uploading && (text.trim().length > 0 || ready.length > 0);

  function send() {
    if (!canSend) return;
    if (editing) {
      if (text !== draft.message.body) void editMessage(draft.message.id, text);
    } else {
      sendMessage(convo.id, text, draft?.mode === "reply" ? draft.message.id : undefined, ready);
      clearPending();
    }
    setText("");
    setDraft(null);
    area.current?.focus();
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send();
    } else if (e.key === "Escape" && draft) {
      e.preventDefault();
      cancel();
    }
  }

  function onPaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    if (!e.clipboardData.files.length) return;
    e.preventDefault();
    addFiles([...e.clipboardData.files]);
  }

  return (
    <div className="composer-wrap">
      {draft && (
        <div className="draft-bar">
          <span className="draft-label">
            {editing ? "Editing" : `Replying to ${draft.message.from === me ? "yourself" : draft.message.from}`}
          </span>
          <span className="draft-text">{draft.message.body || attachmentLabel(draft.message)}</span>
          <button className="icon-btn" onClick={cancel} aria-label="Cancel">
            <CloseIcon />
          </button>
        </div>
      )}
      {voiceProgress !== null && (
        <p className="voice-sending">
          <MicIcon /> Sending voice message {Math.round(voiceProgress * 100)}%
        </p>
      )}
      {pending.length > 0 && (
        <ul className="pending">
          {pending.map((p) => (
            <li key={p.key} className={`pending-item${p.error ? " is-error" : ""}`}>
              {p.preview ? (
                <img className="pending-preview" src={p.preview} alt="" />
              ) : (
                <span className="pending-preview file-ext">FILE</span>
              )}
              <span className="pending-meta">
                <span className="file-name">{p.file.name}</span>
                <span className="file-size">
                  {p.error ?? (p.done ? humanSize(p.file.size) : `${Math.round(p.progress * 100)}%`)}
                </span>
              </span>
              {!p.done && !p.error && <span className="pending-bar" style={{ transform: `scaleX(${p.progress})` }} />}
              <button className="icon-btn" onClick={() => removePending(p.key)} aria-label={`Remove ${p.file.name}`}>
                <CloseIcon />
              </button>
            </li>
          ))}
        </ul>
      )}
      <form
        className="composer"
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
      >
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            addFiles([...(e.target.files ?? [])]);
            e.target.value = "";
          }}
        />
        {recorder ? (
          <>
            <RecordingBar recorder={recorder} onDiscard={discardVoice} onLimit={() => void finishVoice()} />
            <button type="button" className="send" onClick={() => void finishVoice()} aria-label="Send voice message">
              <SendIcon />
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className="icon-btn attach"
              onClick={() => picker.current?.click()}
              disabled={editing}
              aria-label="Attach files"
              title="Attach files (you can also paste or drop them)"
            >
              <AttachIcon />
            </button>
            <textarea
              ref={area}
              rows={1}
              value={text}
              maxLength={MAX_CHARS}
              placeholder={editing ? "Edit your message" : ready.length ? "Add a caption" : `Message ${title}`}
              onChange={(e) => {
                setText(e.target.value);
                if (!editing && e.target.value) notifyTyping(convo.id);
              }}
              onKeyDown={onKeyDown}
              onPaste={onPaste}
              autoFocus={window.matchMedia("(min-width: 761px)").matches}
            />
            {showMic ? (
              <button
                type="button"
                className="send mic"
                onClick={() => void startVoice()}
                disabled={voiceProgress !== null}
                aria-label="Record a voice message"
                title="Record a voice message"
              >
                <MicIcon />
              </button>
            ) : (
              <button className="send" disabled={!canSend} aria-label={editing ? "Save edit" : "Send"}>
                <SendIcon />
              </button>
            )}
          </>
        )}
      </form>
    </div>
  );
}

/** While recording: discard, a running time and a live level meter. */
function RecordingBar({
  recorder,
  onDiscard,
  onLimit,
}: {
  recorder: Recorder;
  onDiscard: () => void;
  onLimit: () => void;
}) {
  const [levels, setLevels] = useState<number[]>([]);
  useEffect(() => {
    let frame = 0;
    let last = 0;
    const loop = (now: number) => {
      if (now - last > 80) {
        last = now;
        if (recorder.elapsed() >= MAX_VOICE_MS) {
          onLimit();
          return;
        }
        setLevels((all) => [...all.slice(-47), recorder.level()]);
      }
      frame = requestAnimationFrame(loop);
    };
    frame = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(frame);
  }, [recorder]);
  return (
    <div className="recording" role="status" aria-label="Recording a voice message">
      <button type="button" className="icon-btn" onClick={onDiscard} aria-label="Discard recording" title="Discard">
        <CloseIcon />
      </button>
      <span className="rec-dot" aria-hidden="true" />
      <span className="rec-time">{voiceTime(recorder.elapsed())}</span>
      <span className="rec-meter" aria-hidden="true">
        {levels.map((l, i) => (
          <span key={i} style={{ height: `${Math.max(10, l * 100)}%` }} />
        ))}
      </span>
    </div>
  );
}

function attachmentLabel(m: Message): string {
  const voice = m.attachments.length === 1 && m.attachments[0].voice;
  return voice ? `Voice message ${voiceTime(voice.duration_ms)}` : "Attachment";
}

/** "fades in 40 min", "fades in 3 h". */
function fadesIn(ms: number): string {
  const minutes = Math.max(1, Math.round((ms - Date.now()) / 60_000));
  return minutes < 60 ? `fades in ${minutes} min` : `fades in ${Math.round(minutes / 60)} h`;
}
