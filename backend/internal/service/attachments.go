package service

import (
	"context"
	"fmt"
	"io"
	"time"

	"kept/internal/db"
	"kept/internal/proto"
)

// Uploading and serving files. Every file belongs to a conversation, and
// only its members can fetch it; the bucket itself stays private. Files are
// encrypted on the device, so the server stores them as they came: no name,
// type or preview can be read from them; those travel sealed in the message.

const uploadsPerHour = 200

func (s *Service) storage() (*Storage, error) {
	if s.Storage == nil {
		return nil, Unavailable("attachments are not set up on this server")
	}
	return s.Storage, nil
}

// checkVoice: a voice message needs a sensible length and waveform.
func checkVoice(v proto.Voice) error {
	if v.DurationMs < 1 || v.DurationMs > proto.MaxVoiceMs {
		return BadRequest("a voice message can be at most %d minutes", proto.MaxVoiceMs/60_000)
	}
	if len(v.Waveform) > proto.MaxWaveformBars {
		return BadRequest("the waveform is too long")
	}
	return nil
}

// Upload stores a file encrypted on the device. encrypted must be true:
// older apps that send readable files are told to update.
func (s *Service) Upload(ctx context.Context, me db.User, conversationID int64, encrypted bool, voice *proto.Voice, data []byte) (proto.Attachment, error) {
	store, err := s.storage()
	if err != nil {
		return proto.Attachment{}, err
	}
	if len(data) == 0 {
		return proto.Attachment{}, BadRequest("the file is empty")
	}
	if len(data) > proto.MaxAttachmentBytes {
		return proto.Attachment{}, BadRequest("files can be at most %d MB", proto.MaxAttachmentBytes/(1024*1024))
	}
	if !s.Limiter.Hit("upload:"+itoa(me.ID), uploadsPerHour, time.Hour) {
		return proto.Attachment{}, ErrTooManyRequests
	}
	if _, err := s.CanWrite(ctx, me, conversationID); err != nil {
		return proto.Attachment{}, err
	}
	if !encrypted {
		return proto.Attachment{}, BadRequest("Kept now encrypts every file end to end. Update Kept (or reload the page) to send files.")
	}
	if voice != nil {
		if err := checkVoice(*voice); err != nil {
			return proto.Attachment{}, err
		}
	}
	key := fmt.Sprintf("%d/%s", conversationID, NewToken())
	const mime = "application/octet-stream"
	if err := store.Put(ctx, key, data, mime); err != nil {
		return proto.Attachment{}, err
	}
	a, err := s.DB.InsertAttachment(ctx, db.NewAttachment{
		ConversationID: conversationID, UploaderID: me.ID, ObjectKey: key, FileName: "encrypted",
		Mime: mime, SizeBytes: int64(len(data)), Voice: voice,
	})
	if err != nil {
		s.DeleteFiles([]db.FileKeys{{ObjectKey: key}})
		return proto.Attachment{}, err
	}
	return a, nil
}

// Served is a file ready to stream to the browser.
type Served struct {
	Body io.ReadCloser
	Mime string
	Name string
	// Known for originals, so the browser can show download progress.
	Size *int64
	// Show in the browser (safe image types) rather than download.
	Inline bool
}

func errNoFile() error { return NotFound("no such file") }

// visibleFile checks that me may see the file: a member of its conversation,
// and for an upload not sent yet, the uploader.
func (s *Service) visibleFile(ctx context.Context, me db.User, id int64, thumb bool) (db.StoredFile, error) {
	f, err := s.DB.StoredFile(ctx, id)
	if err != nil {
		return db.StoredFile{}, err
	}
	if f == nil {
		return db.StoredFile{}, errNoFile()
	}
	if _, err := s.Membership(ctx, me, f.ConversationID); err != nil {
		return db.StoredFile{}, errNoFile()
	}
	if (f.MessageID == nil && f.UploaderID != me.ID) || (thumb && !f.HasThumb) {
		return db.StoredFile{}, errNoFile()
	}
	return *f, nil
}

// FileLink: a signed link the browser can load or download directly.
func (s *Service) FileLink(ctx context.Context, me db.User, id int64, thumb bool) (string, error) {
	if _, err := s.storage(); err != nil {
		return "", err
	}
	if _, err := s.visibleFile(ctx, me, id, thumb); err != nil {
		return "", err
	}
	return s.Links.Link(id, thumb), nil
}

// OpenLink serves a file for a signed link; the signature stands in for the login.
func (s *Service) OpenLink(ctx context.Context, id int64, thumb bool, expires int64, sig string) (Served, error) {
	if !s.Links.Verify(id, thumb, expires, sig) {
		return Served{}, Forbidden("this link has expired; open the file again from the chat")
	}
	f, err := s.DB.StoredFile(ctx, id)
	if err != nil {
		return Served{}, err
	}
	if f == nil || (thumb && !f.HasThumb) {
		return Served{}, errNoFile()
	}
	return s.serve(ctx, *f, thumb)
}

// Download is the same, for API clients that send their login token.
func (s *Service) Download(ctx context.Context, me db.User, id int64, thumb bool) (Served, error) {
	f, err := s.visibleFile(ctx, me, id, thumb)
	if err != nil {
		return Served{}, err
	}
	return s.serve(ctx, f, thumb)
}

// IsInlineImage: image types shown in the browser; everything else is a download.
func IsInlineImage(mime string) bool {
	switch mime {
	case "image/jpeg", "image/png", "image/gif", "image/webp":
		return true
	}
	return false
}

func (s *Service) serve(ctx context.Context, f db.StoredFile, thumb bool) (Served, error) {
	store, err := s.storage()
	if err != nil {
		return Served{}, err
	}
	key, mime := f.ObjectKey, f.Mime
	var size *int64
	if thumb {
		key, mime = ThumbKey(f.ObjectKey), "image/jpeg"
	} else {
		size = &f.SizeBytes
	}
	body, err := store.Stream(ctx, key)
	if err != nil {
		return Served{}, err
	}
	return Served{Body: body, Mime: mime, Name: f.FileName, Size: size, Inline: thumb || IsInlineImage(f.Mime)}, nil
}

// DeleteFiles deletes files from storage in the background; failures are
// only logged (the database no longer points at them either way).
func (s *Service) DeleteFiles(files []db.FileKeys) {
	if s.Storage == nil || len(files) == 0 {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
		defer cancel()
		for _, f := range files {
			keys := []string{f.ObjectKey}
			if f.HasThumb {
				keys = append(keys, ThumbKey(f.ObjectKey))
			}
			for _, k := range keys {
				if err := s.Storage.Delete(ctx, k); err != nil {
					s.Log.Warn("deleting a file", "key", k, "err", err)
				}
			}
		}
	}()
}
