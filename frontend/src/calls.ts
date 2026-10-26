// Voice and video calls with WebRTC. The server passes the setup messages
// (offer, answer, network candidates) over the live connection; audio and
// video go straight between the two browsers. One call at a time.
//
// Every call carries a video slot from the start, so either side can turn
// the camera on or off at any moment by swapping the track in that slot,
// without setting the call up again. A small data channel tells the other
// side whether the camera is on.

import { useSyncExternalStore } from "react";
import { api } from "./api";
import type { CallEndReason, IceServer, ServerEvent } from "./types";
import { micError } from "./voice";
import { inGroupCall } from "./groupcall";
import { isNative } from "./platform";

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
  /** The caller started with the camera on (for the incoming card). */
  video: boolean;
  /** My camera is on; `preview` shows it. */
  camera: boolean;
  preview: MediaStream | null;
  /** Which camera, on phones. */
  facing: "user" | "environment";
  /** More than one camera, so flipping makes sense. */
  canFlip: boolean;
  /** Their camera is on; `remoteVideo` shows it. */
  remoteCamera: boolean;
  remoteVideo: MediaStream | null;
  /** Video fills the screen (otherwise the small call bar shows). */
  expanded: boolean;
}

const FRESH = {
  ringing: false,
  muted: false,
  startedAt: null,
  camera: false,
  preview: null,
  facing: "user",
  canFlip: false,
  remoteCamera: false,
  remoteVideo: null,
  expanded: false,
} as const;

let call: CallState | null = null;
const listeners = new Set<() => void>();

/** Read through a function so TypeScript does not assume it is unchanged after an await. */
const current = (): CallState | null => call;

/** In a one-to-one call (ringing included). */
export const inCall = () => call !== null;

function setCall(next: CallState | null) {
  call = next;
  listeners.forEach((l) => l());
}

function patch(change: Partial<CallState>) {
  if (!call) return;
  const next = { ...call, ...change };
  // A camera coming on brings the video to the front.
  if ((next.camera && !call.camera) || (next.remoteCamera && !call.remoteCamera)) next.expanded = true;
  setCall(next);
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
let cameraTrack: MediaStreamTrack | null = null;
/** Where the camera goes; null when the other side cannot receive video. */
let videoSender: RTCRtpSender | null = null;
let channel: RTCDataChannel | null = null;
/** The offer of a ringing incoming call. */
let offer: string | null = null;
/** Candidates that arrive before the other side's description is set. */
let queued: RTCIceCandidateInit[] = [];
const remote = typeof Audio !== "undefined" ? new Audio() : null;
if (remote) remote.autoplay = true;

let iceCache: { servers: IceServer[]; until: number } | null = null;

export async function iceServers(): Promise<IceServer[]> {
  if (iceCache && iceCache.until > Date.now()) return iceCache.servers;
  const { ice_servers } = await api.iceServers();
  iceCache = { servers: ice_servers, until: Date.now() + 10 * 60 * 1000 };
  return ice_servers;
}

export async function microphone(): Promise<MediaStream> {
  if (!navigator.mediaDevices?.getUserMedia || typeof RTCPeerConnection === "undefined") {
    throw new Error("This browser cannot make calls here. Calls need HTTPS.");
  }
  return navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
}

export function cameraError(e: unknown): string {
  const name = e instanceof DOMException ? e.name : "";
  if (name === "NotAllowedError") {
    return e instanceof DOMException && /system/i.test(e.message)
      ? "Your device is blocking the camera for this browser. Allow it in the system's privacy settings, then restart the browser."
      : "Camera access is blocked for this site. Click the icon left of the address, set Camera to Allow, then try again.";
  }
  if (name === "NotFoundError") return "No camera was found.";
  if (name === "NotReadableError") return "The camera is in use by another app.";
  return e instanceof Error ? e.message : "Could not start the camera.";
}

/** Tells the other side whether my camera is on. */
function sendState() {
  if (channel?.readyState === "open") channel.send(JSON.stringify({ camera: !!call?.camera }));
}

/**
 * `caller`: the caller opens the video slot in its offer; the answerer
 * claims the offered one after reading the offer (see claimVideo).
 */
async function makePeer(id: string, caller: boolean): Promise<RTCPeerConnection> {
  const peer = new RTCPeerConnection({ iceServers: await iceServers() });
  // Same id on both sides, so neither has to announce it.
  channel = peer.createDataChannel("state", { negotiated: true, id: 0 });
  channel.onopen = sendState;
  channel.onmessage = (e) => {
    if (call?.id !== id) return;
    try {
      const state = JSON.parse(String(e.data)) as { camera?: unknown };
      patch({ remoteCamera: state.camera === true });
    } catch {
      // Not ours; ignore.
    }
  };
  peer.onicecandidate = (e) => {
    if (e.candidate) send({ type: "call_ice", call_id: id, candidate: JSON.stringify(e.candidate.toJSON()) });
  };
  peer.ontrack = (e) => {
    if (e.track.kind === "video") {
      if (call?.id === id) patch({ remoteVideo: new MediaStream([e.track]) });
      return;
    }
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
  if (caller) videoSender = peer.addTransceiver("video", { direction: "sendrecv" }).sender;
  return peer;
}

/** After reading the offer: send video back in the slot the caller opened. */
function claimVideo() {
  const slot = pc?.getTransceivers().find((t) => t.receiver.track.kind === "video");
  if (!slot) return;
  slot.direction = "sendrecv";
  videoSender = slot.sender;
}

/** A camera track, front ("user") or back ("environment"). */
export async function getCamera(facing: CallState["facing"], width = 1280): Promise<MediaStreamTrack> {
  const stream = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: facing, width: { ideal: width }, height: { ideal: Math.round((width * 9) / 16) } },
  });
  return stream.getVideoTracks()[0];
}

