-- Signed-in devices you can recognise: what each session is ("Chrome on
-- Windows", "Kept app on Android") and when it was last used.
ALTER TABLE sessions ADD COLUMN label TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN last_seen TIMESTAMPTZ NOT NULL DEFAULT now();
