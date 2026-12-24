package db

import (
	"context"

	"github.com/jackc/pgx/v5"

	"kept/internal/proto"
)

const attachmentColumns = "id, message_id, file_name, mime, size_bytes, width, height, has_thumb, duration_ms, waveform"

type attachmentRow struct {
	message *int64
	a       proto.Attachment
}

func scanAttachment(r pgx.Rows) (attachmentRow, error) {
	var x attachmentRow
	var duration *int32
	var waveform []byte
	err := r.Scan(&x.a.ID, &x.message, &x.a.Name, &x.a.Mime, &x.a.Size, &x.a.Width, &x.a.Height,
		&x.a.HasThumb, &duration, &waveform)
	if duration != nil {
		bars := make([]int, len(waveform))
		for i, b := range waveform {
			bars[i] = int(b)
		}
		x.a.Voice = &proto.Voice{DurationMs: *duration, Waveform: bars}
	}
	return x, err
}

// StoredFile is everything needed to check access to a stored file and serve it.
type StoredFile struct {
	ConversationID int64
	UploaderID     int64
	MessageID      *int64
	ObjectKey      string
	FileName       string
	Mime           string
	SizeBytes      int64
	HasThumb       bool
}

// FileKeys: storage keys to delete for a removed file.
type FileKeys struct {
	ObjectKey string
	HasThumb  bool
}

func scanFileKeys(r pgx.Rows) (FileKeys, error) {
	var f FileKeys
	err := r.Scan(&f.ObjectKey, &f.HasThumb)
	return f, err
}

type NewAttachment struct {
	ConversationID int64
	UploaderID     int64
	ObjectKey      string
	FileName       string
	Mime           string
	SizeBytes      int64
	Width          *int32
	Height         *int32
	HasThumb       bool
	Voice          *proto.Voice
}

func (d *DB) InsertAttachment(ctx context.Context, a NewAttachment) (proto.Attachment, error) {
	var duration *int32
	var waveform []byte
	if a.Voice != nil {
		duration = &a.Voice.DurationMs
		waveform = make([]byte, len(a.Voice.Waveform))
		for i, b := range a.Voice.Waveform {
			waveform[i] = byte(b)
		}
	}
	rows, err := queryAll(ctx, d.pool, scanAttachment,
		`INSERT INTO attachments
		     (conversation_id, uploader_id, object_key, file_name, mime, size_bytes,
		      width, height, has_thumb, duration_ms, waveform)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
		 RETURNING `+attachmentColumns,
		a.ConversationID, a.UploaderID, a.ObjectKey, a.FileName, a.Mime, a.SizeBytes,
		a.Width, a.Height, a.HasThumb, duration, waveform)
	if err != nil {
		return proto.Attachment{}, err
	}
	return rows[0].a, nil
}

func (d *DB) StoredFile(ctx context.Context, id int64) (*StoredFile, error) {
	var f StoredFile
	err := d.pool.QueryRow(ctx,
		`SELECT conversation_id, uploader_id, message_id, object_key, file_name, mime,
		        size_bytes, has_thumb
		 FROM attachments WHERE id = $1`, id).
		Scan(&f.ConversationID, &f.UploaderID, &f.MessageID, &f.ObjectKey, &f.FileName, &f.Mime,
			&f.SizeBytes, &f.HasThumb)
	return optional(f, err)
}

// fillAttachments puts each message's files on it (deleted messages have none).
func (d *DB) fillAttachments(ctx context.Context, msgs []proto.Message) error {
	ids := liveIDs(msgs)
	if len(ids) == 0 {
		return nil
	}
	rows, err := queryAll(ctx, d.pool, scanAttachment,
		"SELECT "+attachmentColumns+" FROM attachments WHERE message_id = ANY($1) ORDER BY id", ids)
	if err != nil {
		return err
	}
	byMessage := map[int64][]proto.Attachment{}
	for _, x := range rows {
		if x.message != nil {
			byMessage[*x.message] = append(byMessage[*x.message], x.a)
		}
	}
	for i := range msgs {
		if a, ok := byMessage[msgs[i].ID]; ok {
			msgs[i].Attachments = a
		} else {
			msgs[i].Attachments = []proto.Attachment{}
		}
	}
	return nil
}

// TakeMessageFiles removes a deleted message's files from the database,
// returning what to delete from storage.
func (d *DB) TakeMessageFiles(ctx context.Context, messageID int64) ([]FileKeys, error) {
	return queryAll(ctx, d.pool, scanFileKeys,
		"DELETE FROM attachments WHERE message_id = $1 RETURNING object_key, has_thumb", messageID)
}

func (d *DB) ConversationFiles(ctx context.Context, conversationID int64) ([]FileKeys, error) {
	return queryAll(ctx, d.pool, scanFileKeys,
		"SELECT object_key, has_thumb FROM attachments WHERE conversation_id = $1", conversationID)
}

// TakeStaleUploads forgets uploads never sent within hours, returning what
// to delete from storage.
func (d *DB) TakeStaleUploads(ctx context.Context, hours int32) ([]FileKeys, error) {
	return queryAll(ctx, d.pool, scanFileKeys,
		`DELETE FROM attachments
		 WHERE message_id IS NULL AND created_at < now() - make_interval(hours => $1)
		 RETURNING object_key, has_thumb`, hours)
}
