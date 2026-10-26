import {
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent,
  useEffect,
  useRef,
  useState,
} from "react";
import { errorText, toast } from "../actions";
import { cancelDownload, downloadFile, humanSize, isImage, useDownload, useFileUrl } from "../files";
import type { Attachment, Voice } from "../types";
import { SPEEDS, playExclusive, saveSpeed, savedSpeed, voiceTime, voiceUrl } from "../voice";
import { CloseIcon, DownloadIcon, PauseIcon, PlayIcon } from "./Icons";
import { useBackClose } from "../back";

/** Images as a thumbnail grid, voice messages as players, other files as rows with a download button. */
export function AttachmentList({ files, onOpen }: { files: Attachment[]; onOpen: (file: Attachment) => void }) {
  const images = files.filter(isImage);
  const others = files.filter((f) => !isImage(f));
  return (
    <div className="files">
      {images.length > 0 && (
        <div className={`file-grid${images.length > 1 ? " is-multi" : ""}`}>
          {images.map((f) => (
            <Thumb key={f.id} file={f} onOpen={() => onOpen(f)} />
          ))}
        </div>
      )}
      {others.map((f) =>
        f.voice ? <VoicePlayer key={f.id} file={f} voice={f.voice} /> : <FileRow key={f.id} file={f} />,
      )}
    </div>
  );
}

/** A file to download: click to start, click again (the X) to cancel. */
function FileRow({ file }: { file: Attachment }) {
  const progress = useDownload(file.id);
  const busy = progress !== null;
  return (
    <button
      className={`file-row${busy ? " is-downloading" : ""}`}
      onClick={(e) => {
        e.stopPropagation();
        if (busy) cancelDownload(file.id);
        else void downloadFile(file);
      }}
      title={busy ? `Cancel downloading ${file.name}` : `Download ${file.name}`}
      aria-label={busy ? `Cancel downloading ${file.name}` : `Download ${file.name}`}
    >
      <span className="file-ext">{extension(file.name)}</span>
      <span className="file-meta">
        <span className="file-name">{file.name}</span>
        <span className="file-size">
          {busy ? `${Math.round(progress * 100)}% of ${humanSize(file.size)}` : humanSize(file.size)}
        </span>
      </span>
      {busy ? <CloseIcon /> : <DownloadIcon />}
      {busy && (
        <span
          className="file-progress"
          role="progressbar"
          aria-valuenow={Math.round(progress * 100)}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <span style={{ transform: `scaleX(${progress})` }} />
        </span>
      )}
    </button>
  );
}

/** Squeezes a waveform into `count` bars, keeping the peaks. */
function fewer(bars: number[], count: number): number[] {
  if (bars.length <= count) return bars;
  return Array.from({ length: count }, (_, i) => {
    const from = Math.floor((i * bars.length) / count);
    const to = Math.max(from + 1, Math.floor(((i + 1) * bars.length) / count));
    return Math.max(...bars.slice(from, to));
  });
}

