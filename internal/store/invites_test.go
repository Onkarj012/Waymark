package store

import (
	"context"
	"errors"
	"path/filepath"
	"testing"
	"time"
)

func newInviteStore(t *testing.T, id string, lifetime time.Duration) *Store {
	t.Helper()
	st, err := Open(filepath.Join(t.TempDir(), "pages.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	now := time.Now()
	if err := st.CreateInvite(Invite{ID: id, SecretHash: id, DeviceLabel: "Laptop", Scopes: "pages:read", CreatedAt: now, ExpiresAt: now.Add(lifetime)}, 20); err != nil {
		t.Fatal(err)
	}
	return st
}

func inviteToken(id string) APIToken {
	return APIToken{ID: id, TokenHash: id, DisplayPrefix: id, CreatedAt: time.Now(), ExpiresAt: time.Now().Add(time.Hour)}
}

func TestAFailedJoinLeavesTheInviteOpen(t *testing.T) {
	st := newInviteStore(t, "invite", time.Hour)
	for step, trigger := range map[string]string{
		"adding the token":    `CREATE TRIGGER fail BEFORE INSERT ON api_tokens BEGIN SELECT raise(ABORT, 'full'); END`,
		"spending the invite": `CREATE TRIGGER fail BEFORE DELETE ON invites BEGIN SELECT raise(ABORT, 'full'); END`,
	} {
		if _, err := st.db.Exec(trigger); err != nil {
			t.Fatal(err)
		}
		if _, err := st.UseInvite("invite", inviteToken("one")); err == nil || errors.Is(err, ErrNotFound) {
			t.Fatalf("%s: %v, want a failure", step, err)
		}
		if _, err := st.db.Exec(`DROP TRIGGER fail`); err != nil {
			t.Fatal(err)
		}
		tokens, _ := st.ListAPITokens()
		invites, _ := st.ListInvites()
		if len(tokens) != 0 || len(invites) != 1 {
			t.Fatalf("%s failed and left %d tokens, %d invites", step, len(tokens), len(invites))
		}
	}
	if token, err := st.UseInvite("invite", inviteToken("one")); err != nil || token.DeviceLabel != "Laptop" || token.Scopes != "pages:read" {
		t.Fatalf("retry = %+v, %v", token, err)
	}
}

func TestAnInviteThatExpiresWhileWaitingForTheDatabaseIsRefused(t *testing.T) {
	st := newInviteStore(t, "invite", 100*time.Millisecond)
	// Holding the only connection makes the join wait past the expiry.
	busy, err := st.db.Conn(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	result := make(chan error, 1)
	go func() {
		_, err := st.UseInvite("invite", inviteToken("one"))
		result <- err
	}()
	time.Sleep(250 * time.Millisecond)
	busy.Close()
	if err := <-result; !errors.Is(err, ErrNotFound) {
		t.Fatalf("join = %v, want ErrNotFound", err)
	}
	if n, err := st.DeleteExpiredAuth(time.Now()); err != nil || n != 1 {
		t.Fatalf("sweep = %d, %v, want 1", n, err)
	}
}
