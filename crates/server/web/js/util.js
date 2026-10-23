// DOM and formatting helpers shared by every module.

export const $ = (sel) => document.querySelector(sel);

export function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

// ---------- avatars ----------
function hue(name) {
  let h = 0;
  for (const ch of name.toLowerCase()) h = (h * 31 + ch.codePointAt(0)) % 360;
  return h;
}

export function setAvatar(node, name) {
  const h = hue(name);
  node.textContent = [...name][0]?.toUpperCase() ?? "?";
  node.style.background = `linear-gradient(135deg, hsl(${h} 75% 62%), hsl(${(h + 40) % 360} 70% 50%))`;
  return node;
}

export function avatar(name, size = "") {
  return setAvatar(el("div", `avatar ${size}`), name);
}

// ---------- dates ----------
export const timeFmt = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const weekdayFmt = new Intl.DateTimeFormat(undefined, { weekday: "short" });
const shortDateFmt = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const longDateFmt = new Intl.DateTimeFormat(undefined, { weekday: "long", month: "long", day: "numeric" });

export const startOfDay = (ms) => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };
const daysAgo = (ms) => Math.round((startOfDay(Date.now()) - startOfDay(ms)) / 86400000);

/** Compact time for the conversation list. */
export function listTime(ms) {
  const d = daysAgo(ms);
  if (d === 0) return timeFmt.format(ms);
  if (d === 1) return "Yesterday";
  if (d < 7) return weekdayFmt.format(ms);
  return shortDateFmt.format(ms);
}

/** Label for the day separators in a conversation. */
export function dayLabel(ms) {
  const d = daysAgo(ms);
  if (d === 0) return "Today";
  if (d === 1) return "Yesterday";
  return longDateFmt.format(ms);
}

// ---------- toast ----------
let toastTimer;
export function toast(msg) {
  document.querySelector(".toast")?.remove();
  const t = el("div", "toast", msg);
  document.body.append(t);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.remove(), 3500);
}
