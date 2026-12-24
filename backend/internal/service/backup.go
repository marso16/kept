package service

// Database backups in the same private R2 bucket as the files, under
// backups/. The dump itself is made with pg_dump (custom format); these
// commands upload, list, fetch and prune.
//
// Kept: the newest backup of each of the last 7 days that have one, plus the
// newest of each of the 4 weeks before them. Backups saved with backup-keep
// (under backups/saved/) are never pruned.
//
// Backups are encrypted (AES-256-GCM) before they leave the server, with a
// key in a file outside the project (BACKUP_KEY_FILE, default
// ~/.kept-backup.key). Same format as the Rust server, so old backups open.

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

const (
	backupPrefix = "backups/"
	keepDaily    = 7
	keepWeekly   = 4
	backupNonce  = 12
	backupTag    = 16
)

// Starts every encrypted backup; then the nonce, the data and the tag.
var backupMagic = []byte("KEPTENC1")

func backupKeyPath() string {
	if p := os.Getenv("BACKUP_KEY_FILE"); p != "" {
		return p
	}
	return filepath.Join(os.Getenv("HOME"), ".kept-backup.key")
}

// loadBackupKey: the key file holds 64 hex characters.
func loadBackupKey() ([]byte, error) {
	path := backupKeyPath()
	text, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("no backup key at %s (make one with: server backup-key-new)", path)
	}
	key, err := hex.DecodeString(strings.TrimSpace(string(text)))
	if err != nil || len(key) != 32 {
		return nil, fmt.Errorf("%s is not a backup key", path)
	}
	return key, nil
}

// NewBackupKey makes the key file, readable only by this user. Never replaces
// one: the old backups would become unreadable. The key itself is not printed.
func NewBackupKey() error {
	path := backupKeyPath()
	key := make([]byte, 32)
	rand.Read(key)
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return fmt.Errorf("%s already exists or cannot be made", path)
	}
	if _, err := fmt.Fprintln(f, hex.EncodeToString(key)); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	fmt.Println("made", path)
	fmt.Println("Keep a copy of this file somewhere safe off this server (a password manager).")
	fmt.Println("Without it, the backups cannot be restored.")
	return nil
}

