// Group calls: up to four people in a group, each browser connected straight
// to every other (no media server). The server says who is in the call and
// passes setup messages between two participants. Whoever joined later
// connects to everyone who was already there.
//
// As in one-to-one calls, every connection carries a video slot from the
// start and a small data channel says whether each camera is on.

import { useSyncExternalStore } from "react";
import { cameraCount, cameraError, getCamera, iceServers, inCall, microphone } from "./calls";
import { getState, setState } from "./store";
import type { CallParticipant, IceServer } from "./types";
import { micError } from "./voice";

/** One other person in the call. */
export interface GroupTile {
  key: string;
  username: string;
  /** Their camera, while it is on. */
  video: MediaStream | null;
  camera: boolean;
  muted: boolean;
  connected: boolean;
}

export interface GroupCallState {
  conversationId: number;
  /** The server has us in the call (a join can take a moment). */
  joined: boolean;
  muted: boolean;
  camera: boolean;
  preview: MediaStream | null;
  facing: "user" | "environment";
  canFlip: boolean;
  tiles: GroupTile[];
  expanded: boolean;
  startedAt: number;
}

/** This tab in a call; signals for other tabs of the same account are ignored. */
const device = crypto.randomUUID();

let gc: GroupCallState | null = null;
const listeners = new Set<() => void>();
const current = (): GroupCallState | null => gc;

function setGc(next: GroupCallState | null) {
  gc = next;
  listeners.forEach((l) => l());
}

function patch(change: Partial<GroupCallState>) {
  if (!gc) return;
  const next = { ...gc, ...change };
  if (next.camera && !gc.camera) next.expanded = true;
  setGc(next);
}

function patchTile(key: string, change: Partial<GroupTile>) {
  if (!gc) return;
  const tiles = gc.tiles.map((t) => (t.key === key ? { ...t, ...change } : t));
  // Someone's camera coming on brings the call to the front.
  const cameraOn = change.camera && !gc.tiles.find((t) => t.key === key)?.camera;
  setGc({ ...gc, tiles, expanded: gc.expanded || !!cameraOn });
}

export function useGroupCall(): GroupCallState | null {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => gc,
  );
}

export const inGroupCall = () => gc !== null;

// ---------- wiring ----------

let send: (event: object) => boolean = () => false;
let notify: (text: string) => void = () => {};

export function connectGroupCalls(sender: (event: object) => boolean, toast: (text: string) => void) {
  send = sender;
  notify = toast;
}

// ---------- connections ----------

interface Peer {
  username: string;
  device: string;
  pc: RTCPeerConnection;
  channel: RTCDataChannel;
  videoSender: RTCRtpSender | null;
  audio: HTMLAudioElement;
  /** Network routes that arrived before the other side's description. */
  queued: RTCIceCandidateInit[];
}

const peers = new Map<string, Peer>();
let local: MediaStream | null = null;
let camera: MediaStreamTrack | null = null;
let ice: IceServer[] = [];

const peerKey = (username: string, dev: string) => `${username}/${dev}`;

function signal(peer: Peer, data: object) {
  if (!gc) return;
  send({
    type: "group_call_signal",
    conversation_id: gc.conversationId,
    device,
    to: peer.username,
    to_device: peer.device,
    signal: JSON.stringify(data),
  });
}

function sendState(peer: Peer) {
  if (peer.channel.readyState === "open") {
    peer.channel.send(JSON.stringify({ camera: !!gc?.camera, muted: !!gc?.muted }));
  }
}

const sendStateToAll = () => peers.forEach(sendState);

