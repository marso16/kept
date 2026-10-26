import {
  type CSSProperties,
  type ClipboardEvent,
  type PointerEvent as ReactPointerEvent,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { EncryptionDialog } from "./EncryptionDialog";
import type { OutboxItem } from "../offline";
import { touchFirst } from "../hints";
import { Hint } from "./Hint";
import { buzz } from "../feedback";
import {
  closeChat,
  contactAction,
  deleteMessage,
  editMessage,
  errorText,
  setKept,
  setPinned,
  loadOlder,
  notifyTyping,
  openMessage,
  react,
  scheduleMessage,
  cancelScheduled,
  sendMessage,
  retryWaiting,
  discardWaiting,
  toast,
} from "../actions";
import { setDraft as saveDraft } from "../drafts";
import { joinGroupCall, useGroupCall } from "../groupcall";
import { humanSize, uploadSealed } from "../files";
import { MAX_VOICE_MS, type Recorder, micError, startRecording, voiceTime } from "../voice";
import { avatarColour, clock, dayLabel, lastSeen, lastSeenShort, startOfDay } from "../format";
import {
  chatColour,
  chatOf,
  convoTitle,
  getState,
  mentionsMe,
  otherMember,
  setState,
  typingIn,
  useStore,
} from "../store";
import {
  type Attachment,
  type Conversation,
  EDIT_WINDOW_MS,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  type Message,
  type Poll,
  type ScheduledMessage,
  type Presence,
  QUICK_REACTIONS,
  fadeLabel,
} from "../types";
import { AttachmentList, Lightbox } from "./Attachments";
import { ConfirmButton } from "./ConfirmButton";
import { GroupInfoDialog } from "./GroupDialogs";
import { KeptDialog } from "./KeptDialog";
import { ReportDialog, type ReportTarget } from "./ReportDialog";
import {
  AttachIcon,
  BackIcon,
  ClockIcon,
  CloseIcon,
  MicIcon,
  MoreIcon,
  PhoneIcon,
  PinIcon,
  ReplyIcon,
  SendIcon,
  SmileIcon,
  VideoIcon,
} from "./Icons";
import { GroupCallBanner } from "./GroupCallView";
import { MediaDialog } from "./MediaDialog";
import { NewPollDialog, PollCard } from "./Polls";
import { LocationCard, LocationDialog } from "./Location";
import { RichText } from "./RichText";
import { SchedulePicker, ScheduledStrip, whenLabel } from "./Schedule";
import { startCall, useCall } from "../calls";
import { useBackClose } from "../back";
import { ColourDialog } from "./ColourDialog";
import { AvatarButton } from "./AvatarButton";
import { type MediaKind, type Quality, mediaKind, preparePhoto } from "../media";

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

/** Three dots that hop, for someone typing. */
const Dots = () => (
  <span className="dots" aria-hidden="true">
    <i />
    <i />
    <i />
  </span>
);

function typingLine(names: string[], group: boolean): ReactNode {
  const who = !group
    ? "typing"
    : names.length === 1
      ? `${names[0]} is typing`
      : names.length === 2
        ? `${names[0]} and ${names[1]} are typing`
        : "Several people are typing";
  return (
    <>
      {who}
      <Dots />
    </>
  );
}

/** Only emoji, one to three of them (no text): drawn large. 0 when not. */
function emojiCount(text: string): number {
  const trimmed = text.trim();
  if (typeof Intl.Segmenter !== "function") return 0;
  if (!trimmed || trimmed.length > 40 || /[\p{L}\p{N}]/u.test(trimmed)) return 0;
  const parts = [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(trimmed)]
    .map((p) => p.segment)
    .filter((p) => p.trim());
  const emoji = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u;
  return parts.length <= 3 && parts.every((p) => emoji.test(p)) ? parts.length : 0;
}

export function ChatView({ id }: { id: number }) {
  const convo = useStore((s) => s.convos[id]);
  if (!convo) return null;
  return <ChatScreen convo={convo} />;
}

function ChatScreen({ convo }: { convo: Conversation }) {
  useBackClose(closeChat);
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
  const [media, setMedia] = useState(false);
  const [colouring, setColouring] = useState(false);
  const [encryption, setEncryption] = useState(false);
  const colour = chatColour(convo, me);
  const call = useCall();
  const gc = useGroupCall();
  const busy = !!call || !!gc;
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
  const talking = useStore((s) => chatOf(s, convo.id).messages.length > 0);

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
    <section
      className={`chat${dragging ? " is-dropping" : ""}`}
      style={{ "--chat": colour } as CSSProperties}
      {...dropProps}
    >
      <header className="chat-head">
        <button className="icon-btn back" onClick={closeChat} aria-label="Back to list">
          <BackIcon />
        </button>
        <span className="chat-face">
          <AvatarButton name={title} size={42} group={group} convoId={convo.id} color={colour} />
          {contact?.presence?.online && <span className="online-dot" aria-label="Online" />}
        </span>
        <div className="chat-who">
          <p className="chat-name">{title}</p>
          <p className={`chat-sub${typers.length ? " is-typing" : ""}${contact?.presence?.online ? " is-online" : ""}`}>
            {sub}
          </p>
        </div>
        {!online && (
          <span className="tag tag-warn" title="What you write waits here and sends when you are back">
            {navigator.onLine ? "Reconnecting" : "Offline"}
          </span>
        )}
        {peer && contact && (
          <button
            className="icon-btn head-call"
            onClick={() => void startCall(convo.id, peer)}
            disabled={busy || !online}
            aria-label={`Call ${peer}`}
            title={busy ? "You are in a call" : `Voice call ${peer}`}
          >
            <PhoneIcon />
          </button>
        )}
        {peer && contact && (
          <button
            className="icon-btn head-call"
            onClick={() => void startCall(convo.id, peer, true)}
            disabled={busy || !online}
            aria-label={`Video call ${peer}`}
            title={busy ? "You are in a call" : `Video call ${peer}`}
          >
            <VideoIcon />
          </button>
        )}
        {group && (
          <button
            className="icon-btn head-call"
            onClick={() => void joinGroupCall(convo.id)}
            disabled={busy || !online}
            aria-label="Call the group"
            title={busy ? "You are in a call" : "Start or join a group call (up to 4 people)"}
          >
            <PhoneIcon />
          </button>
        )}
        {group && (
          <button
            className="icon-btn head-call"
            onClick={() => void joinGroupCall(convo.id, true)}
            disabled={busy || !online}
            aria-label="Video call the group"
            title={busy ? "You are in a call" : "Start or join a group video call (up to 4 people)"}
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
            <button
              className="btn btn-quiet btn-small"
              onClick={() => {
                setMenu(false);
                setMedia(true);
              }}
              title="Photos, files, voice messages and links in this chat"
            >
              Media
            </button>
            <button
              className="btn btn-quiet btn-small"
              onClick={() => {
                setMenu(false);
                setColouring(true);
              }}
              title="This chat's colour on your devices"
            >
              Colour
            </button>
            <button
              className="btn btn-quiet btn-small"
              onClick={() => {
                setMenu(false);
                setEncryption(true);
              }}
              title="End-to-end encryption and safety numbers"
            >
              Encryption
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
                confirmLabel="Block and delete this chat?"
                onConfirm={() => {
                  void contactAction("block", peer);
                  closeChat();
                }}
              />
            )}
          </div>
        </div>
      </header>
      <PinnedBar convo={convo} canWrite={canWrite} />
      {group && <GroupCallBanner conversationId={convo.id} />}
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
      <MessageList convo={convo} canWrite={canWrite} typers={typers} onDraft={setDraft} onReport={setReporting} />
      {canWrite && talking && (
        <Hint id={touchFirst ? "chat-touch" : "chat-pointer"}>
          {touchFirst
            ? "Swipe a message to the right to reply. Press and hold it, or tap the smiley, to react."
            : "Hover a message to reply or react. Double-click it to send a heart."}
        </Hint>
      )}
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
      {media && <MediaDialog convo={convo} onClose={() => setMedia(false)} />}
      {encryption && <EncryptionDialog convo={convo} onClose={() => setEncryption(false)} />}
      {colouring && <ColourDialog convo={convo} current={colour} onClose={() => setColouring(false)} />}
    </section>
  );
}

