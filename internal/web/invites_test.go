package web

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/Onkarj012/Waymark/internal/store"
)

var inviteCommand = regexp.MustCompile(`waymark join &#39;` + regexp.QuoteMeta(testControl) + `/join#([A-Za-z0-9_-]{43})&#39;`)

func newOwner(t *testing.T, h *Server) *testBrowser {
	t.Helper()
	b := newTestBrowser(t, h)
	b.useOwnerLink()
	return b
}

// invite makes an invite and returns the secret from the command on the page.
func (b *testBrowser) invite(fields ...string) string {
	b.t.Helper()
	status, body := b.post("/admin/invites", fields...)
	match := inviteCommand.FindStringSubmatch(body)
	if status != http.StatusOK || match == nil {
		b.t.Fatalf("make invite = %d %s", status, body)
	}
	return match[1]
}

type joined struct {
	status int
	Token  string `json:"access_token"`
	Scope  string `json:"scope"`
	Label  string `json:"device_label"`
	Error  string `json:"error"`
}

func join(t *testing.T, h *Server, secret string) joined {
	t.Helper()
	body, _ := json.Marshal(map[string]string{"secret": secret})
	response := doJSONRequest(t, h, http.MethodPost, "control.localhost", "/api/auth/join", bytes.NewReader(body), nil, "")
	result := joined{status: response.StatusCode}
	if err := json.NewDecoder(response.Body).Decode(&result); err != nil {
		t.Fatalf("join = %d, not JSON: %v", response.StatusCode, err)
	}
	return result
}

func requireSpent(t *testing.T, got joined) {
	t.Helper()
	if got.status != http.StatusBadRequest || got.Error != "invalid_invite" || got.Token != "" {
		t.Fatalf("join = %+v, want invalid_invite", got)
	}
}

func openInvites(t *testing.T, h *Server) []store.Invite {
	t.Helper()
	invites, err := h.store.ListInvites()
	if err != nil {
		t.Fatal(err)
	}
	return invites
}

func TestInviteGivesOneComputerItsNameAndAccess(t *testing.T) {
	for _, tt := range []struct {
		access, scope string
		create        int
	}{
		{"read", "pages:read", http.StatusForbidden},
		{"full", "pages:read pages:write", http.StatusBadRequest},
		{"", "pages:read", http.StatusForbidden},      // read-only is the default
		{"admin", "pages:read", http.StatusForbidden}, // and the answer to nonsense
	} {
		h := newPasskeyTestServer(t)
		owner := newOwner(t, h)
		secret := owner.invite("name", " Kitchen laptop ", "access", tt.access)
		got := join(t, h, secret)
		if got.status != http.StatusOK || got.Scope != tt.scope || got.Label != "Kitchen laptop" {
			t.Fatalf("access %q: join = %+v", tt.access, got)
		}
		info := authenticatedRequest(t, h, http.MethodGet, "control.localhost", "/api/auth", got.Token, nil)
		if info.Code != http.StatusOK || !strings.Contains(info.Body.String(), `"label":"Kitchen laptop"`) {
			t.Fatalf("access %q: auth = %d %s", tt.access, info.Code, info.Body)
		}
		create := authenticatedRequest(t, h, http.MethodPost, "control.localhost", "/api/pages", got.Token, strings.NewReader(`{}`))
		if create.Code != tt.create {
			t.Fatalf("access %q: create = %d, want %d", tt.access, create.Code, tt.create)
		}
		if _, body := owner.get("/admin/tokens"); !strings.Contains(body, "<h2><bdi>Kitchen laptop</bdi></h2>") || strings.Contains(body, "Open invites") {
			t.Fatalf("device list = %s", body)
		}
		requireSpent(t, join(t, h, secret))
	}
}

