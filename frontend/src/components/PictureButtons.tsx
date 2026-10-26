import { type KeyboardEvent as ReactKeyboardEvent, type PointerEvent, useEffect, useRef, useState } from "react";
import { toast } from "../actions";
import { MAX_AVATAR_UPLOAD_BYTES } from "../types";
import { CloseIcon } from "./Icons";
import { useBackClose } from "../back";

/** Side of the square sent to the server; it makes its own smaller copy. */
const OUTPUT_SIDE = 1080;
const MAX_ZOOM = 4;

/** "Change picture" and "Remove" for a profile or group picture, with a crop step. */
export function PictureButtons({
  hasPicture,
  onPick,
}: {
  hasPicture: boolean;
  onPick: (file: File | null) => Promise<void>;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [cropping, setCropping] = useState<string | null>(null);

  async function run(file: File | null) {
    setBusy(true);
    await onPick(file);
    setBusy(false);
  }

  function closeCrop() {
    if (cropping) URL.revokeObjectURL(cropping);
    setCropping(null);
  }

  return (
    <div className="picture-buttons">
      <input
        ref={input}
        type="file"
        accept="image/jpeg,image/png,image/gif,image/webp"
        hidden
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (!file) return;
          if (file.size > MAX_AVATAR_UPLOAD_BYTES) {
            toast("That picture is larger than 10 MB.");
            return;
          }
          setCropping(URL.createObjectURL(file));
        }}
      />
      <button type="button" className="btn btn-small" disabled={busy} onClick={() => input.current?.click()}>
        {busy ? "Saving..." : hasPicture ? "Change picture" : "Add picture"}
      </button>
      {hasPicture && (
        <button type="button" className="btn btn-quiet btn-small" disabled={busy} onClick={() => void run(null)}>
          Remove
        </button>
      )}
      {cropping && (
        <CropDialog
          src={cropping}
          onCancel={closeCrop}
          onDone={(file) => {
            closeCrop();
            void run(file);
          }}
        />
      )}
    </div>
  );
}

/** Where the picture sits in the frame: its top-left corner and its scale. */
interface View {
  x: number;
  y: number;
  zoom: number;
}

