import { type FormEvent, useState } from "react";
import { addListItem, createPoll, errorText, pollAction } from "../actions";
import { api } from "../api";
import { MAX_ITEM_CHARS, MAX_POLL_OPTIONS, MAX_QUESTION_CHARS, type Message, type Poll } from "../types";
import { CloseIcon } from "./Icons";
import { useBackClose } from "../back";

/** A poll (vote) or shared list (add and tick off), drawn inside its message. */
export function PollCard({ message, me, canWrite }: { message: Message; me: string | undefined; canWrite: boolean }) {
  const poll = message.poll!;
  return poll.kind === "poll" ? (
    <PollVotes message={message} poll={poll} me={me} canWrite={canWrite} />
  ) : (
    <SharedList message={message} poll={poll} me={me} canWrite={canWrite} />
  );
}

function PollVotes({
  message,
  poll,
  me,
  canWrite,
}: {
  message: Message;
  poll: Poll;
  me: string | undefined;
  canWrite: boolean;
}) {
  const voters = new Set(poll.items.flatMap((i) => i.votes));
  const top = Math.max(1, ...poll.items.map((i) => i.votes.length));
  const mine = poll.items.filter((i) => me && i.votes.includes(me)).map((i) => i.id);
  const open = canWrite && !poll.closed;

  function pick(id: number) {
    const next = poll.multiple
      ? mine.includes(id)
        ? mine.filter((x) => x !== id)
        : [...mine, id]
      : mine.includes(id)
        ? []
        : [id];
    void pollAction(() => api.vote(poll.id, next));
  }

  return (
    <div className="poll" onClick={(e) => e.stopPropagation()}>
      <p className="poll-kind">{poll.closed ? "Poll, closed" : poll.multiple ? "Poll, pick any" : "Poll, pick one"}</p>
      <p className="poll-question">{message.body}</p>
      <ul className="poll-options">
        {poll.items.map((item) => {
          const picked = mine.includes(item.id);
          const share = item.votes.length / top;
          return (
            <li key={item.id}>
              <button
                className={`poll-option${picked ? " is-picked" : ""}`}
                onClick={() => pick(item.id)}
                disabled={!open}
                aria-pressed={picked}
                title={item.votes.length ? item.votes.join(", ") : "No votes yet"}
              >
                <span className="poll-bar" style={{ transform: `scaleX(${share})` }} aria-hidden="true" />
                <span className={`poll-box${poll.multiple ? "" : " is-round"}`} aria-hidden="true" />
                <span className="poll-text">{item.text}</span>
                <span className="poll-count">{item.votes.length}</span>
              </button>
            </li>
          );
        })}
      </ul>
      <p className="poll-foot">
        {voters.size === 0 ? "No votes yet" : `${voters.size} ${voters.size === 1 ? "person" : "people"} voted`}
        {message.from === me && !poll.closed && canWrite && (
          <button className="poll-link" onClick={() => void pollAction(() => api.closePoll(poll.id))}>
            Close poll
          </button>
        )}
      </p>
    </div>
  );
}

