package store

import (
	"database/sql"
	"errors"
	"fmt"
	"time"
)

var (
	ErrLastPasskey   = errors.New("last passkey for this address")
	ErrPasskeyExists = errors.New("passkey already added")
)

// Passkey is one of the owner's WebAuthn credentials. CredentialID and
// PublicKey are base64url text. RPID is the control host it was made for: a
// passkey never works on another host, so one with an old RPID is only listed.
type Passkey struct {
	ID             string
	CredentialID   string
	PublicKey      string
	RPID           string
	Label          string
	SignCount      uint32
	BackupEligible bool
	CreatedAt      time.Time
	LastUsedAt     *time.Time
}

func (s *Store) ListPasskeys() ([]Passkey, error) {
	rows, err := s.db.Query(`SELECT id, credential_id, public_key, rp_id, label, sign_count, backup_eligible, created_at, last_used_at
		FROM passkeys ORDER BY created_at`)
	if err != nil {
		return nil, fmt.Errorf("list passkeys: %w", err)
	}
	defer rows.Close()
	var out []Passkey
	for rows.Next() {
		var p Passkey
		var backupEligible int
		var created string
		var lastUsed sql.NullString
		if err := rows.Scan(&p.ID, &p.CredentialID, &p.PublicKey, &p.RPID, &p.Label, &p.SignCount, &backupEligible, &created, &lastUsed); err != nil {
			return nil, fmt.Errorf("scan passkey: %w", err)
		}
		p.BackupEligible = backupEligible != 0
		if p.CreatedAt, err = parseTime(created); err != nil {
			return nil, fmt.Errorf("parse passkey created_at: %w", err)
		}
		if p.LastUsedAt, err = parseNullTime(lastUsed); err != nil {
			return nil, fmt.Errorf("parse passkey last_used_at: %w", err)
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

func (s *Store) AddPasskey(p Passkey) error {
	res, err := s.db.Exec(`INSERT INTO passkeys
		(id, credential_id, public_key, rp_id, label, sign_count, backup_eligible, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(credential_id) DO NOTHING`,
		p.ID, p.CredentialID, p.PublicKey, p.RPID, p.Label, p.SignCount, boolToInt(p.BackupEligible), p.CreatedAt.UTC().Format(rfc))
	if err != nil {
		return fmt.Errorf("add passkey: %w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrPasskeyExists
	}
	return nil
}

// RemovePasskey deletes a passkey only while another one for rpID remains. The
// check is part of the DELETE, so two removals at once can't leave none.
func (s *Store) RemovePasskey(id, rpID string) error {
	res, err := s.db.Exec(`DELETE FROM passkeys WHERE id = ?
		AND EXISTS (SELECT 1 FROM passkeys WHERE id <> ? AND rp_id = ?)`, id, id, rpID)
	if err != nil {
		return fmt.Errorf("remove passkey: %w", err)
	}
	if n, _ := res.RowsAffected(); n > 0 {
		return nil
	}
	var exists int
	if err := s.db.QueryRow(`SELECT 1 FROM passkeys WHERE id = ?`, id).Scan(&exists); errors.Is(err, sql.ErrNoRows) {
		return ErrNotFound
	} else if err != nil {
		return fmt.Errorf("check passkey after removal: %w", err)
	}
	return ErrLastPasskey
}

// SignInWithPasskey records the use of a verified passkey and authenticates
// the session. It returns ErrNotFound if the passkey was removed meanwhile.
func (s *Store) SignInWithPasskey(id string, signCount uint32, sessionID string, now, sessionExpires time.Time) error {
	tx, err := s.db.Begin()
	if err != nil {
		return fmt.Errorf("begin passkey sign-in: %w", err)
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`UPDATE passkeys SET sign_count = ?, last_used_at = ? WHERE id = ?`, signCount, now.UTC().Format(rfc), id); err != nil {
		return fmt.Errorf("record passkey use: %w", err)
	}
	res, err := tx.Exec(`UPDATE admin_sessions SET authenticated = 1, expires_at = ?
		WHERE id = ? AND EXISTS (SELECT 1 FROM passkeys WHERE id = ?)`, sessionExpires.UTC().Format(rfc), sessionID, id)
	if err != nil {
		return fmt.Errorf("authenticate passkey session: %w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit passkey sign-in: %w", err)
	}
	return nil
}

// SavePasskeyChallenge keeps one open challenge per session and purpose.
func (s *Store) SavePasskeyChallenge(sessionID, purpose, challenge string, expiresAt time.Time) error {
	_, err := s.db.Exec(`INSERT INTO passkey_challenges (session_id, purpose, challenge, expires_at) VALUES (?, ?, ?, ?)
		ON CONFLICT(session_id, purpose) DO UPDATE SET challenge = excluded.challenge, expires_at = excluded.expires_at`,
		sessionID, purpose, challenge, expiresAt.UTC().Format(rfc))
	if err != nil {
		return fmt.Errorf("save passkey challenge: %w", err)
	}
	return nil
}

// TakePasskeyChallenge returns the open challenge and deletes it in the same
// statement, so any attempt uses it up, including a failed one.
func (s *Store) TakePasskeyChallenge(sessionID, purpose string, now time.Time) (string, error) {
	var challenge, expires string
	err := s.db.QueryRow(`DELETE FROM passkey_challenges WHERE session_id = ? AND purpose = ? RETURNING challenge, expires_at`,
		sessionID, purpose).Scan(&challenge, &expires)
	if errors.Is(err, sql.ErrNoRows) {
		return "", ErrNotFound
	}
	if err != nil {
		return "", fmt.Errorf("take passkey challenge: %w", err)
	}
	expiresAt, err := parseTime(expires)
	if err != nil {
		return "", fmt.Errorf("parse passkey challenge expires_at: %w", err)
	}
	if !expiresAt.After(now) {
		return "", ErrNotFound
	}
	return challenge, nil
}

func (s *Store) CreateOwnerLink(secretHash string, createdAt, expiresAt time.Time) error {
	_, err := s.db.Exec(`INSERT INTO owner_links (secret_hash, created_at, expires_at) VALUES (?, ?, ?)`,
		secretHash, createdAt.UTC().Format(rfc), expiresAt.UTC().Format(rfc))
	if err != nil {
		return fmt.Errorf("create owner link: %w", err)
	}
	return nil
}

// UseOwnerLink authenticates the session and deletes the link in one
// transaction, so a link can sign in only one session. It returns ErrNotFound
// for a used, expired, or unknown link.
func (s *Store) UseOwnerLink(secretHash, sessionID string, now, sessionExpires time.Time) error {
	tx, err := s.db.Begin()
	if err != nil {
		return fmt.Errorf("begin owner link: %w", err)
	}
	defer tx.Rollback()
	res, err := tx.Exec(`UPDATE admin_sessions SET authenticated = 1, expires_at = ?
		WHERE id = ? AND EXISTS (SELECT 1 FROM owner_links WHERE secret_hash = ? AND expires_at > ?)`,
		sessionExpires.UTC().Format(rfc), sessionID, secretHash, now.UTC().Format(rfc))
	if err != nil {
		return fmt.Errorf("authenticate owner link session: %w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	if _, err := tx.Exec(`DELETE FROM owner_links WHERE secret_hash = ?`, secretHash); err != nil {
		return fmt.Errorf("spend owner link: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit owner link: %w", err)
	}
	return nil
}