/** Drag to place the picture in the square, zoom with the slider, wheel or two fingers. */
function CropDialog({ src, onCancel, onDone }: { src: string; onCancel: () => void; onDone: (file: File) => void }) {
  useBackClose(onCancel);
  const frameSide = Math.min(320, window.innerWidth - 64);
  const img = useRef<HTMLImageElement>(null);
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const [view, setView] = useState<View>({ x: 0, y: 0, zoom: 1 });
  const [failed, setFailed] = useState(false);
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<{ distance: number; zoom: number } | null>(null);

  // At zoom 1 the picture just covers the frame.
  const baseScale = natural ? frameSide / Math.min(natural.w, natural.h) : 1;

  /** Keeps the frame covered: the picture cannot be dragged off an edge. */
  function clamp(v: View): View {
    if (!natural) return v;
    const scale = baseScale * v.zoom;
    const w = natural.w * scale;
    const h = natural.h * scale;
    return {
      zoom: v.zoom,
      x: Math.min(0, Math.max(frameSide - w, v.x)),
      y: Math.min(0, Math.max(frameSide - h, v.y)),
    };
  }

  /** Zooms around the middle of the frame, so what is centred stays centred. */
  function zoomTo(zoom: number, around = { x: frameSide / 2, y: frameSide / 2 }) {
    setView((v) => {
      const next = Math.min(MAX_ZOOM, Math.max(1, zoom));
      const ratio = next / v.zoom;
      return clamp({
        zoom: next,
        x: around.x - (around.x - v.x) * ratio,
        y: around.y - (around.y - v.y) * ratio,
      });
    });
  }

  function onLoad() {
    const el = img.current;
    if (!el || !el.naturalWidth) return;
    const n = { w: el.naturalWidth, h: el.naturalHeight };
    setNatural(n);
    // Start centred.
    const scale = frameSide / Math.min(n.w, n.h);
    setView({ zoom: 1, x: (frameSide - n.w * scale) / 2, y: (frameSide - n.h * scale) / 2 });
  }

  function onPointerDown(e: PointerEvent<HTMLDivElement>) {
    e.currentTarget.setPointerCapture(e.pointerId);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      pinch.current = { distance: Math.hypot(a.x - b.x, a.y - b.y), zoom: view.zoom };
    }
  }

  function onPointerMove(e: PointerEvent<HTMLDivElement>) {
    const last = pointers.current.get(e.pointerId);
    if (!last) return;
    const now = { x: e.clientX, y: e.clientY };
    pointers.current.set(e.pointerId, now);
    if (pointers.current.size === 2 && pinch.current) {
      const [a, b] = [...pointers.current.values()];
      const distance = Math.hypot(a.x - b.x, a.y - b.y);
      zoomTo((pinch.current.zoom * distance) / pinch.current.distance);
    } else if (pointers.current.size === 1) {
      setView((v) => clamp({ ...v, x: v.x + now.x - last.x, y: v.y + now.y - last.y }));
    }
  }

  function onPointerUp(e: PointerEvent<HTMLDivElement>) {
    pointers.current.delete(e.pointerId);
    if (pointers.current.size < 2) pinch.current = null;
  }

  function onKey(e: ReactKeyboardEvent<HTMLDivElement>) {
    const step = 10;
    const moves: Record<string, [number, number]> = {
      ArrowLeft: [step, 0],
      ArrowRight: [-step, 0],
      ArrowUp: [0, step],
      ArrowDown: [0, -step],
    };
    if (moves[e.key]) {
      e.preventDefault();
      const [dx, dy] = moves[e.key];
      setView((v) => clamp({ ...v, x: v.x + dx, y: v.y + dy }));
    } else if (e.key === "+" || e.key === "=") {
      zoomTo(view.zoom * 1.1);
    } else if (e.key === "-") {
      zoomTo(view.zoom / 1.1);
    }
  }

  // The wheel needs a non-passive listener to stop the page scrolling.
  const frame = useRef<HTMLDivElement>(null);
  const zoomRef = useRef(zoomTo);
  zoomRef.current = zoomTo;
  const viewRef = useRef(view);
  viewRef.current = view;
  useEffect(() => {
    const el = frame.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const box = el.getBoundingClientRect();
      zoomRef.current(viewRef.current.zoom * (e.deltaY < 0 ? 1.08 : 1 / 1.08), {
        x: e.clientX - box.left,
        y: e.clientY - box.top,
      });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  useEffect(() => {
    const onEscape = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") onCancel();
    };
    window.addEventListener("keydown", onEscape);
    return () => window.removeEventListener("keydown", onEscape);
  }, [onCancel]);

  function save() {
    const el = img.current;
    if (!el || !natural) return;
    const scale = baseScale * view.zoom;
    const canvas = document.createElement("canvas");
    canvas.width = OUTPUT_SIDE;
    canvas.height = OUTPUT_SIDE;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    // See-through pictures get a white background, as JPEG has none.
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, OUTPUT_SIDE, OUTPUT_SIDE);
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(
      el,
      -view.x / scale,
      -view.y / scale,
      frameSide / scale,
      frameSide / scale,
      0,
      0,
      OUTPUT_SIDE,
      OUTPUT_SIDE,
    );
    canvas.toBlob(
      (blob) => {
        if (blob) onDone(new File([blob], "picture.jpg", { type: "image/jpeg" }));
        else toast("Could not prepare the picture. Try another one.");
      },
      "image/jpeg",
      0.92,
    );
  }

  const scale = baseScale * view.zoom;
  return (
    <div
      className="overlay crop-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Crop the picture"
      onClick={(e) => e.target === e.currentTarget && onCancel()}
      // Escape cancels the crop only, not a dialog it was opened from.
      onKeyDown={(e) => e.key === "Escape" && e.stopPropagation()}
    >
      <div className="dialog crop-dialog">
        <button type="button" className="icon-btn dialog-close" onClick={onCancel} aria-label="Cancel">
          <CloseIcon />
        </button>
        <p className="eyebrow">Picture</p>
        <h2>Choose the square</h2>
        <div
          ref={frame}
          className="crop-frame"
          style={{ width: frameSide, height: frameSide }}
          tabIndex={0}
          aria-label="Drag to move the picture; plus and minus zoom"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onKeyDown={onKey}
        >
          <img
            ref={img}
            src={src}
            alt=""
            draggable={false}
            onLoad={onLoad}
            onError={() => setFailed(true)}
            style={
              natural
                ? {
                    width: natural.w * scale,
                    height: natural.h * scale,
                    transform: `translate(${view.x}px, ${view.y}px)`,
                  }
                : { opacity: 0 }
            }
          />
          <span className="crop-grid" aria-hidden="true" />
        </div>
        {failed ? (
          <p className="error">This picture cannot be opened here. Try a JPEG or PNG.</p>
        ) : (
          <label className="crop-zoom">
            <span className="field-label">Zoom</span>
            <input
              type="range"
              min={1}
              max={MAX_ZOOM}
              step={0.01}
              value={view.zoom}
              onChange={(e) => zoomTo(Number(e.target.value))}
            />
          </label>
        )}
        <div className="card-actions">
          <button type="button" className="btn btn-primary" disabled={!natural || failed} onClick={save}>
            Use this
          </button>
          <button type="button" className="btn" onClick={onCancel}>
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}
