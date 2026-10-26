import { type CSSProperties, useEffect, useState } from "react";
import { EmptyState } from "./EmptyState";
import { Hint } from "./Hint";
import { touchFirst } from "../hints";
import { errorText, openChat, openMessage, searchHere } from "../actions";
import { listTime } from "../format";
import { voiceTime } from "../voice";
import { chatColour, convoTitle, otherMember, setState, useStore } from "../store";
import type { Conversation, Message } from "../types";
import { Avatar } from "./Avatar";
import { NewGroupDialog } from "./GroupDialogs";

export function ChatsPanel() {
  const convos = useStore((s) => s.convos);
  const current = useStore((s) => s.current);
  const typing = useStore((s) => s.typing);
  const drafts = useStore((s) => s.drafts);
  const groupCalls = useStore((s) => s.groupCalls);
  const me = useStore((s) => s.session?.username);
  const online = useStore((s) => s.contacts.contacts);
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState(false);
  const [hits, setHits] = useState<Message[] | null>(null);
  const [searchError, setSearchError] = useState("");

  // Message search runs once typing pauses, for 2 or more characters.
  useEffect(() => {
    const text = query.trim();
    setSearchError("");
    if (text.length < 2) {
      setHits(null);
      return;
    }
    let live = true;
    const timer = setTimeout(() => {
      searchHere(text).then(
        (found) => live && setHits(found),
        (e) => live && setSearchError(errorText(e)),
      );
    }, 300);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [query]);

  const q = query.trim().toLowerCase();
  const activity = (c: Conversation) => c.last_message?.sent_at ?? c.created_at;
  const list = Object.values(convos)
    // Empty direct chats only show while open; empty groups always show.
    .filter((c) => c.last_message || c.kind === "group" || c.id === current)
    .filter((c) => convoTitle(c, me).toLowerCase().includes(q))
    .sort((a, b) => activity(b) - activity(a));

  return (
    <>
      <header className="panel-head panel-head-row">
        <div>
          <p className="eyebrow">{greeting()}</p>
          <h2>Chats</h2>
        </div>
        <button className="btn btn-small btn-primary" onClick={() => setCreating(true)}>
          New group
        </button>
      </header>
      <div className="panel-tools">
        <input
          className="input"
          placeholder="Search chats and messages"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label="Search chats and messages"
        />
      </div>
      {touchFirst && list.length > 0 && !q && (
        <Hint id="page-swipe">Swipe left or right to move between Chats, Contacts and Profile.</Hint>
      )}
      <ul className="list">
        {list.length === 0 && (
          <li>
            {q ? (
              <EmptyState art="search" title="No chats by that name" compact>
                Messages that match are listed below, if there are any.
              </EmptyState>
            ) : (
              <EmptyState
                art="chats"
                title="Your circle starts here"
                actions={
                  <button className="btn btn-primary" onClick={() => setState({ panel: "contacts" })}>
                    Add someone
                  </button>
                }
              >
                Kept stays quiet until you add the people you care about. Once someone says yes, your chat with them
                appears here.
              </EmptyState>
            )}
          </li>
        )}
        {list.map((c) => {
          const title = convoTitle(c, me);
          const typers = Object.entries(typing[c.id] ?? {})
            .filter(([, until]) => until > Date.now())
            .map(([name]) => name);
          return (
            <li key={c.id}>
              <button
                className={`row${c.id === current ? " is-active" : ""}${c.unread ? " is-unread" : ""}`}
                style={{ "--chat": chatColour(c, me) } as CSSProperties}
                onClick={() => openChat(c.id)}
              >
                <span className="chat-face">
                  <Avatar name={title} size={52} group={c.kind === "group"} convoId={c.id} color={chatColour(c, me)} />
                  {c.kind === "direct" &&
                    online.some((x) => x.username === otherMember(c, me) && x.presence?.online) && (
                      <span className="online-dot" aria-label="Online" />
                    )}
                </span>
                <span className="row-main">
                  <span className="row-top">
                    <span className="row-name">{title}</span>
                    <span className="row-time">{c.last_message ? listTime(c.last_message.sent_at) : ""}</span>
                  </span>
                  <span className="row-bottom">
                    {typers.length ? (
                      <span className="row-preview is-typing">
                        {c.kind === "group" ? `${typers[0]} is typing...` : "typing..."}
                      </span>
                    ) : groupCalls[c.id] ? (
                      <span className="row-preview is-call">Call going on</span>
                    ) : drafts[c.id] && c.id !== current ? (
                      <span className="row-preview">
                        <span className="row-draft">Draft:</span> {drafts[c.id].split("\n")[0]}
                      </span>
                    ) : (
                      <span className="row-preview">{preview(c, me)}</span>
                    )}
                    {(c.unread_mentions ?? 0) > 0 && (
                      <span className="count is-mention" title="You were mentioned">
                        @
                      </span>
                    )}
                    {c.unread > 0 && <span className="count">{c.unread > 99 ? "99+" : c.unread}</span>}
                  </span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {q.length >= 2 && (
        <section className="search-results" aria-live="polite">
          <h3 className="section-title search-title">Messages</h3>
          {searchError ? (
            <p className="list-empty">{searchError}</p>
          ) : hits === null ? (
            <p className="list-empty">Searching</p>
          ) : hits.length === 0 ? (
            <p className="list-empty">
              No messages on this device match. Messages are end-to-end encrypted, so search looks only through the
              chats on this device.
            </p>
          ) : (
            <ul className="list">
              {hits.map((m) => {
                const convo = convos[m.conversation_id];
                const title = convo ? convoTitle(convo, me) : "Chat";
                return (
                  <li key={m.id}>
                    <button className="row hit" onClick={() => openMessage(m.conversation_id, m.id)}>
                      <Avatar name={title} size={32} group={convo?.kind === "group"} convoId={convo?.id} />
                      <span className="row-main">
                        <span className="row-top">
                          <span className="row-name">{title}</span>
                          <span className="row-time">{listTime(m.sent_at)}</span>
                        </span>
                        <span className="hit-text">
                          <span className="hit-from">{m.from === me ? "You" : m.from}: </span>
                          <Highlight text={snippet(m.body, query)} query={query} />
                        </span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      )}
      {creating && <NewGroupDialog onClose={() => setCreating(false)} />}
    </>
  );
}

/** "Good evening, Ana": a warmer top for the list. */
function greeting(): string {
  const hour = new Date().getHours();
  return hour < 5 ? "Up late?" : hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
}

function preview(c: Conversation, me: string | undefined): string {
  const last = c.last_message;
  if (!last) return c.kind === "group" ? `${c.members.length} members` : "No messages yet";
  const who = last.from === me ? "You: " : c.kind === "group" ? `${last.from}: ` : "";
  if (last.deleted) return `${who}Message deleted`;
  if (last.poll) return `${who}${last.poll.kind === "poll" ? "Poll" : "List"}: ${last.body}`;
  if (last.location) return `${who}${last.location.live_until ? "Live location" : "Location"}`;
  if (!last.body && last.attachments.length) return `${who}${describeFiles(last)}`;
  return `${who}${last.body.split("\n")[0]}`;
}

function describeFiles(m: Message): string {
  const voice = m.attachments.length === 1 && m.attachments[0].voice;
  if (voice) return `Voice message ${voiceTime(voice.duration_ms)}`;
  const images = m.attachments.filter((a) => a.has_thumb).length;
  if (images === m.attachments.length) return images === 1 ? "Photo" : `${images} photos`;
  if (m.attachments.length === 1) return `File: ${m.attachments[0].name}`;
  return `${m.attachments.length} files`;
}

const words = (query: string) =>
  query
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

/** The part of a long message around the first match. */
function snippet(body: string, query: string): string {
  const flat = body.replace(/\s+/g, " ");
  const lower = flat.toLowerCase();
  const first = Math.min(
    ...words(query)
      .map((w) => lower.indexOf(w))
      .filter((i) => i >= 0),
    flat.length,
  );
  if (flat.length <= 90 || first === flat.length) return flat.slice(0, 90);
  const start = Math.max(0, first - 30);
  return `${start > 0 ? "..." : ""}${flat.slice(start, start + 90)}${start + 90 < flat.length ? "..." : ""}`;
}

/** Marks the words that start with a searched word, like the server matches. */
function Highlight({ text, query }: { text: string; query: string }) {
  const terms = words(query).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (!terms.length) return <>{text}</>;
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}])(${terms.join("|")})`, "giu");
  const parts = text.split(pattern);
  return <>{parts.map((part, i) => (i % 2 === 1 ? <mark key={i}>{part}</mark> : part))}</>;
}
