import { useEffect, useRef, useState } from "react";
import { canVibrate, setFeedback, useFeedback } from "../feedback";
import {
  copy,
  errorText,
  newHandle,
  setAbout,
  setMyAvatar,
  setPresenceVisible,
  setReceiptsVisible,
  signOut,
  toast,
} from "../actions";
import { type PushStatus, disablePush, enablePush, pushStatus } from "../push";
import { useStore } from "../store";
import { AccountCard } from "./AccountCard";
import { CalmCard } from "./CalmCard";
import { PictureButtons } from "./PictureButtons";
import { ConfirmButton } from "./ConfirmButton";
import { BackIcon } from "./Icons";
import { InviteCard } from "./InviteCard";
import { useBackClose } from "../back";
import { ANDROID_APK, offerAndroidApp } from "../android";
import { isNative } from "../platform";
import { fullScreenCallsAllowed, openFullScreenSettings } from "../apppush";
import { type ThemeChoice, setTheme, useTheme } from "../theme";
import { AvatarButton } from "./AvatarButton";

type Section = "sharing" | "appearance" | "notifications" | "calm" | "privacy" | "account";

const SECTIONS: { id: Section; title: string; eyebrow: string }[] = [
  { id: "sharing", title: "Handle and invites", eyebrow: "How people find you" },
  { id: "appearance", title: "Appearance", eyebrow: "Theme, sound and touch" },
  { id: "notifications", title: "Notifications", eyebrow: "This device" },
  { id: "calm", title: "Calm", eyebrow: "Quiet hours and pauses" },
  { id: "privacy", title: "Privacy", eyebrow: "What others see" },
  { id: "account", title: "Account", eyebrow: "Password, devices, your data" },
];

/** A short menu; each group of settings opens on its own page with a way back. */
export function ProfilePanel() {
  const [section, setSection] = useState<Section | null>(null);
  const open = SECTIONS.find((s) => s.id === section);
  useBackClose(() => setSection(null), section !== null);

  // A new page starts at the top, not where the last one was scrolled to.
  // Braces matter: newer browsers return a Promise from scrollTo, and an effect
  // must return nothing or a cleanup function.
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => {
    scroller.current?.scrollTo(0, 0);
  }, [section]);

  if (open) {
    return (
      <>
        <header className="panel-head panel-head-back">
          <button className="icon-btn" onClick={() => setSection(null)} aria-label="Back to Profile">
            <BackIcon />
          </button>
          <div>
            <p className="eyebrow">{open.eyebrow}</p>
            <h2>{open.title}</h2>
          </div>
        </header>
        <div className="list-scroll" ref={scroller}>
          {open.id === "sharing" && (
            <>
              <HandleCard />
              <InviteCard />
            </>
          )}
          {open.id === "appearance" && (
            <>
              <AppearanceCard />
              <SoundCard />
            </>
          )}
          {open.id === "notifications" && <NotificationsCard />}
          {open.id === "calm" && <CalmCard />}
          {open.id === "privacy" && <PrivacyCard />}
          {open.id === "account" && <AccountCard />}
        </div>
      </>
    );
  }

  return (
    <>
      <header className="panel-head">
        <p className="eyebrow">You</p>
        <h2>Profile</h2>
      </header>
      <div className="list-scroll" ref={scroller}>
        <Me />
        <nav className="settings-list" aria-label="Settings">
          {SECTIONS.map((s) => (
            <button key={s.id} className="settings-row" onClick={() => setSection(s.id)}>
              <span className="settings-text">
                <span className="settings-title">{s.title}</span>
                <span className="settings-summary">
                  <Summary section={s.id} />
                </span>
              </span>
              <span className="settings-chevron" aria-hidden="true" />
            </button>
          ))}
        </nav>
        <button className="btn btn-quiet btn-block signout" onClick={() => signOut()}>
          Sign out
        </button>
        <p className="trust-note">
          No ads, no tracking, nothing sold.{" "}
          <a href="/privacy" target="_blank" rel="noopener">
            How Kept handles your data
          </a>
        </p>
        {offerAndroidApp() && (
          <p className="trust-note">
            <a href={ANDROID_APK} download>
              Get the Android app
            </a>{" "}
            (install it from the download, then allow it once)
          </p>
        )}
      </div>
    </>
  );
}

