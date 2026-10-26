-- A location carried by a message: sent once, or shared live until a time.
-- Coordinates in millionths of a degree (about 11 cm).
CREATE TABLE message_locations (
    message_id BIGINT      PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    lat_e6     INTEGER     NOT NULL CHECK (lat_e6 BETWEEN -90000000 AND 90000000),
    lon_e6     INTEGER     NOT NULL CHECK (lon_e6 BETWEEN -180000000 AND 180000000),
    accuracy_m INTEGER     CHECK (accuracy_m >= 0),
    live_until TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
