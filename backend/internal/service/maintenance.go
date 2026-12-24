package service

import (
	"context"
	"time"
)

// Uploads not sent in a message within this many hours are deleted.
const unsentUploadHours = 24

// every runs job every interval until ctx ends.
func every(ctx context.Context, interval time.Duration, job func(context.Context)) {
	go func() {
		tick := time.NewTicker(interval)
		defer tick.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-tick.C:
				job(ctx)
			}
		}
	}()
}

// StartMaintenance runs the housekeeping in the background.
func (s *Service) StartMaintenance(ctx context.Context) {
	// Every minute: summaries for anyone whose quiet time just ended.
	every(ctx, time.Minute, s.SendSummaries)
	// Every few seconds: scheduled messages whose time has come go out.
	every(ctx, 15*time.Second, func(ctx context.Context) {
		if err := s.SweepScheduled(ctx); err != nil {
			s.Log.Warn("sending scheduled messages", "err", err)
		}
	})
	// Every few minutes: messages whose time is up fade.
	every(ctx, 5*time.Minute, func(ctx context.Context) {
		if err := s.SweepFaded(ctx); err != nil {
			s.Log.Warn("fading messages", "err", err)
		}
	})
	every(ctx, time.Hour, s.hourly)
}

func (s *Service) hourly(ctx context.Context) {
	// Expired sessions take their push subscriptions with them.
	if _, err := s.DB.DeleteExpiredSessions(ctx); err != nil {
		s.Log.Warn("removing expired sessions", "err", err)
	}
	if err := s.SweepChatsWithoutContact(ctx); err != nil {
		s.Log.Warn("removing chats between people who are no longer contacts", "err", err)
	}
	if _, err := s.DB.DeleteDeadInvites(ctx); err != nil {
		s.Log.Warn("removing old invite links", "err", err)
	}
	if s.Storage != nil {
		files, err := s.DB.TakeStaleUploads(ctx, unsentUploadHours)
		if err != nil {
			s.Log.Warn("cleaning unsent uploads", "err", err)
		} else {
			s.DeleteFiles(files)
		}
	}
}
