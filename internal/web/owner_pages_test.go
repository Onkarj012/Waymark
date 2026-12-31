package web

import (
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/Onkarj012/Waymark/internal/store"
)

const testPolicy = "default-src 'none'; script-src http://control.localhost/admin/sign-in.js; connect-src 'self'; style-src 'self'; font-src 'self'; img-src http://control.localhost/favicon.svg; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"

func requestDevice(t *testing.T, h *Server, id, label, scopes string, created time.Time) string {
	t.Helper()
	code := (id + "23456789")[:8]
	grant := store.DeviceAuthorization{ID: id, DeviceCodeHash: id, DeviceSecretHash: id, UserCodeHash: h.hashLowEntropy(code), DeviceLabel: label, Scopes: scopes, SourceKey: id, SourceHint: "203.0.113.x", CreatedAt: created, ExpiresAt: created.Add(10 * time.Minute), PollIntervalSeconds: 5}
	if err := h.store.CreateDeviceAuthorization(grant, 5, 50); err != nil {
		t.Fatal(err)
	}
	return code[:4] + "-" + code[4:]
}

func requireAll(t *testing.T, body string, wants ...string) {
	t.Helper()
	for _, want := range wants {
		if !strings.Contains(body, want) {
			t.Errorf("the page %s is missing %q", regexp.MustCompile(`<h1.*</h1>`).FindString(body), want)
		}
	}
}

func TestApprovalSaysWhatTheComputerCanDo(t *testing.T) {
	h := newPasskeyTestServer(t)
	owner := newOwner(t, h)
	for _, tt := range []struct{ id, scopes, decision, access, can, after string }{
		{"FULL", "pages:read pages:write", "approved", "Full access", "It will be able to change or delete every page.", "It can publish now."},
		{"READ", "pages:read", "approved", "Read-only", "It will be able to open and list every page, but not change them.", "It can open pages now."},
		{"DENY", "pages:read", "denied", "Read-only", "", "It has no access to your pages."},
	} {
		code := requestDevice(t, h, tt.id, "Asha's laptop", tt.scopes, time.Now().Add(-2*time.Minute-time.Second))
		_, body := owner.get("/activate?code=" + strings.ToLower(strings.ReplaceAll(code, "-", "")))
		requireAll(t, body, "Approve <bdi>Asha&#39;s laptop</bdi>?", tt.access, tt.can, "2 minutes ago", "203.0.113.x", `<p class="code">`+code+`</p>`,
			`name="decision" value="approved"`, `name="decision" value="denied"`)
		status, body := owner.post("/activate", "code", code, "decision", tt.decision)
		if status != http.StatusOK {
			t.Fatalf("%s = %d", tt.decision, status)
		}
		requireAll(t, body, "<bdi>Asha&#39;s laptop</bdi>", tt.after, `href="/admin/tokens"`)
		// The same decision again finds nothing to decide.
		if status, body := owner.post("/activate", "code", code, "decision", tt.decision); status != http.StatusBadRequest || !strings.Contains(body, "That code is invalid or expired.") {
			t.Fatalf("repeat = %d %s", status, body)
		}
	}
}

func TestDevicesShowsOnlyWhatHasAccess(t *testing.T) {
	h := newPasskeyTestServer(t)
	owner := newOwner(t, h)
	_, body := owner.get("/admin/tokens")
	requireAll(t, body, "No computer can use your Waymark yet.")

	now := time.Now()
	for id, expires := range map[string]time.Time{"active": now.Add(time.Hour), "old": now.Add(time.Hour), "revoked": now.Add(time.Hour), "expired": now.Add(-time.Second)} {
		created := now.Add(-time.Minute)
		if id == "old" {
			created = now.Add(-80 * day)
		}
		addToken(t, h, id, created, expires)
	}
	if err := h.store.RevokeAPIToken("revoked", now); err != nil {
		t.Fatal(err)
	}
	_, body = owner.get("/admin/tokens")
	requireAll(t, body, "These two computers can use your Waymark.", "<bdi>active</bdi>", "<bdi>old</bdi>", "Not used yet",
		"<strong>Not used for 80 days.</strong>", "Pages it published stay up.", "<details")
	if strings.Contains(body, "revoked") || strings.Contains(body, "expired") {
		t.Errorf("devices without access are listed: %s", body)
	}
}

