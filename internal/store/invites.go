package store

import (
	"database/sql"
	"errors"
	"fmt"
	"time"
)

// Invite lets one computer connect without the owner approving it there. Only a
// hash of its secret is stored. Using or cancelling an invite deletes it.
type Invite struct {
	ID          string
	SecretHash  string
	DeviceLabel string
	Scopes      string
	CreatedAt   time.Time
	ExpiresAt   time.Time
}

// CreateInvite returns ErrLimitReached when maxOpen invites are already open.
// The count is part of the INSERT, so parallel requests can't all pass it.
func (s *Store) CreateInvite(i Invite, maxOpen int) error {
	res, err := s.db.Exec(`INSERT INTO invites (id, secret_hash, device_label, scopes, created_at, expires_at)
		SELECT ?, ?, ?, ?, ?, ? WHERE (SELECT count(*) FROM invites WHERE expires_at > `+dbNow+`) < ?`,
		i.ID, i.SecretHash, i.DeviceLabel, i.Scopes, i.CreatedAt.UTC().Format(rfc), i.ExpiresAt.UTC().Format(rfc), maxOpen)
	if err != nil {
		return fmt.Errorf("create invite: %w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrLimitReached
	}
	return nil
}

// ListInvites returns the open invites, newest first.
func (s *Store) ListInvites() ([]Invite, error) {
	rows, err := s.db.Query(`SELECT id, device_label, scopes, created_at, expires_at FROM invites
		WHERE expires_at > ` + dbNow + ` ORDER BY created_at DESC`)
	if err != nil {
		return nil, fmt.Errorf("list invites: %w", err)
	}
	defer rows.Close()
	var out []Invite
	for rows.Next() {
		var i Invite
		var created, expires string
		if err := rows.Scan(&i.ID, &i.DeviceLabel, &i.Scopes, &created, &expires); err != nil {
			return nil, fmt.Errorf("scan invite: %w", err)
		}
		if i.CreatedAt, err = parseTime(created); err != nil {
			return nil, fmt.Errorf("parse invite created_at: %w", err)
		}
		if i.ExpiresAt, err = parseTime(expires); err != nil {
			return nil, fmt.Errorf("parse invite expires_at: %w", err)
		}
		out = append(out, i)
	}
	return out, rows.Err()
}

// CancelInvite does nothing if the invite is already gone.
func (s *Store) CancelInvite(id string) error {
	if _, err := s.db.Exec(`DELETE FROM invites WHERE id = ?`, id); err != nil {
		return fmt.Errorf("cancel invite: %w", err)
	}
	return nil
}

// UseInvite adds token with the invite's name and scopes, and deletes the invite
// in the same transaction. So one invite gives one token, and a failure leaves
// the invite open. It returns ErrNotFound for a used, cancelled, expired, or
// unknown invite. useInvite() in workers/src/store.ts runs the same statements.
func (s *Store) UseInvite(secretHash string, token APIToken) (*APIToken, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return nil, fmt.Errorf("begin invite: %w", err)
	}
	defer tx.Rollback()
	err = tx.QueryRow(`INSERT INTO api_tokens (id, token_hash, display_prefix, device_label, scopes, created_at, expires_at)
		SELECT ?, ?, ?, device_label, scopes, ?, ? FROM invites WHERE secret_hash = ? AND expires_at > `+dbNow+`
		RETURNING device_label, scopes`,
		token.ID, token.TokenHash, token.DisplayPrefix, token.CreatedAt.UTC().Format(rfc), token.ExpiresAt.UTC().Format(rfc), secretHash).
		Scan(&token.DeviceLabel, &token.Scopes)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("create api token from invite: %w", err)
	}
	if _, err := tx.Exec(`DELETE FROM invites WHERE secret_hash = ?`, secretHash); err != nil {
		return nil, fmt.Errorf("spend invite: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return nil, fmt.Errorf("commit invite: %w", err)
	}
	return &token, nil
}
