package db

import (
	"context"

	"github.com/jackc/pgx/v5"
)

// AppTarget is an Android app device and the key its notifications are encrypted with.
type AppTarget struct {
	UserID int64
	Token  string
	Key    []byte
}

type PushTarget struct {
	UserID   int64
	Endpoint string
	P256dh   string
	Auth     string
}

// SavePush: a browser re-subscribing (or a new user on the same browser)
// replaces the old entry for that endpoint. Tied to the device's session, so
// signing that device out also stops its notifications.
func (d *DB) SavePush(ctx context.Context, userID int64, sessionHash, endpoint, p256dh, auth string) error {
	_, err := d.pool.Exec(ctx,
		`INSERT INTO push_subscriptions (user_id, session_hash, endpoint, p256dh, auth)
		 VALUES ($1, $2, $3, $4, $5)
		 ON CONFLICT (endpoint) DO UPDATE
		 SET user_id = EXCLUDED.user_id, session_hash = EXCLUDED.session_hash,
		     p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth, created_at = now()`,
		userID, sessionHash, endpoint, p256dh, auth)
	return err
}

func (d *DB) DeletePush(ctx context.Context, userID int64, endpoint string) error {
	_, err := d.pool.Exec(ctx, "DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2", userID, endpoint)
	return err
}

func (d *DB) ForgetPushEndpoint(ctx context.Context, endpoint string) error {
	_, err := d.pool.Exec(ctx, "DELETE FROM push_subscriptions WHERE endpoint = $1", endpoint)
	return err
}

func (d *DB) PushTargets(ctx context.Context, userIDs []int64) ([]PushTarget, error) {
	return queryAll(ctx, d.pool, func(r pgx.Rows) (PushTarget, error) {
		var t PushTarget
		err := r.Scan(&t.UserID, &t.Endpoint, &t.P256dh, &t.Auth)
		return t, err
	}, "SELECT user_id, endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ANY($1)", userIDs)
}

// SaveAppDevice: an app device registering (again, or for another account)
// replaces the old entry for its token.
func (d *DB) SaveAppDevice(ctx context.Context, userID int64, sessionHash, token string, key []byte) error {
	_, err := d.pool.Exec(ctx,
		`INSERT INTO app_push_devices (user_id, session_hash, token, key)
		 VALUES ($1, $2, $3, $4)
		 ON CONFLICT (token) DO UPDATE
		 SET user_id = EXCLUDED.user_id, session_hash = EXCLUDED.session_hash,
		     key = EXCLUDED.key, created_at = now()`,
		userID, sessionHash, token, key)
	return err
}

func (d *DB) DeleteAppDevice(ctx context.Context, userID int64, token string) error {
	_, err := d.pool.Exec(ctx, "DELETE FROM app_push_devices WHERE user_id = $1 AND token = $2", userID, token)
	return err
}

func (d *DB) ForgetAppToken(ctx context.Context, token string) error {
	_, err := d.pool.Exec(ctx, "DELETE FROM app_push_devices WHERE token = $1", token)
	return err
}

func (d *DB) AppTargets(ctx context.Context, userIDs []int64) ([]AppTarget, error) {
	return queryAll(ctx, d.pool, func(r pgx.Rows) (AppTarget, error) {
		var t AppTarget
		err := r.Scan(&t.UserID, &t.Token, &t.Key)
		return t, err
	}, "SELECT user_id, token, key FROM app_push_devices WHERE user_id = ANY($1)", userIDs)
}

// ConversationTitle: a group's name; nil for direct chats.
func (d *DB) ConversationTitle(ctx context.Context, id int64) (*string, error) {
	var t *string
	err := d.pool.QueryRow(ctx, "SELECT title FROM conversations WHERE id = $1", id).Scan(&t)
	if err == pgx.ErrNoRows {
		return nil, nil
	}
	return t, err
}