/** The chat's pinned messages: one at a time, tap to jump to it and on to the next. */
function PinnedBar({ convo, canWrite }: { convo: Conversation; canWrite: boolean }) {
  const me = useStore((s) => s.session?.username);
  const pins = convo.pinned ?? [];
  const [index, setIndex] = useState(0);
  if (!pins.length) return null;
  const pin = pins[index % pins.length];
  return (
    <div className="pinned-bar">
      <button
        className="pinned-open"
        onClick={() => {
          void openMessage(convo.id, pin.id);
          setIndex((i) => (i + 1) % pins.length);
        }}
        title="Show in the chat"
      >
        <PinIcon />
        <span className="pinned-text">
          <span className="pinned-label">
            Pinned{pins.length > 1 ? ` ${(index % pins.length) + 1} of ${pins.length}` : ""}
            {", "}
            {pin.from === me ? "you" : pin.from}
          </span>
          <span className="pinned-body">{pin.body || "Attachment"}</span>
        </span>
      </button>
      {canWrite && (
        <button
          className="icon-btn"
          aria-label="Unpin"
          title="Unpin"
          onClick={() => {
            const message = chatOf(getState(), convo.id).messages.find((m) => m.id === pin.id);
            void setPinned(message ?? ({ id: pin.id, conversation_id: convo.id } as Message), false);
            setIndex(0);
          }}
        >
          <CloseIcon />
        </button>
      )}
    </div>
  );
}

