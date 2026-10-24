import { useEffect } from "react";
import { start } from "./actions";
import { AuthScreen } from "./components/AuthScreen";
import { InviteDialog } from "./components/InviteDialog";
import { PrivacyPage } from "./components/PrivacyPage";
import { Shell } from "./components/Shell";
import { Toasts } from "./components/Toasts";
import { getState, useStore } from "./store";

/** Public pages that work signed in or out. */
const publicPage = location.pathname.replace(/\/$/, "") === "/privacy" ? <PrivacyPage /> : null;

export function App() {
  return publicPage ?? <Messenger />;
}

function Messenger() {
  const signedIn = useStore((s) => s.session !== null);
  const invite = useStore((s) => s.pendingInvite);

  // A session saved from an earlier visit reconnects on load.
  useEffect(() => {
    if (getState().session) start();
  }, []);

  return (
    <>
      {signedIn ? <Shell /> : <AuthScreen />}
      {signedIn && invite && <InviteDialog code={invite} />}
      <Toasts />
    </>
  );
}