func backupAEAD(key []byte) (cipher.AEAD, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

func sealBackup(key, plain []byte) ([]byte, error) {
	aead, err := backupAEAD(key)
	if err != nil {
		return nil, err
	}
	nonce := make([]byte, backupNonce)
	rand.Read(nonce)
	out := append(append([]byte{}, backupMagic...), nonce...)
	// Seal appends data then tag, the same layout as the Rust server.
	return aead.Seal(out, nonce, plain, backupMagic), nil
}

// openBackup: encrypted backups are decrypted; older plain dumps pass through unchanged.
func openBackup(key func() ([]byte, error), data []byte) ([]byte, error) {
	rest, ok := bytes.CutPrefix(data, backupMagic)
	if !ok {
		return data, nil
	}
	if len(rest) < backupNonce+backupTag {
		return nil, errors.New("the backup is cut short")
	}
	k, err := key()
	if err != nil {
		return nil, err
	}
	aead, err := backupAEAD(k)
	if err != nil {
		return nil, err
	}
	plain, err := aead.Open(nil, rest[:backupNonce], rest[backupNonce:], backupMagic)
	if err != nil {
		return nil, errors.New("could not decrypt the backup: wrong key, or the file was changed")
	}
	return plain, nil
}

func backupStorage() (*Storage, error) {
	s, err := NewStorageFromEnv()
	if err != nil {
		return nil, err
	}
	if s == nil {
		return nil, errors.New("backups go to R2: set the R2_* values in .env")
	}
	return s, nil
}

// backupDate: "backups/kept-2026-10-25T0330Z.dump" -> its date.
func backupDate(key string) (time.Time, bool) {
	name, ok := strings.CutPrefix(key, backupPrefix+"kept-")
	if !ok || len(name) < 10 {
		return time.Time{}, false
	}
	d, err := time.Parse("2006-01-02", name[:10])
	return d, err == nil
}

// toPrune: which keys to delete under the retention rule. Keys sort by time,
// since the timestamp is in the name.
func toPrune(keys []string) []string {
	type dated struct {
		key  string
		date time.Time
	}
	var all []dated
	for _, k := range keys {
		if d, ok := backupDate(k); ok {
			all = append(all, dated{k, d})
		}
	}
	sort.Slice(all, func(i, j int) bool { return all[i].key > all[j].key })
	days := map[time.Time]bool{}
	weeks := map[[2]int]bool{}
	var prune []string
	for _, b := range all {
		// Newest first: the first backup seen for a day is that day's newest.
		if len(days) < keepDaily {
			if !days[b.date] {
				days[b.date] = true
				continue
			}
			prune = append(prune, b.key)
			continue
		}
		if days[b.date] {
			prune = append(prune, b.key)
			continue
		}
		y, w := b.date.ISOWeek()
		week := [2]int{y, w}
		if len(weeks) < keepWeekly && !weeks[week] {
			weeks[week] = true
			continue
		}
		prune = append(prune, b.key)
	}
	return prune
}

// BackupKeep copies backup name to backups/saved/ (encrypted), where pruning
// never removes it; for a backup worth keeping, such as one from before an incident.
func BackupKeep(ctx context.Context, name string) error {
	st, err := backupStorage()
	if err != nil {
		return err
	}
	name = strings.TrimPrefix(name, backupPrefix)
	data, err := st.Get(ctx, backupPrefix+name)
	if err != nil {
		return err
	}
	plain, err := openBackup(loadBackupKey, data)
	if err != nil {
		return err
	}
	key, err := loadBackupKey()
	if err != nil {
		return err
	}
	sealed, err := sealBackup(key, plain)
	if err != nil {
		return err
	}
	base := strings.TrimSuffix(strings.TrimSuffix(name, ".enc"), ".dump")
	dest := backupPrefix + "saved/" + base + ".dump.enc"
	if err := st.Put(ctx, dest, sealed, "application/octet-stream"); err != nil {
		return err
	}
	fmt.Printf("saved %s; it is never pruned (delete it in the R2 dashboard when no longer needed)\n", dest)
	return nil
}

// BackupUpload uploads a pg_dump file, then prunes old backups.
func BackupUpload(ctx context.Context, path string) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return fmt.Errorf("reading %s: %w", path, err)
	}
	// pg_dump's custom format starts with "PGDMP"; refuse anything else (an empty or failed dump).
	if !bytes.HasPrefix(data, []byte("PGDMP")) {
		return fmt.Errorf("%s is not a pg_dump file; not uploading it", path)
	}
	key, err := loadBackupKey()
	if err != nil {
		return err
	}
	sealed, err := sealBackup(key, data)
	if err != nil {
		return err
	}
	st, err := backupStorage()
	if err != nil {
		return err
	}
	dest := backupPrefix + "kept-" + time.Now().UTC().Format("2006-01-02T1504Z") + ".dump.enc"
	if err := st.Put(ctx, dest, sealed, "application/octet-stream"); err != nil {
		return err
	}
	fmt.Printf("uploaded %s, encrypted (%d KB)\n", dest, len(sealed)/1024)
	objects, err := st.List(ctx, backupPrefix)
	if err != nil {
		return err
	}
	keys := make([]string, len(objects))
	for i, o := range objects {
		keys[i] = o.Key
	}
	for _, old := range toPrune(keys) {
		if err := st.Delete(ctx, old); err != nil {
			return err
		}
		fmt.Println("removed old", old)
	}
	return nil
}

func BackupList(ctx context.Context) error {
	st, err := backupStorage()
	if err != nil {
		return err
	}
	objects, err := st.List(ctx, backupPrefix)
	if err != nil {
		return err
	}
	sort.Slice(objects, func(i, j int) bool { return objects[i].Key < objects[j].Key })
	if len(objects) == 0 {
		fmt.Println("no backups yet")
	}
	for _, o := range objects {
		fmt.Printf("%-44s %8d KB\n", strings.TrimPrefix(o.Key, backupPrefix), o.Size/1024)
	}
	return nil
}

// BackupDownload saves backup name (as BackupList prints it, or "latest") to dest.
func BackupDownload(ctx context.Context, name, dest string) error {
	st, err := backupStorage()
	if err != nil {
		return err
	}
	var key string
	if name == "latest" {
		objects, err := st.List(ctx, backupPrefix)
		if err != nil {
			return err
		}
		for _, o := range objects {
			if _, ok := backupDate(o.Key); ok && o.Key > key {
				key = o.Key
			}
		}
		if key == "" {
			return errors.New("no backups yet")
		}
	} else {
		key = backupPrefix + strings.TrimPrefix(name, backupPrefix)
	}
	data, err := st.Get(ctx, key)
	if err != nil {
		return err
	}
	plain, err := openBackup(loadBackupKey, data)
	if err != nil {
		return err
	}
	if err := os.WriteFile(dest, plain, 0o600); err != nil {
		return fmt.Errorf("writing %s: %w", dest, err)
	}
	fmt.Printf("saved %s to %s (%d KB)\n", key, dest, len(plain)/1024)
	return nil
}
