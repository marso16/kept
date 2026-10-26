import { useEffect, useRef, useState } from "react";
import { withSealed } from "../keys";
import { errorText, toast } from "../actions";
import { api } from "../api";
import { useBackClose } from "../back";
import { lastSeen } from "../format";
import {
  type Place,
  TILE,
  currentPlace,
  mapsLink,
  startLive,
  stopLive,
  tileUrl,
  whyNoPlace,
  worldPixel,
} from "../location";
import { isNative } from "../platform";
import type { Message } from "../types";
import { CloseIcon } from "./Icons";

const ZOOM = 16;

function Tile({ z, x, y, left, top }: { z: number; x: number; y: number; left: number; top: number }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    // Past the map's edge east or west, the world repeats.
    const n = 2 ** z;
    tileUrl(z, ((x % n) + n) % n, y).then(
      (u) => live && setSrc(u),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [z, x, y]);
  return src ? (
    <img className="map-tile" src={src} alt="" style={{ left, top }} draggable={false} />
  ) : (
    <span className="map-tile is-loading" style={{ left, top }} />
  );
}

/** A small still map centred on a place, with a pin (and how sure the device was). */
export function MapView({ lat, lon, accuracy, live }: { lat: number; lon: number; accuracy?: number; live?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    return () => watch.disconnect();
  }, []);

  const [cx, cy] = worldPixel(lat, lon, ZOOM);
  const left = cx - size.w / 2;
  const top = cy - size.h / 2;
  const tiles: { x: number; y: number }[] = [];
  if (size.w && size.h) {
    for (let y = Math.floor(top / TILE); y <= Math.floor((top + size.h) / TILE); y++) {
      for (let x = Math.floor(left / TILE); x <= Math.floor((left + size.w) / TILE); x++) tiles.push({ x, y });
    }
  }
  const metresPerPixel = (156_543.03 * Math.cos((lat * Math.PI) / 180)) / 2 ** ZOOM;
  const ring = accuracy ? Math.min(Math.max(accuracy / metresPerPixel, 10), 120) : 0;

  return (
    <div className="map" ref={box}>
      {tiles.map((t) => (
        <Tile key={`${t.x}/${t.y}`} z={ZOOM} x={t.x} y={t.y} left={t.x * TILE - left} top={t.y * TILE - top} />
      ))}
      {ring > 0 && <span className="map-ring" style={{ width: ring * 2, height: ring * 2 }} />}
      <span className={`map-pin${live ? " is-live" : ""}`} aria-hidden="true" />
      <span className="map-credit">© OpenStreetMap</span>
    </div>
  );
}

/** "until 18:40" */
const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

/** A place in the chat: sent once, or live (with Stop for the person sharing). */
export function LocationCard({ message, mine }: { message: Message; mine: boolean }) {
  const loc = message.location!;
  const [, tick] = useState(0);
  const live = loc.live_until !== undefined && loc.live_until > Date.now();
  // Live cards change by themselves: "updated 2 min ago", then "ended".
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => tick((n) => n + 1), 30_000);
    return () => clearInterval(t);
  }, [live]);
  // My own live share keeps moving from this device (after a reload too).
  useEffect(() => {
    if (mine && live && loc.live_until) startLive(message.id, message.conversation_id, loc.live_until);
  }, [mine, live, message.id, message.conversation_id, loc.live_until]);

  if (loc.lat_e6 === undefined || loc.lon_e6 === undefined) {
    return <p className="bubble-text unreadable">This place cannot be opened on this device.</p>;
  }
  const lat = loc.lat_e6 / 1e6;
  const lon = loc.lon_e6 / 1e6;
  const ago = Math.round((Date.now() - loc.updated_at) / 60_000);
  return (
    <div className="location-card">
      <MapView lat={lat} lon={lon} accuracy={loc.accuracy_m} live={live} />
      <div className="location-text">
        <span className="location-title">
          {loc.live_until === undefined ? "Location" : live ? "Live location" : "Live location ended"}
        </span>
        <span className="location-sub">
          {live
            ? `Updated ${ago < 1 ? "just now" : `${ago} min ago`}, until ${clock.format(loc.live_until)}`
            : loc.live_until !== undefined
              ? `Last seen here ${lastSeen(loc.updated_at)}`
              : loc.accuracy_m
                ? `Within about ${loc.accuracy_m} m`
                : ""}
        </span>
      </div>
      <div className="location-actions">
        <a
          className="btn btn-small"
          href={mapsLink(lat, lon, isNative)}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => e.stopPropagation()}
        >
          Open in maps
        </a>
        {mine && live && (
          <button
            className="btn btn-small"
            onClick={(e) => {
              e.stopPropagation();
              stopLive(message.id).catch((err) => toast(errorText(err)));
            }}
          >
            Stop sharing
          </button>
        )}
      </div>
    </div>
  );
}

const LIVE = [
  { minutes: 15, label: "15 minutes" },
  { minutes: 60, label: "1 hour" },
  { minutes: 480, label: "8 hours" },
];

/** Composer, Location: find where I am, then send it once or share it live. */
export function LocationDialog({ conversationId, onClose }: { conversationId: number; onClose: () => void }) {
  useBackClose(onClose);
  const [place, setPlace] = useState<Place | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    currentPlace().then(setPlace, (e) => setError(whyNoPlace(e)));
  }, []);

  async function send(liveMinutes?: number) {
    if (!place) return;
    setBusy(true);
    try {
      const message = await withSealed(conversationId, async (sealWith) =>
        api.shareLocation(
          conversationId,
          await sealWith({ t: "", l: { lat: place.lat_e6, lon: place.lon_e6, acc: place.accuracy_m ?? undefined } }),
          liveMinutes,
        ),
      );
      if (liveMinutes && message.location?.live_until)
        startLive(message.id, conversationId, message.location.live_until);
      onClose();
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }

  return (
    <div
      className="overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Share your location"
      onClick={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="dialog location-dialog">
        <button className="icon-btn dialog-close" onClick={onClose} aria-label="Close">
          <CloseIcon />
        </button>
        <h2>Share your location</h2>
        {error ? (
          <p className="error">{error}</p>
        ) : place ? (
          <>
            <MapView lat={place.lat_e6 / 1e6} lon={place.lon_e6 / 1e6} accuracy={place.accuracy_m ?? undefined} />
            {place.accuracy_m && <p className="hint">Within about {place.accuracy_m} m.</p>}
          </>
        ) : (
          <p className="hint">Finding where you are...</p>
        )}
        <div className="location-choices">
          <button className="btn btn-primary btn-block" disabled={!place || busy} onClick={() => void send()}>
            Send this place
          </button>
          <p className="location-live-label">Or share it live, as you move, for</p>
          <div className="location-live">
            {LIVE.map((l) => (
              <button key={l.minutes} className="btn" disabled={!place || busy} onClick={() => void send(l.minutes)}>
                {l.label}
              </button>
            ))}
          </div>
          <p className="hint">
            Live sharing updates while Kept is open on this device. You can stop it any time from the chat.
          </p>
        </div>
      </div>
    </div>
  );
}
