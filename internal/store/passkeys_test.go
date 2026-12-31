package store

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"sync"
	"testing"
	"time"
)

func TestTwoRemovalsAtOnceLeaveOnePasskey(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "pages.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	for _, id := range []string{"one", "two"} {
		if err := st.AddPasskey(Passkey{ID: id, CredentialID: id, PublicKey: "key", RPID: "control.example.com", Label: id, CreatedAt: time.Now()}); err != nil {
			t.Fatal(err)
		}
	}
	var wg sync.WaitGroup
	for _, id := range []string{"one", "two"} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_ = st.RemovePasskey(id, "control.example.com")
		}()
	}
	wg.Wait()
	if passkeys, err := st.ListPasskeys(); err != nil || len(passkeys) != 1 {
		t.Fatalf("passkeys = %v, %v", passkeys, err)
	}
}

func TestExpiredSignInRecordsAreSwept(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "pages.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	now := time.Now()
	if err := st.CreateOwnerLink("hash", now, now.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	if err := st.SavePasskeyChallenge("session", "login", "challenge", now.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	if n, err := st.DeleteExpiredAuth(now); err != nil || n != 0 {
		t.Fatalf("early sweep = %d, %v", n, err)
	}
	if n, err := st.DeleteExpiredAuth(now.Add(2 * time.Minute)); err != nil || n != 2 {
		t.Fatalf("sweep = %d, %v, want 2", n, err)
	}
}

func TestSignInTablesMatchTheWorkersMigrations(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "pages.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	workers, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "workers.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { workers.Close() })
	for _, name := range []string{"0001_init.sql", "0003_passkeys.sql", "0004_invites.sql"} {
		migration, err := os.ReadFile("../../workers/migrations/" + name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := workers.Exec(string(migration)); err != nil {
			t.Fatal(err)
		}
	}
	schema := func(db *sql.DB, table string) []string {
		rows, err := db.Query(`SELECT name || ' ' || type || ' ' || "notnull" || ' ' || pk || ' ' || coalesce(dflt_value, '') FROM pragma_table_info(?)`, table)
		if err != nil {
			t.Fatal(err)
		}
		defer rows.Close()
		var out []string
		for rows.Next() {
			var column string
			if err := rows.Scan(&column); err != nil {
				t.Fatal(err)
			}
			out = append(out, column)
		}
		return out
	}
	indexes := func(db *sql.DB, table string) []string {
		rows, err := db.Query(`SELECT i.name || ' ' || i."unique" || ' ' || group_concat(c.name) FROM pragma_index_list(?) i, pragma_index_info(i.name) c GROUP BY i.name ORDER BY i.name`, table)
		if err != nil {
			t.Fatal(err)
		}
		defer rows.Close()
		var out []string
		for rows.Next() {
			var index string
			if err := rows.Scan(&index); err != nil {
				t.Fatal(err)
			}
			out = append(out, index)
		}
		return out
	}
	for _, table := range []string{"passkeys", "passkey_challenges", "owner_links", "invites", "rate_limits"} {
		ours, theirs := schema(st.db, table), schema(workers, table)
		if len(ours) == 0 || !reflect.DeepEqual(ours, theirs) {
			t.Errorf("%s: Go %v, Workers %v", table, ours, theirs)
		}
		if ours, theirs := indexes(st.db, table), indexes(workers, table); len(ours) == 0 || !reflect.DeepEqual(ours, theirs) {
			t.Errorf("%s indexes: Go %v, Workers %v", table, ours, theirs)
		}
	}
}

func TestSignInRefusesWhatExpiresWhileWaitingForTheDatabase(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "pages.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	for _, tc := range []struct {
		name          string
		session, link time.Duration
	}{{"session", 100 * time.Millisecond, time.Minute}, {"link", time.Minute, 100 * time.Millisecond}} {
		now := time.Now()
		if err := st.CreateAdminSession(AdminSession{ID: tc.name, SessionHash: tc.name, CreatedAt: now, ExpiresAt: now.Add(tc.session)}); err != nil {
			t.Fatal(err)
		}
		if err := st.CreateOwnerLink(tc.name, now, now.Add(tc.link)); err != nil {
			t.Fatal(err)
		}
		// Holding the only connection makes the sign-in wait past the expiry.
		busy, err := st.db.Conn(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		result := make(chan error, 1)
		go func() {
			result <- st.UseOwnerLink(tc.name, SignIn{SessionID: tc.name, OldHash: tc.name, NewHash: tc.name + "-new", Now: now, ExpiresAt: now.Add(time.Hour)})
		}()
		time.Sleep(250 * time.Millisecond)
		busy.Close()
		if err := <-result; !errors.Is(err, ErrNotFound) {
			t.Errorf("expired %s: %v, want ErrNotFound", tc.name, err)
		}
	}
}