func TestInviteSecretIsShownOnceAndStoredOnlyAsAHash(t *testing.T) {
	path := filepath.Join(t.TempDir(), "pages.db")
	st, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	h := newDeviceTestServer(t, st)
	owner := newOwner(t, h)
	secret := owner.invite("name", "Kitchen laptop", "access", "full")
	if _, body := owner.get("/admin/tokens"); strings.Contains(body, secret) || !strings.Contains(body, "Open invites") || !strings.Contains(body, "Expires in 24 hours") {
		t.Fatalf("devices after making an invite = %s", body)
	}
	files, _ := filepath.Glob(path + "*")
	hashed := false
	for _, name := range files {
		data, err := os.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		if bytes.Contains(data, []byte(secret)) {
			t.Fatalf("%s holds the secret", filepath.Base(name))
		}
		hashed = hashed || bytes.Contains(data, []byte(hashHighEntropy(secret)))
	}
	if !hashed {
		t.Fatal("the hash was not found either, so this test reads the wrong files")
	}
}

func TestOpeningAnInviteLinkSpendsNothing(t *testing.T) {
	h := newPasskeyTestServer(t)
	secret := newOwner(t, h).invite("name", "Kitchen laptop")
	for range 3 {
		response := doRequest(t, h, http.MethodGet, "control.localhost", "/join", nil, nil, "")
		var body bytes.Buffer
		body.ReadFrom(response.Body)
		if response.StatusCode != http.StatusOK || len(response.Cookies()) != 0 || !strings.Contains(body.String(), "waymark join") || strings.Contains(body.String(), "<form") {
			t.Fatalf("open = %d, cookies %v, %s", response.StatusCode, response.Cookies(), body.String())
		}
	}
	if status := doRequest(t, h, http.MethodGet, "pages.localhost", "/join", nil, nil, "").StatusCode; status != http.StatusMisdirectedRequest {
		t.Fatalf("the content origin answered /join with %d", status)
	}
	if got := join(t, h, secret); got.status != http.StatusOK {
		t.Fatalf("join after opening the link = %+v", got)
	}
}

func TestOnlyTheOwnerCanMakeListOrCancelInvites(t *testing.T) {
	h := newPasskeyTestServer(t)
	owner := newOwner(t, h)
	token := join(t, h, owner.invite("name", "Full computer", "access", "full")).Token
	owner.invite("name", "Waiting")
	cancel := "/admin/invites/" + openInvites(t, h)[0].ID + "/cancel"
	paths := []string{"/admin/invites", cancel}

	visitor := newTestBrowser(t, h)
	for _, path := range paths {
		if status, _ := visitor.post(path, "name", "x"); status != http.StatusSeeOther {
			t.Errorf("%s without an owner session = %d", path, status)
		}
	}
	// A device token is no owner session, even with full access.
	for _, tt := range [][2]string{{http.MethodGet, "/admin/tokens"}, {http.MethodPost, paths[0]}, {http.MethodPost, paths[1]}} {
		response := authenticatedRequest(t, h, tt[0], "control.localhost", tt[1], token, strings.NewReader("name=x"))
		if response.Code != http.StatusSeeOther || strings.Contains(response.Body.String(), "Waiting") {
			t.Errorf("%s %s with a device token = %d", tt[0], tt[1], response.Code)
		}
	}
	for _, tt := range []struct{ csrf, origin string }{{"", testControl}, {visitor.csrf, testControl}, {owner.csrf, "http://pages.localhost"}, {owner.csrf, "null"}, {owner.csrf, ""}} {
		for _, path := range paths {
			form := url.Values{"csrf": {tt.csrf}, "name": {"x"}}
			response := doRequest(t, h, http.MethodPost, "control.localhost", path, strings.NewReader(form.Encode()), owner.cookie, tt.origin)
			if response.StatusCode != http.StatusForbidden {
				t.Errorf("%s with csrf %q origin %q = %d", path, tt.csrf, tt.origin, response.StatusCode)
			}
		}
	}
	if invites := openInvites(t, h); len(invites) != 1 || invites[0].DeviceLabel != "Waiting" {
		t.Fatalf("invites = %+v", invites)
	}
}