function MessageList({
  convo,
  canWrite,
  typers,
  onDraft,
  onReport,
}: {
  convo: Conversation;
  canWrite: boolean;
  typers: string[];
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
  const members = convo.members.map((m) => m.username);
  const outbox = useStore((s) => s.outbox);
  const waiting = outbox.filter((o) => o.conversation_id === id);
  // Messages newer than the ones on screen when the chat opened get to animate in.
  const lastAtOpen = useRef<number | null>(null);
  if (lastAtOpen.current === null && chat.loaded) {
    lastAtOpen.current = chat.messages[chat.messages.length - 1]?.id ?? 0;
  }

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

  // Someone starts typing while I am at the bottom: keep the dots in view.
  const typing = typers.length > 0;
  useLayoutEffect(() => {
    const el = box.current;
    if (el && typing && snapshot.current.nearBottom) el.scrollTop = el.scrollHeight;
  }, [typing]);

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
          <AvatarButton name={title} size={72} group={group} convoId={convo.id} color={chatColour(convo, me)} />
          <p className="messages-start-name">{title}</p>
          <p className="hint">
            {chat.messages.length
              ? "This is where your conversation began."
              : group
                ? "A quiet room so far. Say hello to the group."
                : `Nothing here yet. Say hello to ${title}.`}
          </p>
          {!chat.messages.length && canWrite && (
            <div className="hello-chips">
              {(group ? ["Hi everyone 👋", "Hello all!"] : ["Hi 👋", "Hey, how are you?"]).map((text) => (
                <button key={text} className="hello-chip" onClick={() => sendMessage(id, text)}>
                  {text}
                </button>
              ))}
            </div>
          )}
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
            // In groups, the sender's face sits beside the last of their run.
            const next = messages[i + 1];
            const face = group && m.from !== me ? (next && joins(m, next) ? "space" : "show") : null;
            const r = receipt(m);
            return (
              <Bubble
                key={m.id}
                message={m}
                me={me}
                joined={joined}
                showName={group && !joined && m.from !== me}
                members={members}
                mentionsMe={group && m.from !== me && mentionsMe(m.body, me)}
                isNew={lastAtOpen.current !== null && m.id > lastAtOpen.current}
                face={face}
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
      {waiting.map((o) => (
        <Waiting key={o.key} item={o} me={me} members={members} />
      ))}
      {typers.length > 0 && (
        <div className="msg typing-bubble" aria-hidden="true">
          <div className="bubble">
            {group && <span className="typing-who">{typers.length === 1 ? typers[0] : `${typers.length} people`}</span>}
            <Dots />
          </div>
        </div>
      )}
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
  members,
  mentionsMe: mentioned,
  isNew,
  face,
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
  members: string[];
  mentionsMe: boolean;
  isNew: boolean;
  face: "show" | "space" | null;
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
  const editable = mine && canWrite && !message.poll && Date.now() - message.sent_at < EDIT_WINDOW_MS;
  // Keeping needs no write access, so even a chat you can no longer write in has actions.
  const actions = !message.deleted;
  const fadeSoon =
    !message.kept && message.fade_at && message.fade_at - Date.now() < 24 * 3600 * 1000 ? message.fade_at : null;
  const hover = [
    new Date(message.sent_at).toLocaleString(),
    message.kept ? `Kept${message.kept_by ? ` by ${message.kept_by === me ? "you" : message.kept_by}` : ""}` : "",
    message.pinned
      ? `Pinned${message.pinned_by ? ` by ${message.pinned_by === me ? "you" : message.pinned_by}` : ""}`
      : "",
    !message.kept && message.fade_at ? `Fades ${new Date(message.fade_at).toLocaleString()}` : "",
  ]
    .filter(Boolean)
    .join("\n");
  const [tray, setTray] = useState(false);
  const trayRef = useRef<HTMLDivElement>(null);
  // The reaction pill closes on a tap anywhere else.
  useEffect(() => {
    if (!tray) return;
    const close = (e: PointerEvent) => {
      if (!trayRef.current?.contains(e.target as Node)) setTray(false);
    };
    const timer = setTimeout(() => document.addEventListener("pointerdown", close));
    return () => {
      clearTimeout(timer);
      document.removeEventListener("pointerdown", close);
    };
  }, [tray]);
  const emoji =
    !message.deleted && !message.poll && !message.attachments.length && !quote ? emojiCount(message.body) : 0;

  // What changed since the last render gets a small animation: a reaction that
  // grew, a fresh Keep or pin. Nothing animates when the chat first opens.
  const before = useRef({ reactions: message.reactions, kept: !!message.kept, pinned: !!message.pinned });
  const grew = new Set(
    message.reactions
      .filter((r) => r.users.length > (before.current.reactions.find((b) => b.emoji === r.emoji)?.users.length ?? 0))
      .map((r) => r.emoji),
  );
  const freshKept = !!message.kept && !before.current.kept;
  const freshPin = !!message.pinned && !before.current.pinned;
  useEffect(() => {
    before.current = { reactions: message.reactions, kept: !!message.kept, pinned: !!message.pinned };
  });

  // Double tap (or double click) loves a message; doing it again keeps the love.
  const [burst, setBurst] = useState(0);
  const lastTap = useRef(0);
  const lastLove = useRef(0);
  function love() {
    if (!canWrite || message.deleted) return;
    // A phone's double tap also arrives as a double click; love once.
    const now = Date.now();
    if (now - lastLove.current < 700) return;
    lastLove.current = now;
    window.getSelection()?.removeAllRanges();
    setBurst((n) => n + 1);
    const already = message.reactions.some((r) => r.emoji === "❤️" && me !== undefined && r.users.includes(me));
    if (!already) {
      buzz("send");
      void react(message.id, "❤️");
    }
  }
  function onTouchEnd() {
    const now = Date.now();
    if (now - lastTap.current < 320) {
      lastTap.current = 0;
      love();
    } else {
      lastTap.current = now;
    }
  }

  // Phones: swipe a message right to reply; press and hold to react.
  const canReact = canWrite && !message.deleted;
  const SWIPE_AT = 56;
  const [dx, setDx] = useState(0);
  const drag = useRef<{ x: number; y: number; id: number; sideways: boolean | null } | null>(null);
  const handled = useRef(false);
  const press = useRef<ReturnType<typeof setTimeout> | null>(null);
  function stopPress() {
    if (press.current) clearTimeout(press.current);
    press.current = null;
  }
  function onPointerDown(e: ReactPointerEvent) {
    if (e.pointerType !== "touch") return;
    drag.current = { x: e.clientX, y: e.clientY, id: e.pointerId, sideways: null };
    stopPress();
    press.current = setTimeout(() => {
      press.current = null;
      if (!canReact) return;
      handled.current = true;
      buzz("tap");
      setTray(true);
    }, 450);
  }
  function onPointerMove(e: ReactPointerEvent) {
    const d = drag.current;
    if (!d || e.pointerId !== d.id) return;
    const mx = e.clientX - d.x;
    const my = e.clientY - d.y;
    if (Math.abs(mx) > 8 || Math.abs(my) > 8) stopPress();
    // Decide once whether this is a sideways swipe or a scroll.
    if (d.sideways === null && (Math.abs(mx) > 10 || Math.abs(my) > 10)) {
      d.sideways = mx > 0 && Math.abs(mx) > Math.abs(my) * 1.3;
    }
    if (d.sideways && canWrite && !message.deleted) {
      const next = Math.min(90, mx * 0.7);
      if (dx < SWIPE_AT && next >= SWIPE_AT) buzz("tap");
      setDx(Math.max(0, next));
    }
  }
  function onPointerEnd() {
    stopPress();
    const d = drag.current;
    drag.current = null;
    if (d?.sideways && dx >= SWIPE_AT) {
      handled.current = true;
      onReply();
    }
    setDx(0);
  }

  return (
    <div
      id={`msg-${message.id}`}
      className={`msg${mine ? " is-mine" : ""}${joined ? " is-joined" : ""}${selected ? " is-selected" : ""}${message.kept ? " is-kept" : ""}${mentioned ? " is-mention" : ""}${message.poll || message.location ? " has-poll" : ""}${isNew ? " is-new" : ""}${face ? " has-face" : ""}${emoji ? ` is-emoji${emoji > 1 ? " is-few" : ""}` : ""}`}
    >
      {showName && (
        <p className="msg-sender" style={{ "--who": avatarColour(message.from) } as CSSProperties}>
          {message.from}
        </p>
      )}
      <div
        className={`msg-body${dx ? " is-swiping" : ""}`}
        style={dx ? { transform: `translateX(${dx}px)` } : undefined}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerEnd}
        onPointerCancel={onPointerEnd}
      >
        {dx > 0 && (
          <span className="swipe-reply" style={{ opacity: Math.min(1, dx / SWIPE_AT) }} aria-hidden="true">
            <ReplyIcon />
          </span>
        )}
        {face === "show" && (
          <span className="msg-face">
            <AvatarButton name={message.from} size={30} />
          </span>
        )}
        <div
          className="bubble"
          title={hover}
          onClick={() => {
            // A swipe or a long press is not also a tap.
            if (handled.current) {
              handled.current = false;
              return;
            }
            onSelect();
          }}
          onDoubleClick={(e) => {
            e.preventDefault();
            love();
          }}
          onTouchEnd={onTouchEnd}
        >
          {burst > 0 && (
            <span key={burst} className="heart-burst" aria-hidden="true" onAnimationEnd={() => setBurst(0)}>
              ❤️
            </span>
          )}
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
          ) : message.poll ? (
            <PollCard message={message} me={me} canWrite={canWrite} />
          ) : message.unreadable ? (
            <span className="bubble-text unreadable">This message cannot be opened on this device.</span>
          ) : message.location ? (
            <LocationCard message={message} mine={mine} />
          ) : (
            message.body && (
              <span className="bubble-text">
                <RichText text={message.body} me={me} members={members} />
              </span>
            )
          )}
          <span className="bubble-time">
            {message.pinned && <span className={`pin-mark${freshPin ? " is-fresh" : ""}`} aria-label="Pinned" />}
            {message.kept && <span className={`kept-mark${freshKept ? " is-fresh" : ""}`} aria-label="Kept" />}
            {fadeSoon && <span className="fade-hint">{fadesIn(fadeSoon)} </span>}
            {message.edited_at && !message.deleted ? "edited " : ""}
            {clock(message.sent_at)}
          </span>
          {canReact && (
            <button
              className="react-btn"
              onClick={(e) => {
                e.stopPropagation();
                setTray((t) => !t);
              }}
              aria-label="React"
              aria-expanded={tray}
              title="React"
            >
              <SmileIcon />
            </button>
          )}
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
            {canWrite && (
              <button className="msg-action" onClick={() => void setPinned(message, !message.pinned)}>
                {message.pinned ? "Unpin" : "Pin"}
              </button>
            )}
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
        <div className="react-tray" role="group" aria-label="Pick a reaction" ref={trayRef}>
          {QUICK_REACTIONS.map((emoji) => (
            <button
              key={emoji}
              className="react-pick"
              onClick={() => {
                setTray(false);
                buzz("send");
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
                className={`reaction${minePick ? " is-mine" : ""}${grew.has(r.emoji) ? " is-pop" : ""}`}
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

/** My message still on its way: offline, or not confirmed by the server yet. */
function Waiting({ item, me, members }: { item: OutboxItem; me?: string; members: string[] }) {
  return (
    <div className={`msg is-mine is-waiting${item.failed ? " is-failed" : ""}`}>
      <div className="msg-body">
        <div className="bubble">
          <RichText text={item.body} me={me} members={members} />
          <span className="bubble-time">{item.failed ? "Not sent" : "Waiting to send"}</span>
        </div>
      </div>
      {item.failed && (
        <p className="waiting-failed">
          {item.failed}{" "}
          <button className="link" onClick={() => retryWaiting(item.key)}>
            Try again
          </button>{" "}
          <button className="link" onClick={() => discardWaiting(item.key)}>
            Delete
          </button>
        </p>
      )}
    </div>
  );
}

/** A file being uploaded (or ready) for the next message. */
interface Pending {
  key: number;
  /** What was picked; `file` is what is being sent (smaller at Standard and HD). */
  source: File;
  file: File;
  kind: MediaKind;
  /** The quality this upload was made at. */
  quality: Quality;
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
  // A draft left in this chat earlier comes back.
  const [text, setText] = useState(() => getState().drafts[convo.id] ?? "");
  const [pending, setPending] = useState<Pending[]>([]);
  const [quality, setQuality] = useState<Quality>("standard");
  const [attachMenu, setAttachMenu] = useState(false);
  const [pollKind, setPollKind] = useState<Poll["kind"] | null>(null);
  const [locating, setLocating] = useState(false);
  const [scheduling, setScheduling] = useState(false);
  const [caret, setCaret] = useState(0);
  const [mentionPick, setMentionPick] = useState(0);
  const [mentionClosed, setMentionClosed] = useState(false);
  const nextCaret = useRef<number | null>(null);
  const attachRef = useRef<HTMLDivElement>(null);
  const group = convo.kind === "group";
  const area = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const editing = draft?.mode === "edit";
  const uploading = pending.some((p) => !p.done && !p.error);
  const ready = pending.filter((p) => p.done).map((p) => p.done!.id);
  const [recorder, setRecorder] = useState<Recorder | null>(null);
  const [voiceProgress, setVoiceProgress] = useState<number | null>(null);
  const showMic = !editing && !text.trim() && pending.length === 0;

  /** The text changed by typing: saved as this chat's draft (edits are not drafts). */
  function updateText(value: string) {
    setText(value);
    setMentionClosed(false);
    if (!editing) saveDraft(convo.id, value);
  }

  /** After an edit ends, the draft that was there before comes back. */
  const restoreDraft = () => setText(getState().drafts[convo.id] ?? "");

  // @ at the start of a word in a group: suggest people in it.
  const query = group && !editing && !mentionClosed ? text.slice(0, caret).match(/(^|[^\w])@(\w{0,32})$/) : null;
  const suggestions = query
    ? [...convo.members.map((m) => m.username).filter((u) => u !== me), "everyone"]
        .filter((n) => n.toLowerCase().startsWith(query[2].toLowerCase()))
        .slice(0, 6)
    : [];

  function pickMention(name: string) {
    const before = text.slice(0, caret).replace(/@\w*$/, `@${name} `);
    updateText(before + text.slice(caret));
    nextCaret.current = before.length;
    setCaret(before.length);
    setMentionPick(0);
  }

  useLayoutEffect(() => {
    const el = area.current;
    if (el && nextCaret.current !== null) {
      el.focus();
      el.setSelectionRange(nextCaret.current, nextCaret.current);
      nextCaret.current = null;
    }
  }, [text]);

  // Something shared from another app, for this chat: into the box, ready to send.
  const share = useStore((s) => s.share);
  useEffect(() => {
    if (!share || share.conversationId !== convo.id) return;
    setState({ share: null });
    if (share.files.length) addFiles(share.files);
    if (share.text.trim()) updateText(text.trim() ? `${text}\n${share.text}` : share.text);
    if (share.skipped) {
      toast(
        share.skipped === 1
          ? "One item could not be shared (too large, or unreadable)."
          : `${share.skipped} items could not be shared (too large, unreadable, or more than 10).`,
      );
    }
    area.current?.focus();
  }, [share]);

  // The attach menu closes on any click outside it.
  useEffect(() => {
    if (!attachMenu) return;
    const close = (e: PointerEvent) => {
      if (!attachRef.current?.contains(e.target as Node)) setAttachMenu(false);
    };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [attachMenu]);

  async function schedule(at: number) {
    setScheduling(false);
    const body = text;
    const replyTo = draft?.mode === "reply" ? draft.message.id : undefined;
    try {
      await scheduleMessage(convo.id, body, at, replyTo);
      toast(`Scheduled for ${whenLabel(at)}`);
      setText("");
      saveDraft(convo.id, "");
      setDraft(null);
    } catch (e) {
      toast(errorText(e));
    }
  }

  /** A scheduled message back into the box, to change and send or schedule again. */
  function editScheduled(m: ScheduledMessage) {
    if (text.trim() && !window.confirm("Replace what you are writing with the scheduled message?")) return;
    updateText(m.body);
    void cancelScheduled(convo.id, m.id);
    toast("Back in the box. Send it, or schedule it again.");
    area.current?.focus();
  }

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
      const done = await uploadSealed(convo.id, file, setVoiceProgress, voice).promise;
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

  /** Prepares (photos get smaller) and uploads one file at a quality. */
  function startUpload(key: number, source: File, kind: MediaKind, q: Quality) {
    let aborted = false;
    let abortUpload = () => {};
    update(key, { quality: q, progress: 0, done: null, error: null, abort: () => ((aborted = true), abortUpload()) });
    void (async () => {
      const file = kind === "photo" ? await preparePhoto(source, q) : source;
      if (aborted) return;
      if (file.size > MAX_ATTACHMENT_BYTES) {
        update(key, { error: `Larger than ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB` });
        return;
      }
      // Sealed here first; the server cannot shrink a video it cannot read,
      // so videos go as they are.
      const upload = uploadSealed(convo.id, file, (progress) => update(key, { progress }));
      abortUpload = upload.abort;
      update(key, { file });
      upload.promise.then(
        (done) => update(key, { done, progress: 1 }),
        (e: Error) => update(key, { error: e.message }),
      );
    })();
  }

  function addFiles(files: File[]) {
    if (editing) {
      toast("Files cannot be added while editing a message.");
      return;
    }
    const room = MAX_ATTACHMENTS_PER_MESSAGE - pending.length;
    if (files.length > room) toast(`A message can carry at most ${MAX_ATTACHMENTS_PER_MESSAGE} files.`);
    for (const file of files.slice(0, Math.max(room, 0))) {
      const kind = mediaKind(file);
      // Big photos and videos can still fit once made smaller; other files cannot.
      if (file.size > MAX_ATTACHMENT_BYTES && (kind !== "photo" || quality === "original")) {
        toast(`${file.name} is larger than ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB.`);
        continue;
      }
      const key = ++pendingKey;
      const preview = file.type.startsWith("image/") ? URL.createObjectURL(file) : null;
      setPending((list) => [
        ...list,
        {
          key,
          source: file,
          file,
          kind,
          quality,
          progress: 0,
          preview,
          done: null,
          error: null,
          abort: () => {},
        },
      ]);
      startUpload(key, file, kind, quality);
    }
  }

  /** A new quality for photos already attached: they are prepared again. */
  function changeQuality(q: Quality) {
    setQuality(q);
    for (const p of pending) {
      if (p.kind !== "photo" || p.quality === q) continue;
      p.abort();
      startUpload(p.key, p.source, p.kind, q);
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
    if (editing) restoreDraft();
    setDraft(null);
  }

  const canSend = !uploading && (text.trim().length > 0 || ready.length > 0);

  function send() {
    if (!canSend) return;
    if (editing) {
      if (text !== draft.message.body) void editMessage(draft.message.id, text);
      restoreDraft();
    } else {
      sendMessage(convo.id, text, draft?.mode === "reply" ? draft.message.id : undefined, ready);
      clearPending();
      setText("");
      saveDraft(convo.id, "");
    }
    setDraft(null);
    area.current?.focus();
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (suggestions.length) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const step = e.key === "ArrowDown" ? 1 : -1;
        setMentionPick((i) => (i + step + suggestions.length) % suggestions.length);
        return;
      }
      if ((e.key === "Enter" || e.key === "Tab") && !e.nativeEvent.isComposing) {
        e.preventDefault();
        pickMention(suggestions[Math.min(mentionPick, suggestions.length - 1)]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setMentionClosed(true);
        return;
      }
    }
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
      <ScheduledStrip conversationId={convo.id} onEdit={editScheduled} />
      {suggestions.length > 0 && (
        <ul className="mention-list" role="listbox" aria-label="Mention someone">
          {suggestions.map((name, i) => (
            <li key={name}>
              <button
                type="button"
                role="option"
                aria-selected={i === mentionPick}
                className={`mention-option${i === mentionPick ? " is-active" : ""}`}
                onPointerDown={(e) => {
                  // Keep the focus in the box.
                  e.preventDefault();
                  pickMention(name);
                }}
              >
                <span>@{name}</span>
                {name === "everyone" && <span className="hint">everyone in the group</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
      {scheduling && (
        <SchedulePicker title="Send it later" onPick={(at) => void schedule(at)} onClose={() => setScheduling(false)} />
      )}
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
      {pending.some((p) => p.kind === "photo") && (
        <div className="quality-bar" role="radiogroup" aria-label="Photo size">
          {(
            [
              ["standard", "Standard"],
              ["hd", "HD"],
              ["original", "Original"],
            ] as const
          ).map(([q, label]) => (
            <button
              key={q}
              type="button"
              role="radio"
              aria-checked={quality === q}
              className="quality-option"
              onClick={() => changeQuality(q)}
            >
              {label}
            </button>
          ))}
          <span className="quality-hint">
            {quality === "standard"
              ? "Smaller, quick to send"
              : quality === "hd"
                ? "Sharper, larger"
                : "Exactly as it is"}
          </span>
        </div>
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
            <div className="attach-wrap" ref={attachRef}>
              <button
                type="button"
                className="icon-btn attach"
                onClick={() => setAttachMenu(!attachMenu)}
                disabled={editing}
                aria-label="Attach a file, start a poll or list, or share your location"
                aria-expanded={attachMenu}
                title="Files (you can also paste or drop them), polls, lists and your location"
              >
                <AttachIcon />
              </button>
              {attachMenu && (
                <div className="attach-menu" role="menu">
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setAttachMenu(false);
                      picker.current?.click();
                    }}
                  >
                    Photo or file
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setAttachMenu(false);
                      setPollKind("poll");
                    }}
                  >
                    Poll
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setAttachMenu(false);
                      setPollKind("list");
                    }}
                  >
                    Shared list
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setAttachMenu(false);
                      setLocating(true);
                    }}
                  >
                    Location
                  </button>
                </div>
              )}
            </div>
            <textarea
              ref={area}
              rows={1}
              value={text}
              maxLength={MAX_CHARS}
              placeholder={editing ? "Edit your message" : ready.length ? "Add a caption" : `Message ${title}`}
              onChange={(e) => {
                updateText(e.target.value);
                setCaret(e.target.selectionStart);
                if (!editing && e.target.value) notifyTyping(convo.id);
              }}
              onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
              onBlur={() => setMentionClosed(true)}
              onFocus={() => setMentionClosed(false)}
              onKeyDown={onKeyDown}
              onPaste={onPaste}
              autoFocus={window.matchMedia("(min-width: 761px)").matches}
            />
            {!editing && !showMic && pending.length === 0 && (
              <button
                type="button"
                className="icon-btn schedule-btn"
                onClick={() => setScheduling(!scheduling)}
                aria-label="Send later"
                aria-expanded={scheduling}
                title="Send later"
              >
                <ClockIcon />
              </button>
            )}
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
      {locating && <LocationDialog conversationId={convo.id} onClose={() => setLocating(false)} />}
      {pollKind && <NewPollDialog conversationId={convo.id} kind={pollKind} onClose={() => setPollKind(null)} />}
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
