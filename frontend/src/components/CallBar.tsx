import { useEffect, useRef, useState } from "react";
import {
  type CallState,
  acceptCall,
  flipCamera,
  hangUp,
  setExpanded,
  toggleCamera,
  toggleMute,
  useCall,
} from "../calls";
import { openChat } from "../actions";
import { voiceTime } from "../voice";
import { Avatar } from "./Avatar";
import {
  ExpandIcon,
  FlipIcon,
  HangUpIcon,
  MicIcon,
  MicOffIcon,
  MinimizeIcon,
  PhoneIcon,
  VideoIcon,
  VideoOffIcon,
} from "./Icons";
import { useBackClose } from "../back";

/**
 * The current call: a full card while it rings for you, the video screen
 * while a camera is on, a small bar otherwise.
 */
export function CallBar() {
  const call = useCall();
  if (!call) return null;
  if (call.phase === "incoming") return <Incoming call={call} />;
  if (call.expanded && (call.camera || call.remoteCamera)) return <Stage call={call} />;
  return <Ongoing call={call} />;
}

function Incoming({ call }: { call: CallState }) {
  return (
    <div className="overlay call-overlay" role="alertdialog" aria-modal="true" aria-label={`Call from ${call.peer}`}>
      <div className="dialog call-card">
        <span className="call-pulse" aria-hidden="true">
          <Avatar name={call.peer} size={64} />
        </span>
        <p className="eyebrow">{call.video ? "Incoming video call" : "Incoming voice call"}</p>
        <h2>{call.peer}</h2>
        <div className="call-choices">
          <button className="btn call-decline" onClick={hangUp}>
            <HangUpIcon /> Decline
          </button>
          <button className="btn btn-primary call-accept" onClick={() => void acceptCall(call.video)} autoFocus>
            {call.video ? <VideoIcon /> : <PhoneIcon />} Accept
          </button>
        </div>
        {call.video && (
          <button className="link call-voice-only" onClick={() => void acceptCall(false)}>
            Answer without my camera
          </button>
        )}
      </div>
    </div>
  );
}

/** "0:42" once connected, otherwise where the call is at. */
function useStatus(call: CallState): string {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!call.startedAt) return;
    const timer = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [call.startedAt]);

  return call.phase === "active" && call.startedAt
    ? voiceTime(Date.now() - call.startedAt)
    : call.phase === "connecting"
      ? "Connecting..."
      : call.ringing
        ? "Ringing..."
        : "Calling...";
}

function MuteButton({ call }: { call: CallState }) {
  return (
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
  );
}

function CameraButton({ call }: { call: CallState }) {
  return (
    <button
      className={`icon-btn call-camera${call.camera ? " is-on" : ""}`}
      onClick={() => void toggleCamera()}
      aria-pressed={call.camera}
      aria-label={call.camera ? "Turn camera off" : "Turn camera on"}
      title={call.camera ? "Turn camera off" : "Turn camera on"}
    >
      {call.camera ? <VideoIcon /> : <VideoOffIcon />}
    </button>
  );
}

function Ongoing({ call }: { call: CallState }) {
  const status = useStatus(call);
  const video = call.camera || call.remoteCamera;
  return (
    <div className={`call-bar${call.phase === "active" ? " is-active" : ""}`} role="status">
      <button className="call-who" onClick={() => void openChat(call.conversationId)} title="Open the chat">
        <Avatar name={call.peer} size={32} />
        <span className="call-text">
          <span className="call-peer">{call.peer}</span>
          <span className="call-status">{status}</span>
        </span>
      </button>
      {video && (
        <button className="icon-btn" onClick={() => setExpanded(true)} aria-label="Show video" title="Show video">
          <ExpandIcon />
        </button>
      )}
      <CameraButton call={call} />
      <MuteButton call={call} />
      <button className="call-hangup" onClick={hangUp} aria-label="Hang up" title="Hang up">
        <HangUpIcon />
      </button>
    </div>
  );
}

/** A video element showing a live stream. */
function Live({ stream, className, muted }: { stream: MediaStream | null; className: string; muted?: boolean }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.srcObject = stream;
  }, [stream]);
  // Sound always plays through the call's own audio element, so video stays muted.
  return <video ref={ref} className={className} autoPlay playsInline muted={muted ?? true} />;
}

/** Video fills the screen; my camera sits small in a corner. */
function Stage({ call }: { call: CallState }) {
  useBackClose(() => setExpanded(false));
  const status = useStatus(call);

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") setExpanded(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <div className="call-stage" role="dialog" aria-modal="true" aria-label={`Video call with ${call.peer}`}>
      {call.remoteCamera && call.remoteVideo ? (
        <Live stream={call.remoteVideo} className="stage-remote" />
      ) : (
        <div className="stage-waiting">
          <Avatar name={call.peer} size={88} />
          <p>{call.phase === "active" ? `${call.peer}'s camera is off` : status}</p>
        </div>
      )}

      <header className="stage-top">
        <span className="stage-who">
          <span className="call-peer">{call.peer}</span>
          <span className="call-status">{status}</span>
        </span>
        <button
          className="icon-btn stage-btn"
          onClick={() => setExpanded(false)}
          aria-label="Make small"
          title="Make small"
        >
          <MinimizeIcon />
        </button>
      </header>

      {call.camera && (
        <Live stream={call.preview} className={`stage-self${call.facing === "user" ? " is-mirrored" : ""}`} />
      )}

      <div className="stage-controls">
        <MuteButton call={call} />
        <CameraButton call={call} />
        {call.camera && call.canFlip && (
          <button
            className="icon-btn"
            onClick={() => void flipCamera()}
            aria-label="Switch camera"
            title="Switch camera"
          >
            <FlipIcon />
          </button>
        )}
        <button className="call-hangup" onClick={hangUp} aria-label="Hang up" title="Hang up">
          <HangUpIcon />
        </button>
      </div>
    </div>
  );
}
