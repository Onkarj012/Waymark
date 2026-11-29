package store

import (
	"database/sql"
	"errors"
	"fmt"
	"time"
)

// ErrAssetNotFound is returned when an asset does not exist.
var ErrAssetNotFound = errors.New("asset not found")

// Asset is an immutable file a page can reference: an image, font, data file,
// 3D model, media clip, or script. Data is nil in listings.
type Asset struct {
	ID          string
	Name        string
	ContentType string
	Data        []byte
	Size        int
	SHA256      string
	CreatedAt   time.Time
	ExpiresAt   *time.Time // nil = never expires
}

// CreateAsset inserts a new asset.
func (s *Store) CreateAsset(a *Asset) error {
	_, err := s.db.Exec(
		`INSERT INTO assets (id, name, content_type, data, sha256, created_at, expires_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?)`,
		a.ID, a.Name, a.ContentType, a.Data, a.SHA256,
		a.CreatedAt.UTC().Format(rfc), nullTime(a.ExpiresAt),
	)
	if err != nil {
		return fmt.Errorf("create asset: %w", err)
	}
	return nil
}

// GetAsset returns an asset including its bytes, regardless of expiry.
func (s *Store) GetAsset(id string) (*Asset, error) {
	return s.scanAsset(s.db.QueryRow(
		`SELECT id, name, content_type, data, length(data), sha256, created_at, expires_at
		 FROM assets WHERE id = ?`, id), true)
}

// GetAssetMeta returns an asset's metadata without its bytes.
func (s *Store) GetAssetMeta(id string) (*Asset, error) {
	return s.scanAsset(s.db.QueryRow(
		`SELECT id, name, content_type, NULL, length(data), sha256, created_at, expires_at
		 FROM assets WHERE id = ?`, id), false)
}

func (s *Store) scanAsset(row scanner, withData bool) (*Asset, error) {
	var a Asset
	var data []byte
	var created string
	var expires sql.NullString
	switch err := row.Scan(&a.ID, &a.Name, &a.ContentType, &data, &a.Size, &a.SHA256, &created, &expires); {
	case errors.Is(err, sql.ErrNoRows):
		return nil, ErrAssetNotFound
	case err != nil:
		return nil, fmt.Errorf("get asset: %w", err)
	}
	if withData {
		a.Data = data
		if a.Data == nil {
			a.Data = []byte{}
		}
	}
	if t, err := parseTime(created); err == nil {
		a.CreatedAt = t
	}
	if expires.Valid {
		if t, err := parseTime(expires.String); err == nil {
			a.ExpiresAt = &t
		}
	}
	return &a, nil
}

// ListAssets returns asset metadata, newest first, up to limit (<= 0 = all).
func (s *Store) ListAssets(limit int) ([]Asset, error) {
	q := `SELECT id, name, content_type, NULL, length(data), sha256, created_at, expires_at
	      FROM assets ORDER BY created_at DESC`
	args := []any{}
	if limit > 0 {
		q += " LIMIT ?"
		args = append(args, limit)
	}
	rows, err := s.db.Query(q, args...)
	if err != nil {
		return nil, fmt.Errorf("list assets: %w", err)
	}
	defer rows.Close()
	out := []Asset{}
	for rows.Next() {
		a, err := s.scanAsset(rows, false)
		if err != nil {
			return nil, err
		}
		out = append(out, *a)
	}
	return out, rows.Err()
}

// DeleteAsset removes an asset. Returns ErrAssetNotFound if it did not exist.
func (s *Store) DeleteAsset(id string) error {
	res, err := s.db.Exec(`DELETE FROM assets WHERE id = ?`, id)
	if err != nil {
		return fmt.Errorf("delete asset: %w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrAssetNotFound
	}
	return nil
}

// DeleteExpiredAssets removes assets whose expiry is at or before now.
func (s *Store) DeleteExpiredAssets(now time.Time) (int, error) {
	res, err := s.db.Exec(
		`DELETE FROM assets WHERE expires_at IS NOT NULL AND expires_at <= ?`,
		now.UTC().Format(rfc))
	if err != nil {
		return 0, fmt.Errorf("delete expired assets: %w", err)
	}
	n, _ := res.RowsAffected()
	return int(n), nil
}
