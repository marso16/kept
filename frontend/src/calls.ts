// Voice calls with WebRTC. The server passes the setup messages (offer,
// answer, network candidates) over the live connection; the audio itself
// goes straight between the two browsers. One call at a time.

import { useSyncExternalStore } from "react";
import { api } from "./api";
import type { CallEndReason, IceServer, ServerEvent } from "./types";
import { micError } from "./voice";

export type CallPhase = "outgoing" | "incoming" | "connecting" | "active";

export interface CallState {
  id: string;
  conversationId: number;
  peer: string;
  direction: "out" | "in";
  phase: CallPhase;
  /** The other side's phone is ringing (outgoing calls). */
  ringing: boolean;
  muted: boolean;
  /** When audio started flowing, for the timer. */
  startedAt: number | null;
}

let call: CallState | null = null;
const listeners = new Set<() => void>();

/** Read through a function so TypeScript does not assume it is unchanged after an await. */
const current = (): CallState | null => call;

function setCall(next: CallState | null) {
  call = next;
  listeners.forEach((l) => l());
}

function patch(change: Partial<CallState>) {
  if (call) setCall({ ...call, ...change });
}

export function useCall(): CallState | null {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => call,
  );
}

// ---------- wiring to the rest of the app ----------

let send: (event: object) => boolean = () => false;
let notify: (text: string) => void = () => {};

/** Called once at start-up with the live connection and the toast function. */
export function connectCalls(sender: (event: object) => boolean, toast: (text: string) => void) {
  send = sender;
  notify = toast;
}

// ---------- media ----------

let pc: RTCPeerConnection | null = null;
let local: MediaStream | null = null;
/** The offer of a ringing incoming call. */
let offer: string | null = null;
/** Candidates that arrive before the other side's description is set. */
let queued: RTCIceCandidateInit[] = [];
const remote = typeof Audio !== "undefined" ? new Audio() : null;
if (remote) remote.autoplay = true;

let iceCache: { servers: IceServer[]; until: number } | null = null;

async function iceServers(): Promise<IceServer[]> {
  if (iceCache && iceCache.until > Date.now()) return iceCache.servers;
  const { ice_servers } = await api.iceServers();
  iceCache = { servers: ice_servers, until: Date.now() + 10 * 60 * 1000 };
  return ice_servers;
}

async function microphone(): Promise<MediaStream> {
  if (!navigator.mediaDevices?.getUserMedia || typeof RTCPeerConnection === "undefined") {
    throw new Error("This browser cannot make calls here. Calls need HTTPS.");
  }
  return navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
}

async function makePeer(id: string): Promise<RTCPeerConnection> {
  const peer = new RTCPeerConnection({ iceServers: await iceServers() });
  peer.onicecandidate = (e) => {
    if (e.candidate) send({ type: "call_ice", call_id: id, candidate: JSON.stringify(e.candidate.toJSON()) });
  };
  peer.ontrack = (e) => {
    if (remote) {
      remote.srcObject = e.streams[0] ?? new MediaStream([e.track]);
      void remote.play().catch(() => {});
    }
  };
  peer.onconnectionstatechange = () => {
    if (call?.id !== id) return;
    if (peer.connectionState === "connected" && call.phase !== "active") {
      stopTone();
      patch({ phase: "active", startedAt: Date.now() });
    } else if (peer.connectionState === "failed") {
      notify(
        call.phase === "active"
          ? "The call lost its connection."
          : "The call could not connect. One of your networks may be blocking it.",
      );
      hangUp();
    }
  };
  local?.getTracks().forEach((track) => peer.addTrack(track, local!));
  return peer;
}

async function flushQueued() {
  const candidates = queued;
  queued = [];
  for (const c of candidates) await pc?.addIceCandidate(c).catch(() => {});
}

/** Stops everything for the current call, without telling the server. */
function cleanup() {
  stopTone();
  pc?.close();
  pc = null;
  local?.getTracks().forEach((t) => t.stop());
  local = null;
  offer = null;
  queued = [];
  if (remote) remote.srcObject = null;
  setCall(null);
}

// ---------- actions ----------

export async function startCall(conversationId: number, peer: string) {
  if (call) {
    notify("You are already in a call.");
    return;
  }
  const id = crypto.randomUUID();
  setCall({
    id,
    conversationId,
    peer,
    direction: "out",
    phase: "outgoing",
    ringing: false,
    muted: false,
    startedAt: null,
  });
  try {
    local = await microphone();
    if (current()?.id !== id) return cleanup(); // cancelled while asking for the mic
    pc = await makePeer(id);
    const description = await pc.createOffer();
    await pc.setLocalDescription(description);
    if (!send({ type: "call_start", call_id: id, conversation_id: conversationId, sdp: description.sdp })) {
      throw new Error("You are offline. Try again once Kept reconnects.");
    }
    startTone("ringback");
  } catch (e) {
    cleanup();
    notify(micError(e));
  }
}

