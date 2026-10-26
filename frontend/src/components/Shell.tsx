import { type ComponentType, type PointerEvent as ReactPointerEvent, useEffect, useRef, useState } from "react";
import { Illustration } from "./EmptyState";
import { buzz } from "../feedback";
import { type Panel, setState, useStore } from "../store";
import { CallBar } from "./CallBar";
import { GroupCallView } from "./GroupCallView";
import { PictureViewer } from "./PictureViewer";
import { FreshCodesDialog } from "./RecoveryCodes";
import { LinkApproveDialog } from "./LinkApprove";
import { UpdateBanner } from "./UpdateBanner";
import { ShareDialog } from "./ShareDialog";
import { ChatsPanel } from "./ChatsPanel";
import { ChatView } from "./ChatView";
import { ContactsPanel } from "./ContactsPanel";
import { ChatIcon, FlagIcon, IdIcon, PeopleIcon } from "./Icons";
import { Logo, Wordmark } from "./Logo";
import { ProfilePanel } from "./ProfilePanel";
import { ReportsPanel } from "./ReportsPanel";

const NAV: { panel: Panel; label: string; icon: ComponentType }[] = [
  { panel: "chats", label: "Chats", icon: ChatIcon },
  { panel: "contacts", label: "Contacts", icon: PeopleIcon },
  { panel: "profile", label: "Profile", icon: IdIcon },
];
const MODERATOR_NAV = { panel: "reports" as Panel, label: "Reports", icon: FlagIcon };

export function Shell() {
  const panel = useStore((s) => s.panel);
  const current = useStore((s) => s.current);
  const online = useStore((s) => s.online);
  const requests = useStore((s) => s.contacts.incoming.length);
  const moderator = useStore((s) => s.profile?.is_admin ?? false);
  const nav = moderator ? [...NAV, MODERATOR_NAV] : NAV;
  const unread = useStore((s) => Object.values(s.convos).reduce((n, c) => n + c.unread, 0));
  const swipe = usePageSwipe(
    nav.map((n) => n.panel),
    panel,
  );

  useEffect(() => {
    document.title = unread ? `(${unread}) Kept` : "Kept";
  }, [unread]);

  return (
    <div className={`shell${current ? " has-chat" : ""}`}>
      <UpdateBanner />
      <nav className="rail" aria-label="Sections">
        <div className="rail-brand" title="Kept">
          <Logo size={30} />
          <span className="rail-name">Kept</span>
        </div>
        {nav.map(({ panel: p, label, icon: Icon }) => {
          const count = p === "contacts" ? requests : p === "chats" ? unread : 0;
          return (
            <button
              key={p}
              className="rail-btn"
              aria-current={panel === p ? "page" : undefined}
              onClick={() => setState({ panel: p, current: p === "chats" ? current : null })}
            >
              <Icon />
              <span className="rail-label">{label}</span>
              {count > 0 && <span className="count">{count > 99 ? "99+" : count}</span>}
            </button>
          );
        })}
        <div className={`rail-status${online ? " is-online" : ""}`} title={online ? "Connected" : "Reconnecting"}>
          <span className="dot" />
          <span className="rail-label">{online ? "Live" : "Offline"}</span>
        </div>
      </nav>

      <aside
        className="panel"
        onPointerDown={swipe.down}
        onPointerMove={swipe.move}
        onPointerUp={swipe.up}
        onPointerCancel={swipe.cancel}
      >
        {/* Phones: the rail is a bottom bar, so the name sits on top instead. */}
        <div className="brand-bar">
          <Wordmark size={20} />
        </div>
        <div
          key={panel}
          className={`panel-page${swipe.from ? ` from-${swipe.from}` : ""}`}
          style={swipe.dx ? { transform: `translateX(${swipe.dx}px)` } : undefined}
        >
          {panel === "chats" && <ChatsPanel />}
          {panel === "contacts" && <ContactsPanel />}
          {panel === "profile" && <ProfilePanel />}
          {panel === "reports" && moderator && <ReportsPanel />}
        </div>
      </aside>

      <main className="main">{current ? <ChatView key={current} id={current} /> : <Empty />}</main>
      <CallBar />
      <GroupCallView />
      <ShareDialog />
      <PictureViewer />
      <FreshCodesDialog />
      <LinkApproveDialog />
    </div>
  );
}

function Empty() {
  return (
    <div className="empty">
      <Illustration art="pick" size={150} />
      <p className="empty-title">Pick a chat to start talking, or add someone from Contacts.</p>
      <button className="btn" onClick={() => setState({ panel: "contacts" })}>
        Go to contacts
      </button>
    </div>
  );
}

/**
 * Phones: swipe left or right on a section (Chats, Contacts, Profile) to move
 * to the next one. A mostly vertical swipe still scrolls.
 */
function usePageSwipe(order: Panel[], panel: Panel) {
  const [dx, setDx] = useState(0);
  const [from, setFrom] = useState<"left" | "right" | null>(null);
  const start = useRef<{ x: number; y: number; id: number; sideways: boolean | null } | null>(null);
  const phone = () => window.matchMedia("(max-width: 760px)").matches;

  function down(e: ReactPointerEvent) {
    if (e.pointerType !== "touch" || !phone()) return;
    // Sliders, the crop frame and text boxes keep their own gestures.
    if ((e.target as Element).closest("input, textarea, [role=slider], .crop-frame")) return;
    start.current = { x: e.clientX, y: e.clientY, id: e.pointerId, sideways: null };
  }
  function move(e: ReactPointerEvent) {
    const s = start.current;
    if (!s || e.pointerId !== s.id) return;
    const mx = e.clientX - s.x;
    const my = e.clientY - s.y;
    if (s.sideways === null && (Math.abs(mx) > 12 || Math.abs(my) > 12)) {
      s.sideways = Math.abs(mx) > Math.abs(my) * 1.4;
    }
    if (!s.sideways) return;
    const i = order.indexOf(panel);
    // Resist at the ends, where there is nowhere to go.
    const edge = (mx > 0 && i === 0) || (mx < 0 && i === order.length - 1);
    setDx(mx * (edge ? 0.15 : 0.35));
  }
  function up(e: ReactPointerEvent) {
    const s = start.current;
    start.current = null;
    setDx(0);
    if (!s?.sideways) return;
    const mx = e.clientX - s.x;
    if (Math.abs(mx) < 70) return;
    const i = order.indexOf(panel);
    const next = order[i + (mx < 0 ? 1 : -1)];
    if (!next) return;
    buzz("tap");
    setFrom(mx < 0 ? "right" : "left");
    setState({ panel: next, current: null });
  }
  function cancel() {
    start.current = null;
    setDx(0);
  }
  return { dx, from, down, move, up, cancel };
}
