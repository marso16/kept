import { useEffect, useRef, useState } from "react";
import {
  type GroupCallState,
  type GroupTile,
  flipGroupCamera,
  joinGroupCall,
  leaveGroupCall,
  setGroupExpanded,
  toggleGroupCamera,
  toggleGroupMute,
  useGroupCall,
} from "../groupcall";
import { useCall } from "../calls";
import { openChat } from "../actions";
import { convoTitle, useStore } from "../store";
import { voiceTime } from "../voice";
import { MAX_GROUP_CALL } from "../types";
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

/** The group call this tab is in: full screen, or a small bar. */
export function GroupCallView() {
  const gc = useGroupCall();
  if (!gc) return null;
  return gc.expanded ? <Stage gc={gc} /> : <Bar gc={gc} />;
}

function useTimer(gc: GroupCallState): string {
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, []);
  if (!gc.joined) return "Joining...";
  if (gc.tiles.length === 0) return "Waiting for others";
  return voiceTime(Date.now() - gc.startedAt);
}

function useTitle(gc: GroupCallState): string {
  const me = useStore((s) => s.session?.username);
  const convo = useStore((s) => s.convos[gc.conversationId]);
  return convo ? convoTitle(convo, me) : "Group call";
}

function Controls({ gc }: { gc: GroupCallState }) {
  return (
    <>
      <button
        className={`icon-btn call-mute${gc.muted ? " is-on" : ""}`}
        onClick={toggleGroupMute}
        aria-pressed={gc.muted}
        aria-label={gc.muted ? "Unmute" : "Mute"}
        title={gc.muted ? "Unmute" : "Mute"}
      >
        {gc.muted ? <MicOffIcon /> : <MicIcon />}
      </button>
      <button
        className="icon-btn"
        onClick={() => void toggleGroupCamera()}
        aria-pressed={gc.camera}
        aria-label={gc.camera ? "Turn camera off" : "Turn camera on"}
        title={gc.camera ? "Turn camera off" : "Turn camera on"}
      >
        {gc.camera ? <VideoIcon /> : <VideoOffIcon />}
      </button>
    </>
  );
}

function Bar({ gc }: { gc: GroupCallState }) {
  const status = useTimer(gc);
  const title = useTitle(gc);
  return (
    <div className={`call-bar${gc.tiles.some((t) => t.connected) ? " is-active" : ""}`} role="status">
      <button className="call-who" onClick={() => void openChat(gc.conversationId)} title="Open the chat">
        <Avatar name={title} size={32} group convoId={gc.conversationId} />
        <span className="call-text">
          <span className="call-peer">{title}</span>
          <span className="call-status">
            {status}
            {gc.tiles.length > 0 && `, ${gc.tiles.length + 1} people`}
          </span>
        </span>
      </button>
      <button
        className="icon-btn"
        onClick={() => setGroupExpanded(true)}
        aria-label="Show the call"
        title="Show the call"
      >
        <ExpandIcon />
      </button>
      <Controls gc={gc} />
      <button className="call-hangup" onClick={leaveGroupCall} aria-label="Leave the call" title="Leave the call">
        <HangUpIcon />
      </button>
    </div>
  );
}

/** A video element showing a live stream; sound plays elsewhere. */
function Live({ stream, className }: { stream: MediaStream | null; className: string }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.srcObject = stream;
  }, [stream]);
  return <video ref={ref} className={className} autoPlay playsInline muted />;
}

function Tile({ tile }: { tile: GroupTile }) {
  return (
    <div className={`gc-tile${tile.connected ? "" : " is-connecting"}`}>
      {tile.camera && tile.video ? (
        <Live stream={tile.video} className="gc-video" />
      ) : (
        <div className="gc-avatar">
          <Avatar name={tile.username} size={72} />
        </div>
      )}
      <span className="gc-name">
        {tile.username}
        {tile.muted && <MicOffIcon />}
        {!tile.connected && <span className="gc-state">connecting</span>}
      </span>
    </div>
  );
}

function Stage({ gc }: { gc: GroupCallState }) {
  useBackClose(() => setGroupExpanded(false));
  const status = useTimer(gc);
  const title = useTitle(gc);
  const me = useStore((s) => s.session?.username ?? "");

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") setGroupExpanded(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Me plus up to three others: one, two or four squares.
  const count = gc.tiles.length + 1;
  return (
    <div className="call-stage" role="dialog" aria-modal="true" aria-label={`Call in ${title}`}>
      <div className={`gc-grid gc-${count}`}>
        {gc.tiles.map((t) => (
          <Tile key={t.key} tile={t} />
        ))}
        <div className="gc-tile is-self">
          {gc.camera && gc.preview ? (
            <Live stream={gc.preview} className={`gc-video${gc.facing === "user" ? " is-mirrored" : ""}`} />
          ) : (
            <div className="gc-avatar">
              <Avatar name={me} size={72} />
            </div>
          )}
          <span className="gc-name">
            You
            {gc.muted && <MicOffIcon />}
          </span>
        </div>
      </div>

      <header className="stage-top">
        <span className="stage-who">
          <span className="call-peer">{title}</span>
          <span className="call-status">{status}</span>
        </span>
        <button
          className="icon-btn stage-btn"
          onClick={() => setGroupExpanded(false)}
          aria-label="Make small"
          title="Make small"
        >
          <MinimizeIcon />
        </button>
      </header>

      <div className="stage-controls">
        <Controls gc={gc} />
        {gc.camera && gc.canFlip && (
          <button
            className="icon-btn"
            onClick={() => void flipGroupCamera()}
            aria-label="Switch camera"
            title="Switch camera"
          >
            <FlipIcon />
          </button>
        )}
        <button className="call-hangup" onClick={leaveGroupCall} aria-label="Leave the call" title="Leave the call">
          <HangUpIcon />
        </button>
      </div>
    </div>
  );
}

/** In a group chat: a call is going on, with who is in it and a way to join. */
export function GroupCallBanner({ conversationId }: { conversationId: number }) {
  const info = useStore((s) => s.groupCalls[conversationId]);
  const gc = useGroupCall();
  const call = useCall();
  const online = useStore((s) => s.online);
  const me = useStore((s) => s.session?.username);
  if (!info) return null;
  const here = gc?.conversationId === conversationId;
  const names = [...new Set(info.participants.map((p) => (p.username === me ? "you" : p.username)))];
  const full = info.participants.length >= MAX_GROUP_CALL;
  const elsewhere = !here && info.participants.some((p) => p.username === me);
  return (
    <p className="call-banner">
      <span className="call-banner-dot" aria-hidden="true" />
      <span className="call-banner-text">Call going on with {names.join(", ")}</span>
      {here ? (
        <button className="fade-banner-link" onClick={() => setGroupExpanded(true)}>
          Show
        </button>
      ) : elsewhere ? (
        <span className="call-banner-note">on another device</span>
      ) : full ? (
        <span className="call-banner-note">full</span>
      ) : (
        <button
          className="btn btn-small btn-primary"
          disabled={!!gc || !!call || !online}
          onClick={() => void joinGroupCall(conversationId)}
        >
          <PhoneIcon /> Join
        </button>
      )}
    </p>
  );
}
