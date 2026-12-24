// Package db is every query Kept makes. Times go over the wire as Unix
// milliseconds, so queries convert them in SQL.
package db

import (
	"context"
	"crypto/rand"
	"crypto/sha512"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"net/url"
	"os"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"kept/migrations"
)

type User struct {
	ID       int64
	Username string
}

type DB struct {
	pool *pgxpool.Pool
}

// Connect opens the pool and applies pending migrations.
func Connect(ctx context.Context, url string) (*DB, error) {
	cfg, err := pgxpool.ParseConfig(url)
	if err != nil {
		return nil, err
	}
	cfg.MaxConns = 10
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, err
	}
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		return nil, err
	}
	if err := Migrate(ctx, pool); err != nil {
		pool.Close()
		return nil, err
	}
	return &DB{pool: pool}, nil
}

func (d *DB) Close() { d.pool.Close() }

// Ping is for /api/health: the database answers.
func (d *DB) Ping(ctx context.Context) bool {
	_, err := d.pool.Exec(ctx, "SELECT 1")
	return err == nil
}

func NowMillis() int64 { return time.Now().UnixMilli() }

// ---------- migrations ----------
//
// The history table, checksums and descriptions are the ones sqlx (the Rust
// server's library) wrote, so databases it set up carry on unchanged.

type migration struct {
	version     int64
	description string
	sql         string
	checksum    []byte
}

func loadMigrations() ([]migration, error) {
	entries, err := fs.ReadDir(migrations.Files, ".")
	if err != nil {
		return nil, err
	}
	var out []migration
	for _, e := range entries {
		name := e.Name()
		if !strings.HasSuffix(name, ".sql") {
			continue
		}
		prefix, rest, ok := strings.Cut(strings.TrimSuffix(name, ".sql"), "_")
		if !ok {
			return nil, fmt.Errorf("migration %s: name must be <version>_<description>.sql", name)
		}
		version, err := strconv.ParseInt(prefix, 10, 64)
		if err != nil {
			return nil, fmt.Errorf("migration %s: %w", name, err)
		}
		body, err := fs.ReadFile(migrations.Files, name)
		if err != nil {
			return nil, err
		}
		sum := sha512.Sum384(body)
		out = append(out, migration{
			version:     version,
			description: strings.ReplaceAll(rest, "_", " "),
			sql:         string(body),
			checksum:    sum[:],
		})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].version < out[j].version })
	return out, nil
}

const historyTable = `CREATE TABLE IF NOT EXISTS _sqlx_migrations (
    version BIGINT PRIMARY KEY,
    description TEXT NOT NULL,
    installed_on TIMESTAMPTZ NOT NULL DEFAULT now(),
    success BOOLEAN NOT NULL,
    checksum BYTEA NOT NULL,
    execution_time BIGINT NOT NULL
)`