/** Play and pause, a waveform to tap or drag to a moment, the time, and the speed. */
function VoicePlayer({ file, voice }: { file: Attachment; voice: Voice }) {
  const audio = useRef<HTMLAudioElement | null>(null);
  const [state, setState] = useState<"idle" | "loading" | "playing" | "paused">("idle");
  const [position, setPosition] = useState(0);
  const [speed, setSpeed] = useState(savedSpeed);
  const duration = voice.duration_ms;
  const bars = fewer(voice.waveform.length ? voice.waveform : Array<number>(28).fill(60), 28);
  // Longer messages get a little more room, within a compact range.
  const width = Math.round(180 + Math.min(duration / 1000, 60) * 1.2);

  // Smooth progress while playing; stop and free the element when the message goes away.
  useEffect(() => {
    if (state !== "playing") return;
    let frame = 0;
    const loop = () => {
      if (audio.current) setPosition(Math.min(duration, audio.current.currentTime * 1000));
      frame = requestAnimationFrame(loop);
    };
    frame = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(frame);
  }, [state, duration]);
  useEffect(
    () => () => {
      audio.current?.pause();
    },
    [],
  );

  async function element(): Promise<HTMLAudioElement> {
    if (audio.current) return audio.current;
    setState("loading");
    const el = new Audio(await voiceUrl(file.id));
    el.preload = "auto";
    el.playbackRate = speed;
    el.onplay = () => setState("playing");
    el.onpause = () => setState("paused");
    el.onended = () => {
      setState("paused");
      setPosition(0);
      el.currentTime = 0;
    };
    audio.current = el;
    return el;
  }

  async function toggle() {
    try {
      const el = await element();
      if (el.paused) await playExclusive(el);
      else el.pause();
    } catch (e) {
      setState("idle");
      toast(`Could not play the voice message: ${errorText(e)}`);
    }
  }

  async function seekTo(fraction: number) {
    const ms = Math.max(0, Math.min(1, fraction)) * duration;
    setPosition(ms);
    try {
      const el = await element();
      el.currentTime = ms / 1000;
      if (el.paused) await playExclusive(el);
    } catch (e) {
      setState("idle");
      toast(`Could not play the voice message: ${errorText(e)}`);
    }
  }

  function onPointer(e: PointerEvent<HTMLDivElement>) {
    if (e.type === "pointermove" && e.buttons !== 1) return;
    const box = e.currentTarget.getBoundingClientRect();
    void seekTo((e.clientX - box.left) / box.width);
  }

  function onKey(e: ReactKeyboardEvent<HTMLDivElement>) {
    const step = e.key === "ArrowRight" ? 5000 : e.key === "ArrowLeft" ? -5000 : 0;
    if (!step) return;
    e.preventDefault();
    void seekTo((position + step) / duration);
  }

  function nextSpeed() {
    const next = SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length];
    setSpeed(next);
    saveSpeed(next);
    if (audio.current) audio.current.playbackRate = next;
  }

  const played = position / duration;
  const active = state === "playing" || state === "paused";
  return (
    <div className="voice" style={{ width }} onClick={(e) => e.stopPropagation()}>
      <button
        className="voice-play"
        onClick={() => void toggle()}
        disabled={state === "loading"}
        aria-label={state === "playing" ? "Pause voice message" : "Play voice message"}
      >
        {state === "playing" ? <PauseIcon /> : <PlayIcon />}
      </button>
      <div
        className="voice-wave"
        role="slider"
        tabIndex={0}
        aria-label="Position"
        aria-valuemin={0}
        aria-valuemax={Math.round(duration / 1000)}
        aria-valuenow={Math.round(position / 1000)}
        aria-valuetext={voiceTime(position)}
        onPointerDown={onPointer}
        onPointerMove={onPointer}
        onKeyDown={onKey}
      >
        {bars.map((b, i) => (
          <span
            key={i}
            className={(i + 0.5) / bars.length <= played ? "is-played" : undefined}
            style={{ height: `${Math.max(12, (b / 255) * 100)}%` }}
          />
        ))}
      </div>
      <span className="voice-time">{state === "loading" ? "..." : voiceTime(active ? position : duration)}</span>
      <button className="voice-speed" onClick={nextSpeed} aria-label={`Playback speed ${speed}x`}>
        {speed}x
      </button>
    </div>
  );
}

function extension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 && name.length - dot <= 5 ? name.slice(dot + 1).toUpperCase() : "FILE";
}

function Thumb({ file, onOpen }: { file: Attachment; onOpen: () => void }) {
  const url = useFileUrl(file.id, true);
  // Reserve the real shape up front so the chat does not jump while loading.
  const ratio = file.width && file.height ? `${file.width} / ${file.height}` : "4 / 3";
  return (
    <button
      className="thumb"
      style={{ aspectRatio: ratio }}
      onClick={(e) => {
        e.stopPropagation();
        onOpen();
      }}
      aria-label={`Open ${file.name}`}
    >
      {url ? <img src={url} alt={file.name} draggable={false} /> : <span className="thumb-loading" />}
    </button>
  );
}

/** Full-size image viewer. */
export function Lightbox({ file, onClose }: { file: Attachment; onClose: () => void }) {
  useBackClose(onClose);
  const url = useFileUrl(file.id);
  const progress = useDownload(file.id);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="lightbox" role="dialog" aria-modal="true" aria-label={file.name} onClick={onClose}>
      <div className="lightbox-bar" onClick={(e) => e.stopPropagation()}>
        <span className="lightbox-name">{file.name}</span>
        <span className="file-size">
          {progress === null ? humanSize(file.size) : `Downloading ${Math.round(progress * 100)}%`}
        </span>
        {progress === null ? (
          <button className="icon-btn" onClick={() => void downloadFile(file)} aria-label="Download">
            <DownloadIcon />
          </button>
        ) : (
          <button className="icon-btn" onClick={() => cancelDownload(file.id)} aria-label="Cancel download">
            <CloseIcon />
          </button>
        )}
        <button className="icon-btn" onClick={onClose} aria-label="Close">
          <CloseIcon />
        </button>
      </div>
      <LightboxImage file={file} url={url} />
    </div>
  );
}

/**
 * The thumbnail shows at once, scaled up; the original fades in over it once
 * loaded, so a big photo never leaves an empty screen.
 */
function LightboxImage({ file, url }: { file: Attachment; url: string | null }) {
  const thumb = useFileUrl(file.id, true);
  const [loaded, setLoaded] = useState(false);
  const ratio = file.width && file.height ? file.width / file.height : 4 / 3;
  if (!thumb && !url) return <p className="lightbox-loading">Loading</p>;
  return (
    <div className="lightbox-frame" style={{ "--ratio": ratio } as CSSProperties} onClick={(e) => e.stopPropagation()}>
      {thumb && !loaded && <img className="lightbox-img is-preview" src={thumb} alt="" aria-hidden="true" />}
      {url && (
        <img
          className={`lightbox-img${loaded ? "" : " is-loading"}`}
          src={url}
          alt={file.name}
          decoding="async"
          onLoad={() => setLoaded(true)}
        />
      )}
      {!loaded && <span className="lightbox-badge">Loading full size</span>}
    </div>
  );
}