/** `initiator`: we offer, and open the video slot; otherwise we answer theirs. */
function makePeer(username: string, dev: string, initiator: boolean): Peer {
  const key = peerKey(username, dev);
  const pc = new RTCPeerConnection({ iceServers: ice });
  const audio = new Audio();
  audio.autoplay = true;
  const channel = pc.createDataChannel("state", { negotiated: true, id: 0 });
  const peer: Peer = { username, device: dev, pc, channel, videoSender: null, audio, queued: [] };

  channel.onopen = () => sendState(peer);
  channel.onmessage = (e) => {
    try {
      const state = JSON.parse(String(e.data)) as { camera?: unknown; muted?: unknown };
      patchTile(key, { camera: state.camera === true, muted: state.muted === true });
    } catch {
      // Not ours; ignore.
    }
  };
  pc.onicecandidate = (e) => {
    if (e.candidate) signal(peer, { type: "ice", candidate: e.candidate.toJSON() });
  };
  pc.ontrack = (e) => {
    if (e.track.kind === "video") {
      patchTile(key, { video: new MediaStream([e.track]) });
    } else {
      audio.srcObject = e.streams[0] ?? new MediaStream([e.track]);
      void audio.play().catch(() => {});
    }
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === "connected") patchTile(key, { connected: true });
    else if (pc.connectionState === "failed") {
      notify(`Could not connect to ${username}. One of your networks may be blocking it.`);
      patchTile(key, { connected: false });
    }
  };

  local?.getAudioTracks().forEach((track) => pc.addTrack(track, local!));
  if (initiator) {
    peer.videoSender = pc.addTransceiver("video", { direction: "sendrecv" }).sender;
    if (camera) void peer.videoSender.replaceTrack(camera);
  }
  peers.set(key, peer);
  if (gc && !gc.tiles.some((t) => t.key === key)) {
    const tile: GroupTile = { key, username, video: null, camera: false, muted: false, connected: false };
    setGc({ ...gc, tiles: [...gc.tiles, tile] });
  }
  return peer;
}

function dropPeer(key: string) {
  const peer = peers.get(key);
  if (peer) {
    peer.pc.close();
    peer.audio.srcObject = null;
    peers.delete(key);
  }
  if (gc) setGc({ ...gc, tiles: gc.tiles.filter((t) => t.key !== key) });
}

async function flush(peer: Peer) {
  const candidates = peer.queued;
  peer.queued = [];
  for (const c of candidates) await peer.pc.addIceCandidate(c).catch(() => {});
}

async function offerTo(username: string, dev: string) {
  const peer = makePeer(username, dev, true);
  try {
    const offer = await peer.pc.createOffer();
    await peer.pc.setLocalDescription(offer);
    signal(peer, { type: "offer", sdp: offer.sdp });
  } catch {
    dropPeer(peerKey(username, dev));
  }
}

function cleanup() {
  for (const key of [...peers.keys()]) dropPeer(key);
  local?.getTracks().forEach((t) => t.stop());
  local = null;
  camera?.stop();
  camera = null;
  setGc(null);
}

// ---------- actions ----------

export async function joinGroupCall(conversationId: number, video = false) {
  if (gc || inCall()) {
    notify("You are already in a call.");
    return;
  }
  setGc({
    conversationId,
    joined: false,
    muted: false,
    camera: false,
    preview: null,
    facing: "user",
    canFlip: false,
    tiles: [],
    expanded: video,
    startedAt: Date.now(),
  });
  try {
    // Fetched first, so connections can be made the moment anything arrives.
    ice = await iceServers();
    local = await microphone();
    if (current()?.conversationId !== conversationId) return cleanup(); // left meanwhile
    if (!send({ type: "group_call_join", conversation_id: conversationId, device })) {
      throw new Error("You are offline. Try again once Kept reconnects.");
    }
    if (video) await cameraOn().catch((e) => notify(cameraError(e)));
  } catch (e) {
    cleanup();
    notify(micError(e));
  }
}

/** After the live connection comes back: tell the server this tab is still here. */
export function rejoinGroupCall() {
  if (gc?.joined) send({ type: "group_call_join", conversation_id: gc.conversationId, device });
}

export function leaveGroupCall() {
  if (!gc) return;
  send({ type: "group_call_leave", conversation_id: gc.conversationId, device });
  cleanup();
}

/** On sign-out. */
export function endGroupCall() {
  leaveGroupCall();
  ice = [];
}

export function toggleGroupMute() {
  if (!gc) return;
  const muted = !gc.muted;
  local?.getAudioTracks().forEach((t) => (t.enabled = !muted));
  patch({ muted });
  sendStateToAll();
}

async function cameraOn() {
  if (!gc || camera) return;
  const conversationId = gc.conversationId;
  // A smaller picture: it goes to up to three people at once.
  const track = await getCamera(gc.facing, 640);
  if (current()?.conversationId !== conversationId) {
    track.stop();
    return;
  }
  track.onended = () => {
    if (camera === track) cameraOff();
  };
  camera = track;
  peers.forEach((p) => void p.videoSender?.replaceTrack(track));
  patch({ camera: true, preview: new MediaStream([track]), canFlip: (await cameraCount()) > 1 });
  sendStateToAll();
}