/** Name, handle and a quick copy: the things people come to Profile for most. */
function Me() {
  const profile = useStore((s) => s.profile);
  const username = useStore((s) => s.session?.username ?? "");
  return (
    <>
      <div className="me">
        <AvatarButton name={username} size={56} />
        <div className="me-text">
          <p className="me-name">{username}</p>
          <p className="me-handle mono">{profile?.handle ?? "..."}</p>
          {profile && <PictureButtons hasPicture={!!profile.avatar} onPick={setMyAvatar} />}
        </div>
        <button className="btn btn-small" disabled={!profile} onClick={() => profile && copy(profile.handle, "Handle")}>
          Copy
        </button>
      </div>
      {profile && <AboutEditor current={profile.about ?? ""} />}
    </>
  );
}

/** A short line about me, shown with my picture to my contacts and the people in my chats. */
function AboutEditor({ current }: { current: string }) {
  const [text, setText] = useState(current);
  useEffect(() => setText(current), [current]);
  const changed = text.trim() !== current.trim();
  return (
    <form
      className="about-editor"
      onSubmit={(e) => {
        e.preventDefault();
        if (changed) void setAbout(text);
      }}
    >
      <label className="field-label" htmlFor="about">
        About
      </label>
      <div className="input-row">
        <input
          id="about"
          className="input"
          value={text}
          maxLength={140}
          placeholder="A few words: a status, a mood, a motto"
          onChange={(e) => setText(e.target.value)}
        />
        <button className="btn btn-small" disabled={!changed}>
          Save
        </button>
      </div>
    </form>
  );
}

/** One line under each menu row, so the current state shows without opening it. */
function Summary({ section }: { section: Section }) {
  const profile = useStore((s) => s.profile);
  const [push, setPush] = useState<PushStatus | null>(null);
  useEffect(() => {
    if (section === "notifications") pushStatus().then(setPush, () => setPush("unavailable"));
  }, [section]);
  switch (section) {
    case "sharing":
      return <>Your handle, invite link and limited links</>;
    case "appearance":
      return <ThemeSummary />;
    case "notifications":
      return <>{push === "on" ? "On for this device" : push === null ? "..." : "Off for this device"}</>;
    case "calm":
      return <>Pause, quiet hours, who can always reach you</>;
    case "privacy":
      if (!profile) return <>...</>;
      return (
        <>
          Online status {profile.show_presence ? "shown" : "hidden"}, read receipts{" "}
          {profile.show_read_receipts ? "on" : "off"}
        </>
      );
    case "account":
      return <>Password, signed-in devices, export, delete</>;
  }
}

function HandleCard() {
  const profile = useStore((s) => s.profile);
  return (
    <section className="card">
      <h3 className="section-title">Your handle</h3>
      <p className="big-mono">{profile?.handle ?? "..."}</p>
      <p className="hint">
        People need the full handle, number included, to send you a request. Your name alone is not enough.
      </p>
      <div className="card-actions">
        <button className="btn" disabled={!profile} onClick={() => profile && copy(profile.handle, "Handle")}>
          Copy handle
        </button>
        <ConfirmButton label="New number" confirmLabel="Replace number?" onConfirm={newHandle} />
      </div>
    </section>
  );
}

function PrivacyCard() {
  const profile = useStore((s) => s.profile);
  return (
    <section className="card">
      <h3 className="section-title">Privacy</h3>
      <label className="check">
        <input
          type="checkbox"
          checked={profile?.show_presence ?? false}
          disabled={!profile}
          onChange={(e) => void setPresenceVisible(e.target.checked)}
        />
        <span>Show contacts when I am online</span>
      </label>
      <label className="check">
        <input
          type="checkbox"
          checked={profile?.show_read_receipts ?? false}
          disabled={!profile}
          onChange={(e) => void setReceiptsVisible(e.target.checked)}
        />
        <span>Show when I have read messages</span>
      </label>
      <p className="hint">
        Both start off. Each works both ways: while yours is off, you do not see other people's either. You can also
        hide your status from one person in Contacts, under Settings.
      </p>
    </section>
  );
}