// Migrate applies every migration not yet in the history, each in its own
// transaction, holding a lock so two servers never migrate at once.
func Migrate(ctx context.Context, pool *pgxpool.Pool) error {
	all, err := loadMigrations()
	if err != nil {
		return err
	}
	conn, err := pool.Acquire(ctx)
	if err != nil {
		return err
	}
	defer conn.Release()
	const lockKey = 0x4b657074 // "Kept"
	if _, err := conn.Exec(ctx, "SELECT pg_advisory_lock($1)", int64(lockKey)); err != nil {
		return err
	}
	defer conn.Exec(context.WithoutCancel(ctx), "SELECT pg_advisory_unlock($1)", int64(lockKey))
	if _, err := conn.Exec(ctx, historyTable); err != nil {
		return err
	}
	applied := map[int64][]byte{}
	rows, err := conn.Query(ctx, "SELECT version, checksum, success FROM _sqlx_migrations ORDER BY version")
	if err != nil {
		return err
	}
	for rows.Next() {
		var v int64
		var sum []byte
		var ok bool
		if err := rows.Scan(&v, &sum, &ok); err != nil {
			rows.Close()
			return err
		}
		if !ok {
			rows.Close()
			return fmt.Errorf("migration %d is partially applied; fix it by hand", v)
		}
		applied[v] = sum
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	for _, m := range all {
		if sum, done := applied[m.version]; done {
			if !equalBytes(sum, m.checksum) {
				return fmt.Errorf("migration %d was previously applied but has been modified", m.version)
			}
			continue
		}
		start := time.Now()
		tx, err := conn.Begin(ctx)
		if err != nil {
			return err
		}
		// The simple protocol runs a file of several statements at once.
		if _, err := tx.Conn().PgConn().Exec(ctx, m.sql).ReadAll(); err != nil {
			tx.Rollback(ctx)
			return fmt.Errorf("migration %d (%s): %w", m.version, m.description, err)
		}
		if _, err := tx.Exec(ctx,
			`INSERT INTO _sqlx_migrations (version, description, success, checksum, execution_time)
			 VALUES ($1, $2, TRUE, $3, $4)`,
			m.version, m.description, m.checksum, time.Since(start).Nanoseconds()); err != nil {
			tx.Rollback(ctx)
			return err
		}
		if err := tx.Commit(ctx); err != nil {
			return err
		}
	}
	return nil
}

func equalBytes(a, b []byte) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// CheckMigrations is for before a deploy: does the database's migration
// history match this build? It changes nothing and returns a short report,
// or an error saying why deploying now would fail or do harm.
func CheckMigrations(ctx context.Context, url string) (string, error) {
	conn, err := pgx.Connect(ctx, url)
	if err != nil {
		return "", err
	}
	defer conn.Close(ctx)
	all, err := loadMigrations()
	if err != nil {
		return "", err
	}
	var hasUsers, hasHistory bool
	if err := conn.QueryRow(ctx, "SELECT to_regclass('public.users') IS NOT NULL").Scan(&hasUsers); err != nil {
		return "", err
	}
	if err := conn.QueryRow(ctx, "SELECT to_regclass('public._sqlx_migrations') IS NOT NULL").Scan(&hasHistory); err != nil {
		return "", err
	}
	type row struct {
		version int64
		sum     []byte
		ok      bool
	}
	var applied []row
	if hasHistory {
		rows, err := conn.Query(ctx, "SELECT version, checksum, success FROM _sqlx_migrations ORDER BY version")
		if err != nil {
			return "", err
		}
		for rows.Next() {
			var r row
			if err := rows.Scan(&r.version, &r.sum, &r.ok); err != nil {
				rows.Close()
				return "", err
			}
			applied = append(applied, r)
		}
		rows.Close()
	}
	if len(applied) == 0 {
		if hasUsers {
			return "", errors.New("the database has Kept's tables but no migration history: it was emptied or " +
				"restored without it. Deploying would fail; do not deploy until this is fixed")
		}
		return fmt.Sprintf("empty database: all %d migrations will run", len(all)), nil
	}
	byVersion := map[int64]migration{}
	for _, m := range all {
		byVersion[m.version] = m
	}
	done := map[int64]bool{}
	for _, r := range applied {
		m, ok := byVersion[r.version]
		if !ok {
			return "", fmt.Errorf("migration %d is in the database but not in this build (an older build?)", r.version)
		}
		if !r.ok {
			return "", fmt.Errorf("migration %d is marked as failed in the database", r.version)
		}
		if !equalBytes(m.checksum, r.sum) {
			return "", fmt.Errorf("migration %d was changed after it was applied (%s)", r.version, m.description)
		}
		done[r.version] = true
	}
	var pending []string
	for _, m := range all {
		if !done[m.version] {
			pending = append(pending, fmt.Sprintf("%d %s", m.version, m.description))
		}
	}
	var users int64
	if err := conn.QueryRow(ctx, "SELECT count(*) FROM users").Scan(&users); err != nil {
		return "", err
	}
	extra := ""
	if len(pending) > 0 {
		extra = " (" + strings.Join(pending, ", ") + ")"
	}
	return fmt.Sprintf("%d migrations applied, %d to run%s; %d accounts", len(applied), len(pending), extra, users), nil
}

// ---------- helpers ----------

// IsUniqueViolation reports a unique constraint error.
func IsUniqueViolation(err error) bool {
	var pg *pgconn.PgError
	return errors.As(err, &pg) && pg.Code == "23505"
}

// optional turns "no rows" into a nil pointer.
func optional[T any](v T, err error) (*T, error) {
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &v, nil
}

// querier is the pool or a transaction.
type querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
}

// queryAll runs sql and scans every row with scan (an empty list, never nil).
func queryAll[T any](ctx context.Context, q querier, scan func(pgx.Rows) (T, error), sql string, args ...any) ([]T, error) {
	rows, err := q.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []T{}
	for rows.Next() {
		v, err := scan(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, rows.Err()
}

func scanUser(r pgx.Rows) (User, error) {
	var u User
	err := r.Scan(&u.ID, &u.Username)
	return u, err
}

func (d *DB) userQuery(ctx context.Context, sql string, args ...any) (*User, error) {
	var u User
	err := d.pool.QueryRow(ctx, sql, args...).Scan(&u.ID, &u.Username)
	return optional(u, err)
}

// ---------- tests ----------

// NewTestDB makes a fresh, migrated database for one test and drops it
// afterwards. It connects with TEST_DATABASE_URL (or DATABASE_URL) only to
// create and drop its own kept_test_* database. Tests are skipped without one.
func NewTestDB(t testing.TB) *DB {
	t.Helper()
	admin := os.Getenv("TEST_DATABASE_URL")
	if admin == "" {
		admin = os.Getenv("DATABASE_URL")
	}
	if admin == "" {
		t.Skip("set TEST_DATABASE_URL (a Postgres the tests may create databases on)")
	}
	ctx := context.Background()
	buf := make([]byte, 6)
	rand.Read(buf)
	name := "kept_test_" + hex.EncodeToString(buf)
	conn, err := pgx.Connect(ctx, admin)
	if err != nil {
		t.Fatalf("connecting for tests: %v", err)
	}
	defer conn.Close(ctx)
	if _, err := conn.Exec(ctx, "CREATE DATABASE "+name); err != nil {
		t.Fatalf("creating %s: %v", name, err)
	}
	u, err := url.Parse(admin)
	if err != nil {
		t.Fatal(err)
	}
	u.Path = "/" + name
	db, err := Connect(ctx, u.String())
	if err != nil {
		t.Fatalf("migrating %s: %v", name, err)
	}
	t.Cleanup(func() {
		db.Close()
		c, err := pgx.Connect(context.Background(), admin)
		if err != nil {
			return
		}
		defer c.Close(context.Background())
		c.Exec(context.Background(), "DROP DATABASE IF EXISTS "+name+" WITH (FORCE)")
	})
	return db
}

// TestUser makes an account for tests.
func TestUser(t testing.TB, d *DB, name string) User {
	t.Helper()
	u, err := d.CreateUser(context.Background(), name, "hash", 1234, "code-"+name)
	if err != nil || u == nil {
		t.Fatalf("creating user %s: %v", name, err)
	}
	return *u
}