// The Remove button promises both of these.
func TestRemovingAComputerEndsItsAccessAndKeepsItsPages(t *testing.T) {
	h := newPasskeyTestServer(t)
	owner := newOwner(t, h)
	token := join(t, h, owner.invite("name", "Laptop", "access", "full")).Token
	created := authenticatedRequest(t, h, http.MethodPost, "control.localhost", "/api/pages", token,
		strings.NewReader(`{"title":"T","raw":true,"html":"<!doctype html><html><head><title>T</title><meta name=\"viewport\" content=\"width=device-width\"></head><body>Hi</body></html>"}`))
	path := regexp.MustCompile(`/p/\w+`).FindString(created.Body.String())
	if created.Code != http.StatusCreated || path == "" {
		t.Fatalf("create = %d %s", created.Code, created.Body)
	}
	tokens, _ := h.store.ListAPITokens()
	if status, _ := owner.post("/admin/tokens/" + tokens[0].ID + "/revoke"); status != http.StatusSeeOther {
		t.Fatalf("remove = %d", status)
	}
	if got := authenticatedRequest(t, h, http.MethodGet, "control.localhost", "/api/auth", token, nil); got.Code != http.StatusUnauthorized {
		t.Errorf("access after removal = %d", got.Code)
	}
	if page := doRequest(t, h, http.MethodGet, "pages.localhost", path, nil, nil, ""); page.StatusCode != http.StatusOK {
		t.Errorf("page after removal = %d", page.StatusCode)
	}
}

func TestNamesFromOtherPeopleCannotFakeThePage(t *testing.T) {
	h := newPasskeyTestServer(t)
	owner := newOwner(t, h)
	// workers/test/owner-pages.test.ts has the same list.
	for i, tt := range []struct{ name, shown string }{
		{`</h1><script>alert(1)</script>`, `&lt;/h1&gt;&lt;script&gt;alert(1)&lt;/script&gt;`},
		{"abc\u202e\u2066def\u200b", "abcdef"},
		{"מחשב של אשה", "מחשב של אשה"},
		{"क्\u200dष", "क्\u200dष"}, // a joiner that Marathi and Hindi need
		{"line\none", "line one"},
		{"\u202e\u200b", "Unnamed"},
		{strings.Repeat("W", 120), strings.Repeat("W", 120)},
	} {
		code := requestDevice(t, h, string(rune('A'+i))+"AAA", tt.name, "pages:read", time.Now())
		_, body := owner.get("/activate?code=" + code)
		requireAll(t, body, ">Approve <bdi>"+tt.shown+"</bdi>?</h1>")
		if got := strings.Count(body, "<script"); got != 1 {
			t.Errorf("%q: %d scripts", tt.name, got)
		}
	}
}

func TestEverySignedInPageHasTheSameWayAround(t *testing.T) {
	h := newPasskeyTestServer(t)
	visitor, owner := newTestBrowser(t, h), newOwner(t, h)
	code := requestDevice(t, h, "BARS", "Laptop", "pages:read", time.Now())
	parts := []string{`<a class="home" href="/admin/tokens"`, `>Devices`, `>Passkeys`, `action="/admin/logout"`}
	check := func(path, body string) {
		t.Helper()
		requireAll(t, body, parts...)
		if t.Failed() {
			t.Fatalf("on %s", path)
		}
	}
	for _, path := range []string{"/admin/tokens", "/admin/passkeys", "/activate", "/activate?code=WRONG", "/activate?code=" + code, "/admin/nothing"} {
		_, body := owner.get(path)
		check(path, body)
	}
	_, body := owner.post("/activate", "code", code, "decision", "approved")
	check("approved", body)
	owner.addPasskey(newTestAuthenticator(t), "Laptop")
	_, body = owner.get("/admin/passkeys")
	check("passkey list", body)
	for _, path := range []string{"/admin/login", "/admin/owner-link", "/join", "/admin/nothing"} {
		if _, body := visitor.get(path); strings.Contains(body, "Sign out") {
			t.Errorf("%s offers a visitor to sign out", path)
		}
	}
}

