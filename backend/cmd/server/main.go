// The Kept server, and its maintenance commands:
//
//	server                      serve on 127.0.0.1:$PORT
//	server gen-vapid            print a new key for push notifications
//	server backup-upload FILE   encrypt and upload a pg_dump, prune old backups
//	server backup-key-new       make the backup key file
//	server backup-keep NAME     copy a backup where pruning never removes it
//	server backup-list          list backups
//	server backup-download NAME|latest DEST
//	server purge-unsealed [--yes]  delete messages from before end-to-end encryption
//	server db-check             does the database's migration history match this build?
//	server fcm-check            does Google accept FCM_SERVICE_ACCOUNT?
package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/joho/godotenv"

	"kept/internal/db"
	"kept/internal/handler"
	"kept/internal/service"

	// Time zones for quiet hours, even where the system has none.
	_ "time/tzdata"
)

func main() {
	godotenv.Load()
	log := slog.New(slog.NewTextHandler(os.Stderr, nil))
	if err := run(log, os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "error:", err)
		os.Exit(1)
	}
}

func env(name string) (string, error) {
	v := os.Getenv(name)
	if v == "" {
		return "", fmt.Errorf("%s must be set (e.g. in .env)", name)
	}
	return v, nil
}

func envOr(name, fallback string) string {
	if v := os.Getenv(name); v != "" {
		return v
	}
	return fallback
}

func run(log *slog.Logger, args []string) error {
	ctx := context.Background()
	switch {
	case len(args) == 0:
		return serve(log)
	case len(args) == 1 && args[0] == "gen-vapid":
		fmt.Println("VAPID_PRIVATE_KEY=" + service.GenerateVAPIDKey())
		return nil
	case len(args) == 2 && args[0] == "backup-upload":
		return service.BackupUpload(ctx, args[1])
	case len(args) == 1 && args[0] == "backup-key-new":
		return service.NewBackupKey()
	case len(args) == 2 && args[0] == "backup-keep":
		return service.BackupKeep(ctx, args[1])
	case len(args) == 1 && args[0] == "backup-list":
		return service.BackupList(ctx)
	case len(args) == 3 && args[0] == "backup-download":
		return service.BackupDownload(ctx, args[1], args[2])
	case args[0] == "purge-unsealed" && (len(args) == 1 || len(args) == 2 && args[1] == "--yes"):
		return purgeUnsealed(ctx, len(args) == 2)
	case len(args) == 1 && args[0] == "db-check":
		url, err := env("DATABASE_URL")
		if err != nil {
			return err
		}
		verdict, err := db.CheckMigrations(ctx, url)
		if err != nil {
			return err
		}
		fmt.Println("database check:", verdict)
		return nil
	case len(args) == 1 && args[0] == "fcm-check":
		fcm, err := service.NewFCMFromEnv()
		if err != nil {
			return err
		}
		if fcm == nil {
			return errors.New("FCM_SERVICE_ACCOUNT is not set")
		}
		if err := fcm.Check(ctx); err != nil {
			return err
		}
		fmt.Println("Google accepted the service account; Android notifications can be sent.")
		return nil
	}
	return fmt.Errorf("unknown command %q (see the top of cmd/server/main.go)", strings.Join(args, " "))
}

func serve(log *slog.Logger) error {
	// Only nginx (on this machine) talks to the server; it handles HTTPS.
	// Listening on localhost keeps the plain-HTTP port off the internet.
	port, err := env("PORT")
	if err != nil {
		return err
	}
	url, err := env("DATABASE_URL")
	if err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	d, err := db.Connect(ctx, url)
	if err != nil {
		return fmt.Errorf("connecting to the database: %w", err)
	}
	defer d.Close()

	admins := service.ParseAdmins(os.Getenv("ADMIN_USERS"))
	if len(admins) == 0 {
		log.Warn("no ADMIN_USERS: nobody can review reports")
	}
	s := service.New(d, admins, log)

	if s.Storage, err = service.NewStorageFromEnv(); err != nil {
		return fmt.Errorf("attachment storage (R2_* in .env): %w", err)
	}
	if s.Storage != nil {
		log.Info("attachments enabled")
	} else {
		log.Warn("no R2_* settings: attachments are switched off")
	}
	if s.Push, err = service.NewWebPushFromEnv(); err != nil {
		return fmt.Errorf("push notifications (VAPID_* in .env): %w", err)
	}
	if s.Push != nil {
		log.Info("push notifications enabled")
	} else {
		log.Warn("no VAPID_PRIVATE_KEY: push notifications are switched off")
	}
	s.Ice = service.IceFromEnv()
	if s.Ice.HasTurn() {
		log.Info("voice calls: STUN and TURN configured")
	} else {
		log.Warn("voice calls: no TURN_URLS/TURN_SECRET, so calls on strict networks may not connect")
	}
	if s.FCM, err = service.NewFCMFromEnv(); err != nil {
		return fmt.Errorf("Android notifications (FCM_SERVICE_ACCOUNT in .env): %w", err)
	}
	if s.FCM != nil {
		log.Info("Android app notifications enabled")
	} else {
		log.Warn("no FCM_SERVICE_ACCOUNT: the Android app gets no notifications")
	}

	s.StartMaintenance(ctx)
	api := handler.New(s, envOr("WEB_DIR", "frontend/dist"), envOr("DOWNLOADS_DIR", "downloads"))
	server := &http.Server{
		Addr:              "127.0.0.1:" + port,
		Handler:           api.Router(),
		ReadHeaderTimeout: 10 * time.Second,
	}
	go func() {
		<-ctx.Done()
		shutdown, done := context.WithTimeout(context.Background(), 10*time.Second)
		defer done()
		server.Shutdown(shutdown)
	}()
	log.Info("listening on " + server.Addr)
	if err := server.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

// purgeUnsealed: after switching to end-to-end encryption, deletes every
// message stored readable (from before), with their files. Asks first unless yes.
func purgeUnsealed(ctx context.Context, yes bool) error {
	url, err := env("DATABASE_URL")
	if err != nil {
		return err
	}
	d, err := db.Connect(ctx, url)
	if err != nil {
		return err
	}
	defer d.Close()
	if !yes {
		fmt.Print("This deletes every message sent before end-to-end encryption, and their files, for good.\n" +
			"Type the word delete to continue: ")
		answer, _ := bufio.NewReader(os.Stdin).ReadString('\n')
		if strings.TrimSpace(answer) != "delete" {
			fmt.Println("Cancelled.")
			return nil
		}
	}
	messages, files, err := d.PurgeUnsealed(ctx)
	if err != nil {
		return err
	}
	removed := 0
	storage, err := service.NewStorageFromEnv()
	if err != nil {
		return err
	}
	if storage != nil {
		for _, f := range files {
			storage.Delete(ctx, f.ObjectKey)
			if f.HasThumb {
				storage.Delete(ctx, service.ThumbKey(f.ObjectKey))
			}
			removed++
		}
	}
	fmt.Printf("Deleted %d readable messages and %d of their files.\n", messages, removed)
	return nil
}
