package service

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
)

// Storage is private object storage for attachments and backups
// (Cloudflare R2, through its S3 API).
type Storage struct {
	client *minio.Client
	bucket string
}

// ThumbKey: where an image's thumbnail is stored, next to the original.
func ThumbKey(key string) string { return key + ".thumb" }

// NewStorageFromEnv reads R2_ACCOUNT_ID, R2_BUCKET, R2_ACCESS_KEY_ID and
// R2_SECRET_ACCESS_KEY (plus R2_JURISDICTION=eu for EU buckets). None of
// them set means attachments are off (nil); only some of them is a mistake.
func NewStorageFromEnv() (*Storage, error) {
	get := func(k string) string { return strings.TrimSpace(os.Getenv(k)) }
	account, bucket, key, secret := get("R2_ACCOUNT_ID"), get("R2_BUCKET"), get("R2_ACCESS_KEY_ID"), get("R2_SECRET_ACCESS_KEY")
	if account == "" && bucket == "" && key == "" && secret == "" {
		return nil, nil
	}
	if account == "" || bucket == "" || key == "" || secret == "" {
		return nil, errors.New("set all of R2_ACCOUNT_ID, R2_BUCKET, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY, or none of them")
	}
	endpoint := account + ".r2.cloudflarestorage.com"
	if strings.EqualFold(get("R2_JURISDICTION"), "eu") {
		endpoint = account + ".eu.r2.cloudflarestorage.com"
	}
	client, err := minio.New(endpoint, &minio.Options{
		Creds:        credentials.NewStaticV4(key, secret, ""),
		Secure:       true,
		Region:       "auto",
		BucketLookup: minio.BucketLookupPath,
	})
	if err != nil {
		return nil, fmt.Errorf("R2: %w", err)
	}
	return &Storage{client: client, bucket: bucket}, nil
}

func (s *Storage) Put(ctx context.Context, key string, data []byte, contentType string) error {
	_, err := s.client.PutObject(ctx, s.bucket, key, bytes.NewReader(data), int64(len(data)),
		minio.PutObjectOptions{ContentType: contentType})
	if err != nil {
		return fmt.Errorf("storage refused upload of %s: %w", key, err)
	}
	return nil
}

func (s *Storage) Get(ctx context.Context, key string) ([]byte, error) {
	r, err := s.Stream(ctx, key)
	if err != nil {
		return nil, err
	}
	defer r.Close()
	data, err := io.ReadAll(r)
	if err != nil {
		return nil, fmt.Errorf("storage could not return %s: %w", key, err)
	}
	return data, nil
}

// Stream gives the object as a stream, so large files are never held in memory.
func (s *Storage) Stream(ctx context.Context, key string) (io.ReadCloser, error) {
	obj, err := s.client.GetObject(ctx, s.bucket, key, minio.GetObjectOptions{})
	if err != nil {
		return nil, fmt.Errorf("storage could not return %s: %w", key, err)
	}
	// GetObject is lazy: Stat makes sure the object is there before streaming starts.
	if _, err := obj.Stat(); err != nil {
		obj.Close()
		return nil, fmt.Errorf("storage could not return %s: %w", key, err)
	}
	return obj, nil
}

type StoredObject struct {
	Key  string
	Size int64
}

// List: every object whose key starts with prefix.
func (s *Storage) List(ctx context.Context, prefix string) ([]StoredObject, error) {
	var out []StoredObject
	for obj := range s.client.ListObjects(ctx, s.bucket, minio.ListObjectsOptions{Prefix: prefix, Recursive: true}) {
		if obj.Err != nil {
			return nil, obj.Err
		}
		out = append(out, StoredObject{obj.Key, obj.Size})
	}
	return out, nil
}

// Delete: deleting something already gone is fine.
func (s *Storage) Delete(ctx context.Context, key string) error {
	err := s.client.RemoveObject(ctx, s.bucket, key, minio.RemoveObjectOptions{})
	if err != nil {
		var resp minio.ErrorResponse
		if errors.As(err, &resp) && resp.StatusCode == 404 {
			return nil
		}
		return fmt.Errorf("storage could not delete %s: %w", key, err)
	}
	return nil
}