func TestPeopleNeverMeetAnUnstyledPage(t *testing.T) {
	h := newPasskeyTestServer(t)
	owner := newOwner(t, h)
	check := func(name string, response *http.Response, want int) {
		t.Helper()
		body, _ := io.ReadAll(response.Body)
		if response.StatusCode != want || response.Header.Get("Content-Type") != "text/html; charset=utf-8" || !strings.Contains(string(body), `href="/admin/style.css"`) || !strings.Contains(string(body), "<h1>") {
			t.Errorf("%s = %d %s\n%s", name, response.StatusCode, response.Header.Get("Content-Type"), body)
		}
	}
	get := func(path string) *http.Response {
		return doRequest(t, h, http.MethodGet, "control.localhost", path, nil, owner.cookie, "")
	}
	post := func(path, form, origin string) *http.Response {
		return doRequest(t, h, http.MethodPost, "control.localhost", path, strings.NewReader(form), owner.cookie, origin)
	}
	check("unknown page", get("/admin/nothing"), http.StatusNotFound)
	check("a form's address", get("/admin/logout"), http.StatusNotFound)
	check("the bare control address", get("/"), http.StatusMisdirectedRequest)
	check("a published page's path", get("/p/abcdefghijkl"), http.StatusMisdirectedRequest)
	check("wrong code", get("/activate?code=WRONG"), http.StatusOK)
	check("expired form", post("/activate", "csrf=old", testControl), http.StatusForbidden)
	check("another origin", post("/activate", "csrf="+owner.csrf, "http://pages.localhost"), http.StatusForbidden)
	check("broken form", post("/activate", "%zz", testControl), http.StatusBadRequest)
	check("no decision", post("/activate", "csrf="+owner.csrf, testControl), http.StatusBadRequest)
	for range 20 {
		get("/activate?code=WRONG")
	}
	check("too many codes", get("/activate?code=WRONG"), http.StatusTooManyRequests)
	visitor := newTestBrowser(t, h)
	for range 5 {
		visitor.post("/admin/login", "passcode", "guess")
	}
	form := strings.NewReader("passcode=guess&csrf=" + visitor.csrf)
	check("too many guesses", doRequest(t, h, http.MethodPost, "control.localhost", "/admin/login", form, visitor.cookie, testControl), http.StatusTooManyRequests)
	for range 10 {
		doRequest(t, h, http.MethodGet, "control.localhost", "/admin/login", nil, nil, "")
	}
	check("too many sessions", doRequest(t, h, http.MethodGet, "control.localhost", "/admin/login", nil, nil, ""), http.StatusTooManyRequests)
	h.store.Close()
	check("broken database", doRequest(t, h, http.MethodGet, "control.localhost", "/admin/login", nil, nil, ""), http.StatusInternalServerError)

	// Programs keep getting what they can read.
	if api := get("/api/nothing"); strings.Contains(api.Header.Get("Content-Type"), "html") {
		t.Errorf("API error is %s", api.Header.Get("Content-Type"))
	}
}

func TestControlPolicyFontAndStyles(t *testing.T) {
	h := newPasskeyTestServer(t)
	owner := newOwner(t, h)
	for _, path := range []string{"/admin/login", "/admin/tokens", "/admin/passkeys", "/activate", "/join", "/admin/nothing", "/"} {
		response := doRequest(t, h, http.MethodGet, "control.localhost", path, nil, owner.cookie, "")
		body, _ := io.ReadAll(response.Body)
		if got := response.Header.Get("Content-Security-Policy"); got != testPolicy {
			t.Errorf("%s policy = %q", path, got)
		}
		if response.Header.Get("Cache-Control") != "no-store" {
			t.Errorf("%s can be cached", path)
		}
		if inline := regexp.MustCompile(`(?i)<style|\sstyle=|\son\w+=|javascript:`).FindString(string(body)); inline != "" {
			t.Errorf("%s has inline %q", path, inline)
		}
	}
	for path, want := range map[string][2]string{
		"/admin/overpass.woff2":   {"font/woff2", "public, max-age=31536000, immutable"},
		"/admin/overpass-OFL.txt": {"text/plain; charset=utf-8", "public, max-age=31536000, immutable"},
		"/admin/style.css":        {"text/css; charset=utf-8", "no-store"},
		"/favicon.svg":            {"image/svg+xml", "public, max-age=86400"},
	} {
		response := doRequest(t, h, http.MethodGet, "control.localhost", path, nil, nil, "")
		if got := [2]string{response.Header.Get("Content-Type"), response.Header.Get("Cache-Control")}; response.StatusCode != http.StatusOK || got != want {
			t.Errorf("%s = %d %q", path, response.StatusCode, got)
		}
		if strings.HasPrefix(path, "/admin/") && doRequest(t, h, http.MethodGet, "pages.localhost", path, nil, nil, "").StatusCode != http.StatusMisdirectedRequest {
			t.Errorf("the content origin serves %s", path)
		}
	}
	font := doRequest(t, h, http.MethodGet, "control.localhost", "/admin/overpass.woff2", nil, nil, "")
	if data, _ := io.ReadAll(font.Body); !strings.HasPrefix(string(data), "wOF2") {
		t.Error("the font is not WOFF2")
	}
	css := doRequest(t, h, http.MethodGet, "control.localhost", "/admin/style.css", nil, nil, "")
	data, _ := io.ReadAll(css.Body)
	if urls := regexp.MustCompile(`url\([^)]*\)|@import`).FindAllString(string(data), -1); len(urls) != 1 || urls[0] != `url("overpass.woff2")` {
		t.Errorf("stylesheet loads %v", urls)
	}
}

