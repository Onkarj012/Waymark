package web

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/Onkarj012/Waymark/internal/store"
)

const day = 24 * time.Hour

func addToken(t *testing.T, h *Server, id string, created, expires time.Time) {
	t.Helper()
	grant := store.DeviceAuthorization{ID: id, DeviceCodeHash: id, DeviceSecretHash: id, UserCodeHash: id, DeviceLabel: id, Scopes: "pages:read", CreatedAt: created, ExpiresAt: created.Add(time.Minute), PollIntervalSeconds: 5}
	if err := h.store.CreateDeviceAuthorization(grant, 5, 50); err != nil {
		t.Fatal(err)
	}
	if err := h.store.DecideDeviceAuthorization(id, "approved", created); err != nil {
		t.Fatal(err)
	}
	if _, err := h.store.PollDeviceAuthorization(id, id, created, store.APIToken{ID: id, TokenHash: hashHighEntropy(id), DisplayPrefix: id, DeviceLabel: id, Scopes: "pages:read", CreatedAt: created, ExpiresAt: expires}); err != nil {
		t.Fatal(err)
	}
}

func storedToken(t *testing.T, h *Server, id string) store.APIToken {
	t.Helper()
	tokens, err := h.store.ListAPITokens()
	if err != nil {
		t.Fatal(err)
	}
	for _, token := range tokens {
		if token.ID == id {
			return token
		}
	}
	t.Fatalf("no token %s", id)
	return store.APIToken{}
}

func TestUsingATokenRenewsItOnceADay(t *testing.T) {
	h := newPasskeyTestServer(t)
	start := time.Now().UTC().Truncate(time.Second)
	at := func(now time.Time) { h.now = func() time.Time { return now } }
	use := func(id string) time.Time {
		t.Helper()
		response := authenticatedRequest(t, h, http.MethodGet, "control.localhost", "/api/auth", id, nil)
		var body struct {
			OK             bool      `json:"ok"`
			CredentialType string    `json:"credential_type"`
			Scopes         []string  `json:"scopes"`
			Label          string    `json:"label"`
			ExpiresAt      time.Time `json:"expires_at"`
			RenewalDays    int       `json:"renewal_days"`
		}
		if err := json.Unmarshal(response.Body.Bytes(), &body); response.Code != http.StatusOK || err != nil {
			t.Fatalf("use %s = %d %v", id, response.Code, err)
		}
		// CLIs from before renewal read the first five.
		if !body.OK || body.CredentialType != "device_token" || len(body.Scopes) != 1 || body.Label != id || body.RenewalDays != h.tokenTTLDays {
			t.Fatalf("auth response = %s", response.Body)
		}
		if stored := storedToken(t, h, id).ExpiresAt; !stored.Equal(body.ExpiresAt) {
			t.Fatalf("reported expiry %v, stored %v", body.ExpiresAt, stored)
		}
		return body.ExpiresAt
	}

	// Made and used before the upgrade, and about to end.
	addToken(t, h, "old", start.Add(-90*day), start.Add(time.Hour))
	renewed := start
	for _, step := range []struct {
		after  time.Duration
		renews bool
	}{{0, true}, {time.Hour, false}, {23 * time.Hour, false}, {25 * time.Hour, true}, {91 * day, true}} {
		now := start.Add(step.after)
		at(now)
		if step.renews {
			renewed = now
		}
		if got := use("old"); !got.Equal(renewed.Add(90 * day)) {
			t.Fatalf("after %v the token ends %v, want %v", step.after, got, renewed.Add(90*day))
		}
	}

	at(start)
	addToken(t, h, "long", start, start.Add(300*day))
	if got := use("long"); !got.Equal(start.Add(300 * day)) {
		t.Fatalf("a longer expiry was shortened to %v", got)
	}

	h.tokenTTLDays = 1
	addToken(t, h, "daily", start, start.Add(day))
	for i := range 5 {
		at(start.Add(time.Duration(i) * 20 * time.Hour))
		use("daily")
	}
}

func TestRenewalNeverRevivesAToken(t *testing.T) {
	h := newPasskeyTestServer(t)
	now := time.Now()
	ended := map[string]time.Time{"revoked": now.Add(time.Hour), "expired": now.Add(-time.Second), "expired while waiting": now.Add(-time.Second)}
	for id, expires := range ended {
		addToken(t, h, id, now.Add(-day), expires)
		// What a parallel request read just before the token ended.
		token := storedToken(t, h, id)
		used := now
		switch id {
		case "revoked":
			if err := h.store.RevokeAPIToken(id, now); err != nil {
				t.Fatal(err)
			}
		case "expired while waiting":
			used = now.Add(-time.Minute)
		}
		if err := h.store.UseAPIToken(&token, used, 90*day); err != nil {
			t.Fatal(err)
		}
		if got := storedToken(t, h, id); !got.ExpiresAt.Equal(expires.UTC()) || got.LastUsedAt != nil {
			t.Errorf("%s token changed: ends %v, last used %v", id, got.ExpiresAt, got.LastUsedAt)
		}
		if response := authenticatedRequest(t, h, http.MethodGet, "control.localhost", "/api/auth", id, nil); response.Code != http.StatusUnauthorized {
			t.Errorf("%s token = %d", id, response.Code)
		}
	}
}

func TestDeviceListShowsLastUseAndWhenAccessEnds(t *testing.T) {
	h := newPasskeyTestServer(t)
	now := time.Now().UTC()
	for _, id := range []string{"used", "unused", "removed"} {
		addToken(t, h, id, now, now.Add(30*day))
	}
	authenticatedRequest(t, h, http.MethodGet, "control.localhost", "/api/auth", "used", nil)
	if err := h.store.RevokeAPIToken("removed", now); err != nil {
		t.Fatal(err)
	}
	cookie, _ := adminLogin(t, h)
	response := doRequest(t, h, http.MethodGet, "control.localhost", "/admin/tokens", nil, cookie, "")
	data, _ := io.ReadAll(response.Body)
	const layout = "Jan 2, 2006"
	for _, want := range []string{
		"pages:read<br>Last used " + now.Format(layout) + "<br>Ends " + now.Add(90*day).Format(layout) + " if unused</p>",
		"pages:read<br>Not used yet<br>Ends " + now.Add(30*day).Format(layout) + " if unused</p>",
		"pages:read<br>Not used yet<br>Revoked</p>",
	} {
		if !strings.Contains(string(data), want) {
			t.Errorf("device list is missing %q", want)
		}
	}
}