const PUSH_TEXT: Record<PushStatus, string> = {
  on: "On for this device. You are notified when Kept is not on screen.",
  off: "Off for this device.",
  blocked: isNative
    ? "Turned off for Kept in Android settings. Open Settings, Apps, Kept, Notifications, allow them, then come back."
    : "Blocked for this site in your browser. Allow notifications in the site settings, then come back.",
  unavailable: "Notifications are not set up on this server yet.",
  unsupported: isNative
    ? "This phone cannot show notifications."
    : /iPhone|iPad/.test(navigator.userAgent)
      ? "On iPhone and iPad, first add Kept to your Home Screen (Share, then Add to Home Screen) and open it from there."
      : "This browser does not support notifications.",
};

function NotificationsCard() {
  const session = useStore((s) => s.session?.token ?? null);
  const [status, setStatus] = useState<PushStatus | null>(null);
  const [busy, setBusy] = useState(false);
  // App only: may calls ring full screen on a locked phone? (Android 14+ asks.)
  const [fullScreen, setFullScreen] = useState(true);

  useEffect(() => {
    pushStatus().then(setStatus, () => setStatus("unavailable"));
    if (!isNative) return;
    const check = () => void fullScreenCallsAllowed().then(setFullScreen, () => {});
    check();
    // Coming back from Android's settings.
    document.addEventListener("visibilitychange", check);
    return () => document.removeEventListener("visibilitychange", check);
  }, []);

  async function toggle() {
    setBusy(true);
    try {
      if (status === "on") {
        await disablePush(session, true);
        toast("Notifications turned off on this device");
      } else {
        await enablePush();
        toast("Notifications turned on");
      }
    } catch (e) {
      toast(errorText(e));
    } finally {
      setStatus(await pushStatus().catch(() => "unavailable" as const));
      setBusy(false);
    }
  }

  return (
    <section className="card">
      <h3 className="section-title">Notifications</h3>
      <p className="hint">{status ? PUSH_TEXT[status] : "Checking..."}</p>
      {(status === "on" || status === "off") && (
        <div className="card-actions">
          <button className={status === "on" ? "btn" : "btn btn-primary"} disabled={busy} onClick={toggle}>
            {status === "on" ? "Turn off" : "Turn on notifications"}
          </button>
        </div>
      )}
      {isNative && status === "on" && !fullScreen && (
        <>
          <p className="hint">
            Calls ring as a notification only. Allow full-screen alerts so they ring over the lock screen, with Accept
            and Decline.
          </p>
          <div className="card-actions">
            <button className="btn btn-primary" onClick={openFullScreenSettings}>
              Allow full-screen calls
            </button>
          </div>
        </>
      )}
    </section>
  );
}

const THEMES: { id: ThemeChoice; label: string }[] = [
  { id: "system", label: "Automatic" },
  { id: "light", label: "Light" },
  { id: "dark", label: "Dark" },
];

function ThemeSummary() {
  const theme = useTheme();
  return <>{theme === "system" ? "Follows this device" : theme === "dark" ? "Dark" : "Light"}</>;
}

/** Light, dark, or following the device; kept on this device. */
function AppearanceCard() {
  const theme = useTheme();
  return (
    <section className="card">
      <h3 className="section-title">Theme</h3>
      <div className="theme-choices" role="radiogroup" aria-label="Theme">
        {THEMES.map((t) => (
          <button
            key={t.id}
            role="radio"
            aria-checked={theme === t.id}
            className="theme-choice"
            onClick={() => setTheme(t.id)}
          >
            <span className={`theme-swatch is-${t.id}`} aria-hidden="true">
              <i />
              <i />
            </span>
            {t.label}
          </button>
        ))}
      </div>
      <p className="hint">
        Automatic follows your phone or computer, switching with it. Each chat keeps its own colour either way; change
        it from the chat's menu, Colour.
      </p>
    </section>
  );
}

function SoundCard() {
  const sounds = useFeedback("sounds");
  const touch = useFeedback("touch");
  return (
    <section className="card">
      <h3 className="section-title">Sound and touch</h3>
      <label className="check">
        <input type="checkbox" checked={sounds} onChange={(e) => setFeedback("sounds", e.target.checked)} />
        <span>Soft sounds when you send, and when a message arrives in the chat you have open</span>
      </label>
      {canVibrate && (
        <label className="check">
          <input type="checkbox" checked={touch} onChange={(e) => setFeedback("touch", e.target.checked)} />
          <span>Short vibrations when you send, react, swipe or press and hold</span>
        </label>
      )}
      <p className="hint">Only on this device. Both stay silent while Calm is quiet.</p>
    </section>
  );
}