func TestOwnerLinkHelpNamesThisServersCommand(t *testing.T) {
	h := newPasskeyTestServer(t)
	b := newTestBrowser(t, h)
	_, login := b.get("/admin/login")
	_, used := b.post("/admin/owner-link", "secret", "used")
	for _, body := range []string{login, used} {
		requireAll(t, body, "docker compose exec waymark /app/server owner-link", "server owner-link")
		if strings.Contains(body, "npm run") {
			t.Error("the Go server shows the Cloudflare command")
		}
	}
	requireAll(t, used, "This link no longer works", "Sign in with the passcode instead")
}

func TestSigningInAgainNeverLandsOnAFormsAddress(t *testing.T) {
	h := newPasskeyTestServer(t)
	visitor := newTestBrowser(t, h)
	// workers/test/owner-pages.test.ts has the same list.
	for path, want := range map[string]string{
		"/admin/invites": "/admin/tokens", "/admin/invites/x/cancel": "/admin/tokens", "/admin/tokens/x/revoke": "/admin/tokens",
		"/admin/passkeys/x/remove": "/admin/passkeys", "/activate": "/activate",
	} {
		response := doRequest(t, h, http.MethodPost, "control.localhost", path, strings.NewReader("csrf="+visitor.csrf), visitor.cookie, testControl)
		if got := response.Header.Get("Location"); got != "/admin/login?next="+url.QueryEscape(want) {
			t.Errorf("%s leads to %s", path, got)
		}
	}
}

func TestWorkingPasskeysComeFirst(t *testing.T) {
	h := newPasskeyTestServer(t)
	for i, host := range []string{"old.example.com", h.rpID} {
		if err := h.store.AddPasskey(store.Passkey{ID: host, CredentialID: host, PublicKey: "a", RPID: host, Label: host, CreatedAt: time.Now().Add(time.Duration(i) * time.Hour)}); err != nil {
			t.Fatal(err)
		}
	}
	_, body := newOwner(t, h).get("/admin/passkeys")
	if working, old := strings.Index(body, "<bdi>"+h.rpID), strings.Index(body, "<bdi>old.example.com"); working < 0 || old < working {
		t.Errorf("working passkey at %d, old one at %d", working, old)
	}
}

func TestTimesReadLikeSentences(t *testing.T) {
	now := time.Date(2026, 12, 31, 12, 0, 0, 0, time.UTC)
	// workers/test/owner-pages.test.ts has the same list.
	for then, want := range map[string]string{
		"2026-12-31T00:00:00Z": "Last used today",
		"2026-12-30T23:59:59Z": "Last used yesterday",
		"2026-12-28T12:00:00Z": "Last used 3 days ago",
		"2026-12-25T00:00:00Z": "Last used 6 days ago",
		"2026-12-24T23:00:00Z": "Last used Dec 24, 2026",
		"2027-01-01T00:00:00Z": "Last used today", // a clock that was ahead
	} {
		at, _ := time.Parse(time.RFC3339, then)
		if got := lastUsedText(&at, now); got != want {
			t.Errorf("%s = %q, want %q", then, got, want)
		}
	}
	for ago, want := range map[time.Duration]string{0: "Just now", 59 * time.Second: "Just now", time.Minute: "1 minute ago", 9*time.Minute + 59*time.Second: "9 minutes ago"} {
		if got := requestedText(now.Add(-ago), now); got != want {
			t.Errorf("%v = %q, want %q", ago, got, want)
		}
	}
	for left, want := range map[time.Duration]string{24 * time.Hour: "Expires in 24 hours", 23*time.Hour + time.Minute: "Expires in 23 hours", 90 * time.Minute: "Expires in 1 hour", time.Minute: "Expires in less than an hour"} {
		if got := expiresText(now.Add(left), now); got != want {
			t.Errorf("%v = %q, want %q", left, got, want)
		}
	}
}
