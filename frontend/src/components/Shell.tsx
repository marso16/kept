import { type ComponentType, useEffect } from "react";
import { type Panel, setState, useStore } from "../store";
import { CallBar } from "./CallBar";
import { GroupCallView } from "./GroupCallView";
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

      <aside className="panel">
        {/* Phones: the rail is a bottom bar, so the name sits on top instead. */}
        <div className="brand-bar">
          <Wordmark size={20} />
        </div>
        {panel === "chats" && <ChatsPanel />}
        {panel === "contacts" && <ContactsPanel />}
        {panel === "profile" && <ProfilePanel />}
        {panel === "reports" && moderator && <ReportsPanel />}
      </aside>

      <main className="main">{current ? <ChatView key={current} id={current} /> : <Empty />}</main>
      <CallBar />
      <GroupCallView />
      <ShareDialog />
    </div>
  );
}

function Empty() {
  return (
    <div className="empty">
      <p className="eyebrow">No conversation open</p>
      <p className="empty-title">Pick a chat, or add someone from Contacts.</p>
      <button className="btn" onClick={() => setState({ panel: "contacts" })}>
        Go to contacts
      </button>
    </div>
  );
}