function SharedList({
  message,
  poll,
  me,
  canWrite,
}: {
  message: Message;
  poll: Poll;
  me: string | undefined;
  canWrite: boolean;
}) {
  const [text, setText] = useState("");
  const done = poll.items.filter((i) => i.done_by).length;
  // Open items first, ticked ones below, each in the order added.
  const items = [...poll.items.filter((i) => !i.done_by), ...poll.items.filter((i) => i.done_by)];

  function add(e: FormEvent) {
    e.preventDefault();
    const value = text.trim();
    if (!value) return;
    setText("");
    void addListItem(message.conversation_id, poll.id, value);
  }

  return (
    <div className="poll" onClick={(e) => e.stopPropagation()}>
      <p className="poll-kind">
        List, {done} of {poll.items.length} done
      </p>
      <p className="poll-question">{message.body}</p>
      {items.length > 0 && (
        <ul className="list-items">
          {items.map((item) => {
            const removable = canWrite && (item.added_by === me || message.from === me);
            return (
              <li key={item.id} className={`list-item${item.done_by ? " is-done" : ""}`}>
                <label className="list-check">
                  <input
                    type="checkbox"
                    checked={!!item.done_by}
                    disabled={!canWrite}
                    onChange={(e) => void pollAction(() => api.setDone(item.id, e.target.checked))}
                  />
                  <span className="list-text">{item.text}</span>
                </label>
                {item.done_by && (
                  <span className="list-by" title={`Ticked off by ${item.done_by}`}>
                    {item.done_by === me ? "you" : item.done_by}
                  </span>
                )}
                {removable && (
                  <button
                    className="icon-btn list-remove"
                    onClick={() => void pollAction(() => api.removeItem(item.id))}
                    aria-label={`Remove ${item.text}`}
                    title="Remove"
                  >
                    <CloseIcon />
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {canWrite && (
        <form className="list-add" onSubmit={add}>
          <input
            className="input"
            value={text}
            maxLength={MAX_ITEM_CHARS}
            placeholder="Add an item"
            onChange={(e) => setText(e.target.value)}
          />
          <button className="btn btn-small" disabled={!text.trim()}>
            Add
          </button>
        </form>
      )}
    </div>
  );
}

/** Ask a question with options, or start a list everyone can add to. */
export function NewPollDialog({
  conversationId,
  kind,
  onClose,
}: {
  conversationId: number;
  kind: Poll["kind"];
  onClose: () => void;
}) {
  useBackClose(onClose);
  const isPoll = kind === "poll";
  const [question, setQuestion] = useState("");
  const [items, setItems] = useState<string[]>(isPoll ? ["", ""] : [""]);
  const [multiple, setMultiple] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const filled = items.filter((i) => i.trim());
  const ready = question.trim() && (!isPoll || filled.length >= 2);

  function setItem(index: number, value: string) {
    setItems((list) => {
      const next = list.map((v, i) => (i === index ? value : v));
      // A new empty row appears as soon as the last one is used.
      const max = isPoll ? MAX_POLL_OPTIONS : 30;
      if (next[next.length - 1].trim() && next.length < max) next.push("");
      return next;
    });
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      await createPoll(conversationId, { kind, question, items: filled, multiple: isPoll && multiple });
      onClose();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  }

  return (
    <div
      className="overlay"
      role="dialog"
      aria-modal="true"
      aria-label={isPoll ? "New poll" : "New list"}
      onClick={(e) => e.target === e.currentTarget && onClose()}
      onKeyDown={(e) => e.key === "Escape" && onClose()}
    >
      <div className="dialog dialog-wide">
        <button className="icon-btn dialog-close" onClick={onClose} aria-label="Close">
          <CloseIcon />
        </button>
        <form onSubmit={submit} className="dialog-form">
          <p className="eyebrow">{isPoll ? "New poll" : "New shared list"}</p>
          <label className="field">
            <span className="field-label">{isPoll ? "Question" : "Name"}</span>
            <input
              className="input"
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              maxLength={MAX_QUESTION_CHARS}
              placeholder={isPoll ? "Which day works for dinner?" : "Groceries for Saturday"}
              autoFocus
            />
          </label>
          <p className="field-label">{isPoll ? "Options" : "First items (anyone can add more later)"}</p>
          <div className="poll-inputs">
            {items.map((value, i) => (
              <input
                key={i}
                className="input"
                value={value}
                maxLength={MAX_ITEM_CHARS}
                placeholder={isPoll ? `Option ${i + 1}` : "An item"}
                onChange={(e) => setItem(i, e.target.value)}
              />
            ))}
          </div>
          {isPoll && (
            <label className="check">
              <input type="checkbox" checked={multiple} onChange={(e) => setMultiple(e.target.checked)} />
              <span>People can pick more than one</span>
            </label>
          )}
          <p className="error">{error}</p>
          <div className="card-actions">
            <button className="btn btn-primary" disabled={busy || !ready}>
              {isPoll ? "Send poll" : "Send list"}
            </button>
            <button type="button" className="btn" onClick={onClose}>
              Cancel
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
