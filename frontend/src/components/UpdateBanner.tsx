import { useEffect, useState } from "react";
import { ANDROID_APK } from "../android";
import { SERVER, appVersion, isNative, openOutside } from "../platform";

interface Published {
  version_code: number;
  version_name: string;
}

/** Inside the Android app: a newer version is published, with a way to get it. */
export function UpdateBanner() {
  const [update, setUpdate] = useState<Published | null>(null);
  const [hidden, setHidden] = useState(false);

  useEffect(() => {
    if (!isNative) return;
    let live = true;
    const check = async () => {
      try {
        const [mine, res] = await Promise.all([appVersion(), fetch(`${SERVER}/download/version.json`)]);
        if (!mine || !res.ok) return;
        const published = (await res.json()) as Published;
        if (live && published.version_code > mine.code) setUpdate(published);
      } catch {
        // Offline or not published yet; try again later.
      }
    };
    void check();
    const timer = setInterval(check, 6 * 3600 * 1000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, []);

  if (!update || hidden) return null;
  return (
    <div className="update-banner" role="status">
      <span>Kept {update.version_name} is ready.</span>
      <button className="btn btn-small btn-primary" onClick={() => openOutside(ANDROID_APK)}>
        Update
      </button>
      <button className="btn btn-quiet btn-small" onClick={() => setHidden(true)}>
        Later
      </button>
    </div>
  );
}