function cameraOff() {
  camera?.stop();
  camera = null;
  peers.forEach((p) => void p.videoSender?.replaceTrack(null).catch(() => {}));
  patch({ camera: false, preview: null });
  sendStateToAll();
}

export async function toggleGroupCamera() {
  if (!gc) return;
  try {
    if (gc.camera) cameraOff();
    else await cameraOn();
  } catch (e) {
    notify(cameraError(e));
  }
}

export async function flipGroupCamera() {
  if (!gc?.camera) return;
  const facing = gc.facing === "user" ? "environment" : "user";
  try {
    camera?.stop();
    const track = await getCamera(facing, 640);
    track.onended = () => {
      if (camera === track) cameraOff();
    };
    camera = track;
    peers.forEach((p) => void p.videoSender?.replaceTrack(track));
    patch({ facing, preview: new MediaStream([track]) });
  } catch (e) {
    notify(cameraError(e));
    cameraOff();
  }
}

export function setGroupExpanded(expanded: boolean) {
  patch({ expanded });
}

// ---------- events from the server ----------

/** Who is in a group's call changed. Keeps the store and our connections in step. */
export function onGroupCallState(conversationId: number, participants: CallParticipant[], startedAt: number) {
  const me = getState().session?.username;
  const before = getState().groupCalls[conversationId];
  // A call that just started here (not one replayed after reconnecting).
  if (!before && participants.length && !participants.some((p) => p.username === me)) {
    if (Date.now() - startedAt < 15_000 && !gc) {
      const convo = getState().convos[conversationId];
      notify(`${participants[0].username} started a call in ${convo?.title ?? "a group"}. Open the group to join.`);
    }
  }
  setState((s) => {
    const groupCalls = { ...s.groupCalls };
    if (participants.length) groupCalls[conversationId] = { participants, started_at: startedAt };
    else delete groupCalls[conversationId];
    return { groupCalls };
  });
  if (gc?.conversationId !== conversationId) return;
  const mine = participants.findIndex((p) => p.username === me && p.device === device);
  if (mine < 0) {
    // Once in, missing means we were dropped (for example after a long disconnect).
    if (gc.joined) {
      cleanup();
      notify("You left the call.");
    }
    return;
  }
  if (!gc.joined) patch({ joined: true, startedAt });
  const present = new Set(participants.map((p) => peerKey(p.username, p.device)));
  for (const key of [...peers.keys()]) if (!present.has(key)) dropPeer(key);
  participants.forEach((p, i) => {
    if (i === mine || peers.has(peerKey(p.username, p.device))) return;
    // Those who were here first get an offer from us; later ones send us theirs.
    if (i < mine) void offerTo(p.username, p.device);
  });
}

export async function onGroupCallSignal(event: {
  conversation_id: number;
  from: string;
  from_device: string;
  to_device: string;
  signal: string;
}) {
  if (!gc || gc.conversationId !== event.conversation_id || event.to_device !== device) return;
  let data: { type?: string; sdp?: string; candidate?: RTCIceCandidateInit };
  try {
    data = JSON.parse(event.signal);
  } catch {
    return;
  }
  const key = peerKey(event.from, event.from_device);
  let peer = peers.get(key);
  try {
    if (data.type === "offer" && data.sdp) {
      peer ??= makePeer(event.from, event.from_device, false);
      await peer.pc.setRemoteDescription({ type: "offer", sdp: data.sdp });
      // Send video back in the slot they opened.
      const slot = peer.pc.getTransceivers().find((t) => t.receiver.track.kind === "video");
      if (slot) {
        slot.direction = "sendrecv";
        peer.videoSender = slot.sender;
        if (camera) await slot.sender.replaceTrack(camera);
      }
      await flush(peer);
      const answer = await peer.pc.createAnswer();
      await peer.pc.setLocalDescription(answer);
      signal(peer, { type: "answer", sdp: answer.sdp });
    } else if (data.type === "answer" && data.sdp && peer) {
      await peer.pc.setRemoteDescription({ type: "answer", sdp: data.sdp });
      await flush(peer);
    } else if (data.type === "ice" && data.candidate && peer) {
      if (peer.pc.remoteDescription) await peer.pc.addIceCandidate(data.candidate).catch(() => {});
      else peer.queued.push(data.candidate);
    }
  } catch {
    dropPeer(key);
  }
}

// Closing the tab leaves at once instead of after the reconnect grace period.
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", (e) => {
    if (!e.persisted) leaveGroupCall();
  });
}