func TestCancelledAndExpiredInvitesAreRefused(t *testing.T) {
	h := newPasskeyTestServer(t)
	owner := newOwner(t, h)
	secret := owner.invite("name", "Cancelled")
	id := openInvites(t, h)[0].ID
	for range 2 { // cancelling twice is harmless
		if status, _ := owner.post("/admin/invites/" + id + "/cancel"); status != http.StatusSeeOther {
			t.Fatalf("cancel = %d", status)
		}
	}
	requireSpent(t, join(t, h, secret))
	for _, wrong := range []string{"", "wrong", secret, hashHighEntropy(secret)} {
		requireSpent(t, join(t, h, wrong))
	}

	made := func(ago time.Duration) string {
		h.now = func() time.Time { return time.Now().Add(-ago) }
		defer func() { h.now = time.Now }()
		return owner.invite("name", fmt.Sprint(ago))
	}
	expired, last := made(24*time.Hour+time.Second), made(24*time.Hour-time.Minute)
	if _, body := owner.get("/admin/tokens"); strings.Contains(body, "24h0m1s") || !strings.Contains(body, "Expires in less than an hour") {
		t.Fatalf("open invites = %s", body)
	}
	requireSpent(t, join(t, h, expired))
	if got := join(t, h, last); got.status != http.StatusOK {
		t.Fatalf("join in the last minute = %+v", got)
	}
}

func TestSimultaneousJoinsGiveOneToken(t *testing.T) {
	h := newPasskeyTestServer(t)
	secret := newOwner(t, h).invite("name", "Kitchen laptop")
	results := make([]joined, 8)
	var wg sync.WaitGroup
	for i := range results {
		wg.Add(1)
		go func() {
			defer wg.Done()
			results[i] = join(t, h, secret)
		}()
	}
	wg.Wait()
	tokens := 0
	for _, got := range results {
		if got.Token != "" {
			tokens++
		}
	}
	stored, err := h.store.ListAPITokens()
	if err != nil || tokens != 1 || len(stored) != 1 {
		t.Fatalf("tokens given %d, stored %d, %v", tokens, len(stored), err)
	}
}

func TestJoinIsRateLimitedAndOpenInvitesAreCapped(t *testing.T) {
	h := newPasskeyTestServer(t)
	owner := newOwner(t, h)
	for i := range 20 {
		owner.invite("name", fmt.Sprint("Computer ", i))
	}
	status, body := owner.post("/admin/invites", "name", "One more")
	if status != http.StatusConflict || !strings.Contains(body, "Cancel one first") || inviteCommand.MatchString(body) {
		t.Fatalf("invite 21 = %d %s", status, body)
	}
	owner.post("/admin/invites/" + openInvites(t, h)[0].ID + "/cancel")
	secret := owner.invite("name", "One more")

	resetLimits(t, h)
	for i := range 20 {
		if got := join(t, h, "wrong"); got.status != http.StatusBadRequest {
			t.Fatalf("try %d = %+v", i+1, got)
		}
	}
	if got := join(t, h, secret); got.status != http.StatusTooManyRequests || got.Token != "" {
		t.Fatalf("try 21 = %+v", got)
	}
	resetLimits(t, h)
	if got := join(t, h, secret); got.status != http.StatusOK {
		t.Fatalf("the limited try used up the invite: %+v", got)
	}
}

func TestInviteNeedsAName(t *testing.T) {
	h := newPasskeyTestServer(t)
	owner := newOwner(t, h)
	for _, name := range []string{"", "  ", "\u200b\u202e", strings.Repeat("é", 61)} {
		if status, body := owner.post("/admin/invites", "name", name); status != http.StatusBadRequest || !strings.Contains(body, `aria-invalid="true"`) {
			t.Errorf("name %q = %d %s", name, status, body)
		}
	}
	if invites := openInvites(t, h); len(invites) != 0 {
		t.Fatalf("invites = %+v", invites)
	}
	// Leaving the page after making an invite and coming back shows the list.
	if response := doRequest(t, h, http.MethodGet, "control.localhost", "/admin/invites", nil, owner.cookie, ""); response.StatusCode != http.StatusSeeOther || response.Header.Get("Location") != "/admin/tokens" {
		t.Fatalf("GET /admin/invites = %d %q", response.StatusCode, response.Header.Get("Location"))
	}
}
