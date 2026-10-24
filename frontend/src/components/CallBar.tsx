import { useEffect, useState } from "react";
import { type CallState, acceptCall, hangUp, toggleMute, useCall } from "../calls";
import { openChat } from "../actions";
import { voiceTime } from "../voice";
import { Avatar } from "./Avatar";
import { HangUpIcon, MicIcon, MicOffIcon, PhoneIcon } from "./Icons";

/** The current call: a full card while it rings for you, a small bar otherwise. */
export function CallBar() {
  const call = useCall();
  if (!call) return null;
  return call.phase === "incoming" ? <Incoming call={call} /> : <Ongoing call={call} />;
}

function Incoming({ call }: { call: CallState }) {
  return (
    <div className="overlay call-overlay" role="alertdialog" aria-modal="true" aria-label={`Call from ${call.peer}`}>
      <div className="dialog call-card">
        <span className="call-pulse" aria-hidden="true">
          <Avatar name={call.peer} size={64} />
        </span>
        <p className="eyebrow">Incoming voice call</p>
        <h2>{call.peer}</h2>
        <div className="call-choices">
          <button className="btn call-decline" onClick={hangUp}>
            <HangUpIcon /> Decline
          </button>
          <button className="btn btn-primary call-accept" onClick={() => void acceptCall()} autoFocus>
            <PhoneIcon /> Accept
          </button>
        </div>
      </div>
    </div>
  );
}

function Ongoing({ call }: { call: CallState }) {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!call.startedAt) return;
    const timer = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [call.startedAt]);

  const status =
    call.phase === "active" && call.startedAt
      ? voiceTime(Date.now() - call.startedAt)
      : call.phase === "connecting"
        ? "Connecting..."
        : call.ringing
          ? "Ringing..."
          : "Calling...";

  return (
    <div className={`call-bar${call.phase === "active" ? " is-active" : ""}`} role="status">
      <button className="call-who" onClick={() => void openChat(call.conversationId)} title="Open the chat">
        <Avatar name={call.peer} size={32} />
        <span className="call-text">
          <span className="call-peer">{call.peer}</span>
          <span className="call-status">{status}</span>
        </span>
      </button>
      <button
        className={`icon-btn call-mute${call.muted ? " is-on" : ""}`}
        onClick={toggleMute}
        aria-pressed={call.muted}
        aria-label={call.muted ? "Unmute" : "Mute"}
        title={call.muted ? "Unmute" : "Mute"}
        disabled={call.phase === "outgoing"}
      >
        {call.muted ? <MicOffIcon /> : <MicIcon />}
      </button>
      <button className="call-hangup" onClick={hangUp} aria-label="Hang up" title="Hang up">
        <HangUpIcon />
      </button>
    </div>
  );
}