/** How many cameras this device has, to decide whether flipping makes sense. */
export async function cameraCount(): Promise<number> {
  return (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "videoinput").length;
}

async function openCamera(facing: CallState["facing"]): Promise<MediaStreamTrack> {
  const track = await getCamera(facing);
  // Unplugged, or permission taken back.
  track.onended = () => {
    if (cameraTrack === track) void cameraOff();
  };
  return track;
}

async function cameraOn(): Promise<void> {
  if (!call || !videoSender || cameraTrack) return;
  const id = call.id;
  const track = await openCamera(call.facing);
  if (current()?.id !== id || !videoSender) {
    track.stop(); // the call ended meanwhile
    return;
  }
  cameraTrack = track;
  await videoSender.replaceTrack(track);
  patch({ camera: true, preview: new MediaStream([track]), canFlip: (await cameraCount()) > 1 });
  sendState();
}

async function cameraOff() {
  cameraTrack?.stop();
  cameraTrack = null;
  await videoSender?.replaceTrack(null).catch(() => {});
  patch({ camera: false, preview: null });
  sendState();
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
  cameraTrack?.stop();
  cameraTrack = null;
  videoSender = null;
  channel = null;
  offer = null;
  queued = [];
  if (remote) remote.srcObject = null;
  setCall(null);
}

// ---------- actions ----------

export async function startCall(conversationId: number, peer: string, video = false) {
  if (call || inGroupCall()) {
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
    ...FRESH,
    video,
  });
  try {
    local = await microphone();
    if (current()?.id !== id) return cleanup(); // cancelled while asking for the mic
    pc = await makePeer(id, true);
    if (video) {
      // Without a camera it is still a call; it just starts as voice.
      await cameraOn().catch((e) => notify(cameraError(e)));
    }
    const description = await pc.createOffer();
    await pc.setLocalDescription(description);
    const start = {
      type: "call_start",
      call_id: id,
      conversation_id: conversationId,
      sdp: description.sdp,
      video: !!current()?.camera,
    };
    if (!send(start)) {
      throw new Error("You are offline. Try again once Kept reconnects.");
    }
    startTone("ringback");
  } catch (e) {
    cleanup();
    notify(micError(e));
  }
}

/** `video`: answer with the camera on. */
/** Accepted on the phone's ringing screen: answer as soon as the call reaches the app. */
let answerOnArrival: { id: string; video: boolean; until: number } | null = null;

export function answerFromPhone(callId: string, video: boolean) {
  if (call?.id === callId && call.phase === "incoming") {
    void acceptCall(video);
    return;
  }
  // The app may still be connecting; the server repeats the ringing call then.
  answerOnArrival = { id: callId, video, until: Date.now() + 60_000 };
}

export async function acceptCall(video = false) {
  if (!call || call.phase !== "incoming" || !offer) return;
  const id = call.id;
  stopTone();
  patch({ phase: "connecting" });
  try {
    local = await microphone();
    if (current()?.id !== id || !offer) return cleanup(); // they hung up while we asked for the mic
    pc = await makePeer(id, false);
    await pc.setRemoteDescription({ type: "offer", sdp: offer });
    claimVideo();
    if (video) await cameraOn().catch((e) => notify(cameraError(e)));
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

export async function toggleCamera() {
  if (!call) return;
  try {
    if (call.camera) await cameraOff();
    else await cameraOn();
  } catch (e) {
    notify(cameraError(e));
  }
}

/** Front camera to back, and back. */
export async function flipCamera() {
  if (!call?.camera || !videoSender) return;
  const facing = call.facing === "user" ? "environment" : "user";
  try {
    // Phones often cannot open two cameras at once, so the old one goes first.
    cameraTrack?.stop();
    const track = await openCamera(facing);
    cameraTrack = track;
    await videoSender.replaceTrack(track);
    patch({ facing, preview: new MediaStream([track]) });
  } catch (e) {
    notify(cameraError(e));
    await cameraOff();
  }
}

export function setExpanded(expanded: boolean) {
  patch({ expanded });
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
      // Tell the caller this device rings, so they see "Ringing" rather than "Calling".
      send({ type: "call_ringing_ack", call_id: event.call_id });
      setCall({
        id: event.call_id,
        conversationId: event.conversation_id,
        peer: event.from,
        direction: "in",
        phase: "incoming",
        ...FRESH,
        video: !!event.video,
      });
      if (answerOnArrival?.id === event.call_id && answerOnArrival.until > Date.now()) {
        const { video } = answerOnArrival;
        answerOnArrival = null;
        void acceptCall(video);
        return;
      }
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
  // In the background the phone itself rings (see CallRinger.java).
  if (isNative && kind === "ring" && document.hidden) return;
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
