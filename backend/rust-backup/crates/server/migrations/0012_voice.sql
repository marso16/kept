-- Voice messages are audio attachments with a length and a small waveform
-- (one byte per bar, 0 to 255), measured by the recording browser.
ALTER TABLE attachments
    ADD COLUMN duration_ms INT CHECK (duration_ms > 0),
    ADD COLUMN waveform    BYTEA;
