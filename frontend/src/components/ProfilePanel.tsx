import { useEffect, useState } from "react";
import { copy, errorText, newHandle, newInvite, setPresenceVisible, setReceiptsVisible, signOut, toast } from "../actions";
import { type PushStatus, disablePush, enablePush, pushStatus } from "../push";
import { useStore } from "../store";
import { AccountCard } from "./AccountCard";
import { CalmCard } from "./CalmCard";
import { Avatar } from "./Avatar";
import { ConfirmButton } from "./ConfirmButton";

export function ProfilePanel() {
  const profile = useStore((s) => s.profile);
  const username = useStore((s) => s.session?.username ?? "");
  const link = profile ? `${location.origin}/add/${profile.invite_code}` : "";

  return (
    <>
      <header className="panel-head">
        <p className="eyebrow">You</p>
        <h2>Profile</h2>
      </header>

      <div className="list-scroll">
        <div className="me">
          <Avatar name={username} size={48} />
          <div>
            <p className="me-name">{username}</p>
            <p className="hint">Only people you accept can message you.</p>
          </div>
        </div>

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
            <ConfirmButton
              label="New number"
              confirmLabel="Replace number?"
              onConfirm={newHandle}
            />
          </div>
        </section>

        <section className="card">
          <h3 className="section-title">Invite link</h3>
          <p className="mono-line">{link || "..."}</p>
          <p className="hint">
            Anyone who opens this link becomes your contact right away, no request needed. Replace it if it spreads
            too far.
          </p>
          <div className="card-actions">
            <button className="btn" disabled={!link} onClick={() => copy(link, "Link")}>
              Copy link
            </button>
            <ConfirmButton label="Replace link" confirmLabel="Old link stops working" onConfirm={newInvite} />
          </div>
        </section>

        <NotificationsCard />

        <CalmCard />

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
            Both start off. Each works both ways: while yours is off, you do not see other people's either.
          </p>
        </section>

        <AccountCard />

        <button className="btn btn-quiet btn-block signout" onClick={() => signOut()}>
          Sign out
        </button>
      </div>
    </>
  );
}

const PUSH_TEXT: Record<PushStatus, string> = {
  on: "On for this device. You are notified when Kept is not on screen.",
  off: "Off for this device.",
  blocked: "Blocked for this site in your browser. Allow notifications in the site settings, then come back.",
  unavailable: "Notifications are not set up on this server yet.",
  unsupported: /iPhone|iPad/.test(navigator.userAgent)
    ? "On iPhone and iPad, first add Kept to your Home Screen (Share, then Add to Home Screen) and open it from there."
    : "This browser does not support notifications.",
};

function NotificationsCard() {
  const session = useStore((s) => s.session?.token ?? null);
  const [status, setStatus] = useState<PushStatus | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    pushStatus().then(setStatus, () => setStatus("unavailable"));
  }, []);

  async function toggle() {
    setBusy(true);
    try {
      if (status === "on") {
        await disablePush(session);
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
    </section>
  );
}
