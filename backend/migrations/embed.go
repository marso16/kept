// Package migrations holds the database's schema changes, applied in order
// by internal/db. Never edit one that has run: add a new file instead.
package migrations

import "embed"

//go:embed *.sql
var Files embed.FS