export async function acceptCall() {
  if (!call || call.phase !== "incoming" || !offer) return;
  const id = call.id;
  stopTone();
  patch({ phase: "connecting" });
  try {
    local = await microphone();
    if (current()?.id !== id || !offer) return cleanup(); // they hung up while we asked for the mic
    pc = await makePeer(id);
    await pc.setRemoteDescription({ type: "offer", sdp: offer });
    await flushQueued();
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    if (!send({ type: "call_answer", call_id: id, sdp: answer.sdp })) throw new Error("You are offline.");
  } catch (e) {
    send({ type: "call_end", call_id: id });
    cleanup();
    notify(micError(e));
  }
}

/** Hang up, cancel, or decline: whatever ends the current call. */
export function hangUp() {
  if (!call) return;
  send({ type: "call_end", call_id: call.id });
  cleanup();
}

export function toggleMute() {
  if (!call) return;
  const muted = !call.muted;
  local?.getAudioTracks().forEach((t) => (t.enabled = !muted));
  patch({ muted });
}

// ---------- events from the server ----------

const ENDED_TEXT: Record<CallEndReason, (peer: string, out: boolean) => string | null> = {
  hung_up: () => "Call ended.",
  declined: (peer, out) => (out ? `${peer} declined the call.` : null),
  missed: (peer, out) => (out ? `${peer} did not answer.` : `Missed call from ${peer}.`),
  busy: (peer) => `${peer} is in another call.`,
  answered_elsewhere: () => "Answered on another device.",
  connection_lost: () => "The call lost its connection.",
};

export function onCallEvent(event: ServerEvent) {
  switch (event.type) {
    case "call_incoming":
      if (call?.id === event.call_id) return; // sent again after a reconnect
      if (call) return; // the server marks us busy for anyone else
      offer = event.sdp;
      setCall({
        id: event.call_id,
        conversationId: event.conversation_id,
        peer: event.from,
        direction: "in",
        phase: "incoming",
        ringing: false,
        muted: false,
        startedAt: null,
      });
      startTone("ring");
      return;
    case "call_ringing":
      if (call?.id === event.call_id) patch({ ringing: true });
      return;
    case "call_accepted":
      if (call?.id !== event.call_id || call.direction !== "out" || !pc) return;
      stopTone();
      patch({ phase: "connecting" });
      void pc
        .setRemoteDescription({ type: "answer", sdp: event.sdp })
        .then(flushQueued)
        .catch(() => hangUp());
      return;
    case "call_ice": {
      if (call?.id !== event.call_id) return;
      let candidate: RTCIceCandidateInit;
      try {
        candidate = JSON.parse(event.candidate);
      } catch {
        return;
      }
      if (pc?.remoteDescription) void pc.addIceCandidate(candidate).catch(() => {});
      else queued.push(candidate);
      return;
    }
    case "call_ended": {
      if (call?.id !== event.call_id) return;
      // The device that picked up hears "answered elsewhere" too; it is the elsewhere.
      if (event.reason === "answered_elsewhere" && call.phase !== "incoming") return;
      const text = ENDED_TEXT[event.reason](call.peer, call.direction === "out");
      cleanup();
      if (text) notify(text);
      return;
    }
  }
}

/** On sign-out. */
export function endCalls() {
  hangUp();
  iceCache = null;
}

// ---------- tones ----------

let tones: { ctx: AudioContext; timer: ReturnType<typeof setInterval> } | null = null;

/** A ring for incoming calls, a slower ringback while calling out. Made in the browser, no files. */
function startTone(kind: "ring" | "ringback") {
  stopTone();
  let ctx: AudioContext;
  try {
    ctx = new AudioContext();
  } catch {
    return;
  }
  const beep = (freq: number, start: number, length: number) => {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0, ctx.currentTime + start);
    gain.gain.linearRampToValueAtTime(0.12, ctx.currentTime + start + 0.02);
    gain.gain.setValueAtTime(0.12, ctx.currentTime + start + length - 0.05);
    gain.gain.linearRampToValueAtTime(0, ctx.currentTime + start + length);
    osc.connect(gain).connect(ctx.destination);
    osc.start(ctx.currentTime + start);
    osc.stop(ctx.currentTime + start + length);
  };
  const play =
    kind === "ring"
      ? () => {
          beep(880, 0, 0.35);
          beep(660, 0.45, 0.35);
          navigator.vibrate?.([300, 150, 300]);
        }
      : () => beep(440, 0, 1.2);
  play();
  tones = { ctx, timer: setInterval(play, kind === "ring" ? 2000 : 3500) };
}

function stopTone() {
  if (!tones) return;
  clearInterval(tones.timer);
  void tones.ctx.close();
  tones = null;
  navigator.vibrate?.(0);
}
