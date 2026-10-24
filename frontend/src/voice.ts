// Voice messages: recording with the browser's own encoder (Opus in WebM on
// Chrome, Firefox and Brave; AAC in MP4 on Safari), and playback. Audio is
// small, so playback loads the whole file once and plays it from memory,
// which keeps seeking reliable even for recordings without an index.

import { fileUrl } from "./files";
import type { Voice } from "./types";

export const MAX_VOICE_MS = 5 * 60 * 1000;
/** Bars in a recorded waveform. */
const BARS = 64;
/** How often the loudness is sampled while recording. */
const SAMPLE_MS = 50;

const FORMATS = [
  { mime: "audio/webm;codecs=opus", ext: "webm" },
  { mime: "audio/mp4", ext: "m4a" },
  { mime: "audio/ogg;codecs=opus", ext: "ogg" },
];

export interface Recording {
  file: File;
  voice: Voice;
}

export interface Recorder {
  /** Loudness right now, 0 to 1, for the live meter. */
  level: () => number;
  elapsed: () => number;
  /** Stops and returns the recording. */
  finish: () => Promise<Recording>;
  /** Stops and throws the recording away. */
  discard: () => void;
}

/** Explains why recording could not start, in words for the person. */
export function micError(e: unknown): string {
  const name = e instanceof DOMException ? e.name : "";
  if (name === "NotAllowedError") {
    // Chromium says "by system" when the operating system, not the site setting, is blocking it.
    if (e instanceof DOMException && /system/i.test(e.message)) {
      return /Windows/.test(navigator.userAgent)
        ? "Windows is blocking the microphone. Turn on microphone access for desktop apps in Settings, Privacy & security, Microphone, then restart the browser."
        : "Your device is blocking the microphone for this browser. Allow it in the system's privacy settings, then restart the browser.";
    }
    return "Microphone access is blocked for this site. Click the icon left of the address, set Microphone to Allow, then reload.";
  }
  if (name === "NotFoundError") return "No microphone was found.";
  if (name === "NotReadableError") return "The microphone is in use by another app.";
  return e instanceof Error ? e.message : "Could not start recording.";
}

export async function startRecording(): Promise<Recorder> {
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
    throw new Error("This browser cannot record audio here. Voice messages need HTTPS.");
  }
  const format = FORMATS.find((f) => MediaRecorder.isTypeSupported(f.mime));
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true },
  });
  const recorder = new MediaRecorder(stream, format ? { mimeType: format.mime, audioBitsPerSecond: 32_000 } : {});
  const chunks: Blob[] = [];
  recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);

  // Loudness, for the live meter and the saved waveform.
  const audio = new AudioContext();
  const analyser = audio.createAnalyser();
  analyser.fftSize = 512;
  audio.createMediaStreamSource(stream).connect(analyser);
  const buffer = new Float32Array(analyser.fftSize);
  let current = 0;
  const samples: number[] = [];
  const sampler = setInterval(() => {
    analyser.getFloatTimeDomainData(buffer);
    let sum = 0;
    for (const v of buffer) sum += v * v;
    current = Math.min(1, Math.sqrt(sum / buffer.length) * 4);
    samples.push(current);
  }, SAMPLE_MS);

  const started = performance.now();
  recorder.start(250);

  function release() {
    clearInterval(sampler);
    stream.getTracks().forEach((t) => t.stop());
    void audio.close();
  }

  return {
    level: () => current,
    elapsed: () => performance.now() - started,
    discard: () => {
      recorder.onstop = null;
      if (recorder.state !== "inactive") recorder.stop();
      release();
    },
    finish: () =>
      new Promise<Recording>((resolve, reject) => {
        const duration = Math.min(MAX_VOICE_MS, Math.round(performance.now() - started));
        recorder.onstop = () => {
          release();
          const mime = (recorder.mimeType || format?.mime || "audio/webm").split(";")[0];
          const blob = new Blob(chunks, { type: mime });
          if (!blob.size) {
            reject(new Error("Nothing was recorded."));
            return;
          }
          const ext = FORMATS.find((f) => f.mime.startsWith(mime))?.ext ?? "webm";
          const stamp = new Date().toISOString().slice(0, 16).replace("T", " ").replace(":", ".");
          resolve({
            file: new File([blob], `Voice message ${stamp}.${ext}`, { type: mime }),
            voice: { duration_ms: Math.max(1, duration), waveform: waveform(samples) },
          });
        };
        recorder.stop();
      }),
  };
}

/** Squeezes the loudness samples into BARS bars, scaled so the loudest is 255. */
function waveform(samples: number[]): number[] {
  if (!samples.length) return [];
  const count = Math.min(BARS, samples.length);
  const bars = Array.from({ length: count }, (_, i) => {
    const from = Math.floor((i * samples.length) / count);
    const to = Math.max(from + 1, Math.floor(((i + 1) * samples.length) / count));
    return Math.max(...samples.slice(from, to));
  });
  // Silence stays low instead of being blown up to full height.
  const peak = Math.max(0.05, ...bars);
  return bars.map((b) => Math.round((b / peak) * 255));
}

// ---------- playback ----------

const loaded = new Map<number, Promise<string>>();

/** The voice message as an in-memory URL, downloaded once. */
export function voiceUrl(id: number): Promise<string> {
  let url = loaded.get(id);
  if (!url) {
    url = fileUrl(id)
      .then((link) => fetch(link))
      .then((res) => {
        if (!res.ok) throw new Error(`the server answered ${res.status}`);
        return res.blob();
      })
      .then((blob) => URL.createObjectURL(blob));
    loaded.set(id, url);
    url.catch(() => loaded.delete(id));
  }
  return url;
}

/** Only one voice message plays at a time. */
let playing: HTMLAudioElement | null = null;

export function playExclusive(audio: HTMLAudioElement) {
  if (playing && playing !== audio) playing.pause();
  playing = audio;
  return audio.play();
}

export const SPEEDS = [1, 1.5, 2];

export function savedSpeed(): number {
  try {
    const speed = Number(localStorage.getItem("voice-speed"));
    return SPEEDS.includes(speed) ? speed : 1;
  } catch {
    return 1;
  }
}

export function saveSpeed(speed: number) {
  try {
    localStorage.setItem("voice-speed", String(speed));
  } catch {
    // Private windows may refuse; the speed just is not remembered.
  }
}

/** On sign-out: stop playback and free downloaded audio. */
export function clearVoice() {
  playing?.pause();
  playing = null;
  for (const url of loaded.values()) url.then(URL.revokeObjectURL, () => {});
  loaded.clear();
}

/** "0:07", "4:32". */
export function voiceTime(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
