package web

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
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

const (
	testControl = "http://control.localhost"
	userPresent = 0x01
	userChecked = 0x04 // the UV flag: PIN, fingerprint, or face
)

// testAuthenticator signs WebAuthn answers like a real device. Its fields can
// be changed to produce answers a server must refuse.
type testAuthenticator struct {
	key    *ecdsa.PrivateKey
	id     []byte
	count  uint32
	origin string
	rpID   string
	flags  byte
}

func newTestAuthenticator(t *testing.T) *testAuthenticator {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	id := make([]byte, 32)
	if _, err := rand.Read(id); err != nil {
		t.Fatal(err)
	}
	return &testAuthenticator{key: key, id: id, origin: testControl, rpID: "control.localhost", flags: userPresent | userChecked}
}

func b64(value []byte) string { return base64.RawURLEncoding.EncodeToString(value) }

func (a *testAuthenticator) clientData(kind, challenge string) []byte {
	data, _ := json.Marshal(map[string]any{"type": kind, "challenge": challenge, "origin": a.origin, "crossOrigin": false})
	return data
}

func (a *testAuthenticator) authData(extraFlags byte) []byte {
	hash := sha256.Sum256([]byte(a.rpID))
	a.count++
	return binary.BigEndian.AppendUint32(append(hash[:], a.flags|extraFlags), a.count)
}

func (a *testAuthenticator) answer(response map[string]string) string {
	data, _ := json.Marshal(map[string]any{
		"id": b64(a.id), "rawId": b64(a.id), "type": "public-key", "response": response, "clientExtensionResults": map[string]any{},
	})
	return string(data)
}

func (a *testAuthenticator) create(challenge string) string {
	point, _ := a.key.PublicKey.Bytes()
	auth := a.authData(0x40)
	auth = append(auth, make([]byte, 16)...)
	auth = binary.BigEndian.AppendUint16(auth, uint16(len(a.id)))
	auth = append(auth, a.id...)
	auth = append(auth, 0xa5, 1, 2, 3, 0x26, 0x20, 1, 0x21, 0x58, 0x20)
	auth = append(auth, point[1:33]...)
	auth = append(auth, 0x22, 0x58, 0x20)
	auth = append(auth, point[33:]...)
	object := append([]byte("\xa3\x63fmt\x64none\x67attStmt\xa0\x68authData\x58"), byte(len(auth)))
	return a.answer(map[string]string{
		"clientDataJSON": b64(a.clientData("webauthn.create", challenge)), "attestationObject": b64(append(object, auth...)),
	})
}

func (a *testAuthenticator) get(challenge string) string {
	client := a.clientData("webauthn.get", challenge)
	auth := a.authData(0)
	clientHash := sha256.Sum256(client)
	digest := sha256.Sum256(append(bytes.Clone(auth), clientHash[:]...))
	signature, _ := ecdsa.SignASN1(rand.Reader, a.key, digest[:])
	return a.answer(map[string]string{
		"clientDataJSON": b64(client), "authenticatorData": b64(auth), "signature": b64(signature), "userHandle": b64([]byte("waymark-owner")),
	})
}

// testBrowser is one browser with its own session on the control origin.
type testBrowser struct {
	t      *testing.T
	h      *Server
	cookie *http.Cookie
	csrf   string
}

func resetLimits(t *testing.T, h *Server) {
	t.Helper()
	if _, err := h.store.PruneRateLimits(time.Now().Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
}

func newTestBrowser(t *testing.T, h *Server) *testBrowser {
	t.Helper()
	resetLimits(t, h) // each test browser stands for a new source
	response := doRequest(t, h, http.MethodGet, "control.localhost", "/admin/login", nil, nil, "")
	body, _ := io.ReadAll(response.Body)
	return &testBrowser{t: t, h: h, cookie: response.Cookies()[0], csrf: extractCSRF(t, string(body))}
}

// keep stores a new session cookie, as a browser does.
func (b *testBrowser) keep(response *http.Response) {
	for _, cookie := range response.Cookies() {
		b.cookie, b.csrf = cookie, b.h.csrfToken(cookie.Value)
	}
}

func (b *testBrowser) post(path string, fields ...string) (int, string) {
	b.t.Helper()
	form := url.Values{"csrf": {b.csrf}}
	for i := 0; i < len(fields); i += 2 {
		form.Set(fields[i], fields[i+1])
	}
	response := doRequest(b.t, b.h, http.MethodPost, "control.localhost", path, strings.NewReader(form.Encode()), b.cookie, testControl)
	b.keep(response)
	body, _ := io.ReadAll(response.Body)
	return response.StatusCode, string(body)
}

func (b *testBrowser) get(path string) (int, string) {
	b.t.Helper()
	response := doRequest(b.t, b.h, http.MethodGet, "control.localhost", path, nil, b.cookie, "")
	body, _ := io.ReadAll(response.Body)
	return response.StatusCode, string(body)
}

func (b *testBrowser) signedIn() bool {
	status, _ := b.get("/admin/tokens")
	return status == http.StatusOK
}

func (b *testBrowser) challenge(path string) string {
	b.t.Helper()
	status, body := b.post(path)
	var options struct {
		Challenge string `json:"challenge"`
	}
	if status != http.StatusOK || json.Unmarshal([]byte(body), &options) != nil || options.Challenge == "" {
		b.t.Fatalf("%s = %d %s", path, status, body)
	}
	return options.Challenge
}

func (b *testBrowser) useOwnerLink() {
	b.t.Helper()
	if status, body := b.post("/admin/owner-link", "secret", newOwnerSecret(b.t, b.h.store)); status != http.StatusSeeOther {
		b.t.Fatalf("owner link = %d %s", status, body)
	}
}

func (b *testBrowser) addPasskey(a *testAuthenticator, label string) {
	b.t.Helper()
	answer := a.create(b.challenge("/admin/passkeys/options"))
	if status, body := b.post("/admin/passkeys", "label", label, "credential", answer); status != http.StatusSeeOther {
		b.t.Fatalf("add passkey = %d %s", status, body)
	}
}

func newOwnerSecret(t *testing.T, st *store.Store) string {
	t.Helper()
	link, err := CreateOwnerLink(st, testControl)
	if err != nil {
		t.Fatal(err)
	}
	secret, found := strings.CutPrefix(link, testControl+"/admin/owner-link#")
	if !found {
		t.Fatalf("owner link = %q", link)
	}
	return secret
}

func newPasskeyTestServer(t *testing.T) *Server {
	t.Helper()
	st, err := store.Open(filepath.Join(t.TempDir(), "pages.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	return newDeviceTestServer(t, st)
}

func passkeyIDs(t *testing.T, h *Server) []string {
	t.Helper()
	passkeys, err := h.store.ListPasskeys()
	if err != nil {
		t.Fatal(err)
	}
	ids := []string{}
	for _, p := range passkeys {
		ids = append(ids, p.ID)
	}
	return ids
}

func TestOwnerLinkSignsInOnceAndOpeningItSpendsNothing(t *testing.T) {
	h := newPasskeyTestServer(t)
	secret := newOwnerSecret(t, h.store)
	first, second := newTestBrowser(t, h), newTestBrowser(t, h)
	for range 3 {
		if status, _ := first.get("/admin/owner-link"); status != http.StatusOK {
			t.Fatalf("open = %d", status)
		}
	}
	if first.signedIn() {
		t.Fatal("opening the page signed in")
	}
	if status, _ := first.post("/admin/owner-link", "secret", secret); status != http.StatusSeeOther || !first.signedIn() {
		t.Fatalf("first use = %d", status)
	}
	if status, body := second.post("/admin/owner-link", "secret", secret); status != http.StatusUnauthorized || second.signedIn() || !strings.Contains(body, "already used or has expired") {
		t.Fatalf("second use = %d %s", status, body)
	}
}

func TestOwnerLinkRefusesExpiredAndWrongSecrets(t *testing.T) {
	h := newPasskeyTestServer(t)
	secret := newOwnerSecret(t, h.store)
	b := newTestBrowser(t, h)
	for _, wrong := range []string{"", "wrong", secret[:42], hashHighEntropy(secret)} {
		if status, _ := b.post("/admin/owner-link", "secret", wrong); status != http.StatusUnauthorized || b.signedIn() {
			t.Fatalf("secret %q = %d", wrong, status)
		}
	}
	h.now = func() time.Time { return time.Now().Add(10*time.Minute + time.Second) }
	if status, _ := b.post("/admin/owner-link", "secret", secret); status != http.StatusUnauthorized || b.signedIn() {
		t.Fatalf("expired link = %d", status)
	}
}

func TestOwnerLinkNeedsOriginAndCSRF(t *testing.T) {
	h := newPasskeyTestServer(t)
	secret := newOwnerSecret(t, h.store)
	b := newTestBrowser(t, h)
	for _, tt := range []struct{ csrf, origin string }{{b.csrf, "http://pages.localhost"}, {b.csrf, ""}, {"bad", testControl}} {
		form := url.Values{"csrf": {tt.csrf}, "secret": {secret}}
		response := doRequest(t, h, http.MethodPost, "control.localhost", "/admin/owner-link", strings.NewReader(form.Encode()), b.cookie, tt.origin)
		if response.StatusCode != http.StatusForbidden {
			t.Fatalf("csrf %q origin %q = %d", tt.csrf, tt.origin, response.StatusCode)
		}
	}
	if status, _ := b.post("/admin/owner-link", "secret", secret); status != http.StatusSeeOther {
		t.Fatalf("refused posts used up the link: %d", status)
	}
}

func TestSimultaneousOwnerLinkUsesGiveOneSession(t *testing.T) {
	h := newPasskeyTestServer(t)
	secret := newOwnerSecret(t, h.store)
	browsers := []*testBrowser{}
	for range 8 {
		browsers = append(browsers, newTestBrowser(t, h))
	}
	var wg sync.WaitGroup
	for _, b := range browsers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			b.post("/admin/owner-link", "secret", secret)
		}()
	}
	wg.Wait()
	signedIn := 0
	for _, b := range browsers {
		if b.signedIn() {
			signedIn++
		}
	}
	if signedIn != 1 {
		t.Fatalf("signed-in sessions = %d, want 1", signedIn)
	}
}

func TestPasskeySignInAndPasscodeRefusal(t *testing.T) {
	h := newPasskeyTestServer(t)
	// The passcode works before the first passkey, and that session survives.
	cookie, csrf := adminLogin(t, h)
	early := &testBrowser{t: t, h: h, cookie: cookie, csrf: csrf}
	device := newTestAuthenticator(t)
	early.addPasskey(device, "Laptop <b>")
	if !early.signedIn() {
		t.Fatal("adding a passkey ended the passcode session")
	}
	if _, body := early.get("/admin/passkeys"); !strings.Contains(body, "Laptop &lt;b&gt;") {
		t.Fatalf("passkey list = %s", body)
	}

	b := newTestBrowser(t, h)
	if _, body := b.get("/admin/login"); strings.Contains(body, `name="passcode"`) || !strings.Contains(body, "Sign in with a passkey") {
		t.Fatalf("sign-in page = %s", body)
	}
	right, rightBody := b.post("/admin/login", "passcode", "admin-secret")
	wrong, wrongBody := b.post("/admin/login", "passcode", "guess")
	if right != http.StatusForbidden || b.signedIn() || !strings.Contains(rightBody, "no longer signs you in") {
		t.Fatalf("passcode after a passkey = %d %s", right, rightBody)
	}
	if wrong != right || wrongBody != rightBody {
		t.Fatal("the refusal reveals whether the passcode was right")
	}

	answer := device.get(b.challenge("/admin/login/passkey/options"))
	form := url.Values{"csrf": {b.csrf}, "credential": {answer}, "next": {"/activate?code=ABCD-EFGH"}}
	response := doRequest(t, h, http.MethodPost, "control.localhost", "/admin/login/passkey", strings.NewReader(form.Encode()), b.cookie, testControl)
	b.keep(response)
	if response.StatusCode != http.StatusSeeOther || response.Header.Get("Location") != "/activate?code=ABCD-EFGH" || !b.signedIn() {
		t.Fatalf("passkey sign-in = %d %q", response.StatusCode, response.Header.Get("Location"))
	}
}

func TestPasskeySignInRefusals(t *testing.T) {
	h := newPasskeyTestServer(t)
	device := newTestAuthenticator(t)
	admin := newTestBrowser(t, h)
	admin.useOwnerLink()
	admin.addPasskey(device, "Laptop")
	const options, login = "/admin/login/passkey/options", "/admin/login/passkey"

	refused := func(t *testing.T, b *testBrowser, answer string) {
		t.Helper()
		if status, body := b.post(login, "credential", answer); status != http.StatusUnauthorized || b.signedIn() {
			t.Fatalf("sign-in = %d %s", status, body)
		}
	}
	for name, change := range map[string]func(*testAuthenticator){
		"wrong origin":         func(a *testAuthenticator) { a.origin = "http://pages.localhost" },
		"wrong port":           func(a *testAuthenticator) { a.origin = testControl + ":8080" },
		"wrong RP ID":          func(a *testAuthenticator) { a.rpID = "localhost" },
		"no user verification": func(a *testAuthenticator) { a.flags = userPresent },
		"wrong key":            func(a *testAuthenticator) { a.key = newTestAuthenticator(t).key },
		"unknown passkey":      func(a *testAuthenticator) { a.id = newTestAuthenticator(t).id },
		"copied passkey":       func(a *testAuthenticator) { a.count = 0 },
	} {
		t.Run(name, func(t *testing.T) {
			b, changed := newTestBrowser(t, h), *device
			change(&changed)
			refused(t, b, changed.get(b.challenge(options)))
		})
	}
	t.Run("wrong challenge", func(t *testing.T) {
		b := newTestBrowser(t, h)
		b.challenge(options)
		refused(t, b, device.get(b64(make([]byte, 32))))
	})
	t.Run("no challenge", func(t *testing.T) {
		refused(t, newTestBrowser(t, h), device.get(b64(make([]byte, 32))))
	})
	t.Run("another session's challenge", func(t *testing.T) {
		b := newTestBrowser(t, h)
		refused(t, b, device.get(newTestBrowser(t, h).challenge(options)))
	})
	t.Run("expired challenge", func(t *testing.T) {
		b := newTestBrowser(t, h)
		answer := device.get(b.challenge(options))
		h.now = func() time.Time { return time.Now().Add(5*time.Minute + time.Second) }
		defer func() { h.now = time.Now }()
		refused(t, b, answer)
	})
	t.Run("reused challenge", func(t *testing.T) {
		b := newTestBrowser(t, h)
		challenge := b.challenge(options)
		refused(t, b, "{}") // a failed attempt uses the challenge up too
		refused(t, b, device.get(challenge))
	})
	t.Run("missing CSRF token", func(t *testing.T) {
		b := newTestBrowser(t, h)
		b.csrf = ""
		for _, path := range []string{options, login} {
			if status, _ := b.post(path); status != http.StatusForbidden {
				t.Fatalf("%s = %d", path, status)
			}
		}
	})
	t.Run("the unchanged passkey still works", func(t *testing.T) {
		b := newTestBrowser(t, h)
		if status, body := b.post(login, "credential", device.get(b.challenge(options))); status != http.StatusSeeOther {
			t.Fatalf("sign-in = %d %s", status, body)
		}
	})
}

func TestPasskeyRegistrationRefusals(t *testing.T) {
	h := newPasskeyTestServer(t)
	const options, add = "/admin/passkeys/options", "/admin/passkeys"
	for name, change := range map[string]func(*testAuthenticator){
		"wrong origin":         func(a *testAuthenticator) { a.origin = "http://pages.localhost" },
		"wrong RP ID":          func(a *testAuthenticator) { a.rpID = "localhost" },
		"no user verification": func(a *testAuthenticator) { a.flags = userPresent },
	} {
		t.Run(name, func(t *testing.T) {
			b, device := newTestBrowser(t, h), newTestAuthenticator(t)
			b.useOwnerLink()
			change(device)
			if status, _ := b.post(add, "label", "x", "credential", device.create(b.challenge(options))); status != http.StatusBadRequest {
				t.Fatalf("status = %d", status)
			}
		})
	}
	t.Run("wrong, reused and expired challenges", func(t *testing.T) {
		b, device := newTestBrowser(t, h), newTestAuthenticator(t)
		b.useOwnerLink()
		challenge := b.challenge(options)
		for _, value := range []string{b64(make([]byte, 32)), challenge} {
			if status, _ := b.post(add, "label", "x", "credential", device.create(value)); status != http.StatusBadRequest {
				t.Fatalf("status = %d", status)
			}
		}
		answer := device.create(b.challenge(options))
		h.now = func() time.Time { return time.Now().Add(5*time.Minute + time.Second) }
		defer func() { h.now = time.Now }()
		if status, _ := b.post(add, "label", "x", "credential", answer); status != http.StatusBadRequest {
			t.Fatalf("expired status = %d", status)
		}
	})
	t.Run("a sign-in challenge", func(t *testing.T) {
		b := newTestBrowser(t, h)
		b.useOwnerLink()
		if status, _ := b.post(add, "label", "x", "credential", newTestAuthenticator(t).create(b.challenge("/admin/login/passkey/options"))); status != http.StatusBadRequest {
			t.Fatalf("status = %d", status)
		}
	})
	if ids := passkeyIDs(t, h); len(ids) != 0 {
		t.Fatalf("refused passkeys were stored: %v", ids)
	}
}

func TestPasskeyChangesNeedAnOwnerSessionAndCSRF(t *testing.T) {
	h := newPasskeyTestServer(t)
	admin := newTestBrowser(t, h)
	admin.useOwnerLink()
	admin.addPasskey(newTestAuthenticator(t), "One")
	admin.addPasskey(newTestAuthenticator(t), "Two")
	ids := passkeyIDs(t, h)
	paths := []string{"/admin/passkeys/options", "/admin/passkeys", "/admin/passkeys/" + ids[0] + "/remove"}

	visitor := newTestBrowser(t, h)
	for _, path := range paths {
		if status, _ := visitor.post(path, "label", "x"); status != http.StatusSeeOther {
			t.Fatalf("%s without an owner session = %d", path, status)
		}
	}
	for _, tt := range []struct{ csrf, origin string }{{"", testControl}, {visitor.csrf, testControl}, {admin.csrf, "http://pages.localhost"}} {
		for _, path := range paths {
			form := url.Values{"csrf": {tt.csrf}, "label": {"x"}}
			response := doRequest(t, h, http.MethodPost, "control.localhost", path, strings.NewReader(form.Encode()), admin.cookie, tt.origin)
			if response.StatusCode != http.StatusForbidden {
				t.Fatalf("%s with csrf %q origin %q = %d", path, tt.csrf, tt.origin, response.StatusCode)
			}
		}
	}
	if got := passkeyIDs(t, h); len(got) != 2 {
		t.Fatalf("passkeys = %v", got)
	}
}

func TestLastPasskeyCannotBeRemoved(t *testing.T) {
	h := newPasskeyTestServer(t)
	b := newTestBrowser(t, h)
	b.useOwnerLink()
	b.addPasskey(newTestAuthenticator(t), "One")
	first := passkeyIDs(t, h)[0]
	if status, body := b.post("/admin/passkeys/" + first + "/remove"); status != http.StatusConflict || !strings.Contains(body, "Add another passkey") {
		t.Fatalf("remove last = %d %s", status, body)
	}
	b.addPasskey(newTestAuthenticator(t), "Two")
	if status, _ := b.post("/admin/passkeys/" + first + "/remove"); status != http.StatusSeeOther {
		t.Fatalf("remove with a spare = %d", status)
	}
	if ids := passkeyIDs(t, h); len(ids) != 1 || ids[0] == first {
		t.Fatalf("passkeys = %v", ids)
	}
}

func TestPasskeyFromAnOldControlAddress(t *testing.T) {
	h := newPasskeyTestServer(t)
	if err := h.store.AddPasskey(store.Passkey{ID: "old", CredentialID: "b2xk", PublicKey: "a2V5", RPID: "old.example.com", Label: "Old", CreatedAt: time.Now()}); err != nil {
		t.Fatal(err)
	}
	b := newTestBrowser(t, h)
	if status, _ := b.post("/admin/login", "passcode", "admin-secret"); status != http.StatusForbidden {
		t.Fatalf("changing the address brought the passcode back: %d", status)
	}
	b.useOwnerLink()
	if status, _ := b.post("/admin/passkeys/old/remove"); status != http.StatusConflict {
		t.Fatalf("remove the only passkey = %d", status)
	}
	b.addPasskey(newTestAuthenticator(t), "New")
	if _, body := b.get("/admin/passkeys"); !strings.Contains(body, "Made for old.example.com") {
		t.Fatalf("passkey list = %s", body)
	}
	for _, id := range passkeyIDs(t, h) {
		want := http.StatusConflict // the only one that works here
		if id == "old" {
			want = http.StatusSeeOther
		}
		if status, _ := b.post("/admin/passkeys/" + id + "/remove"); status != want {
			t.Fatalf("remove %s = %d, want %d", id, status, want)
		}
	}
}

func TestNewSignInRoutesAreRateLimited(t *testing.T) {
	h := newPasskeyTestServer(t)
	admin := newTestBrowser(t, h)
	admin.useOwnerLink()
	for path, limit := range map[string]int{
		"/admin/owner-link": 10, "/admin/login/passkey": 10, "/admin/login/passkey/options": 30, "/admin/passkeys": 20, "/admin/passkeys/none/remove": 20,
	} {
		resetLimits(t, h)
		for i := range limit {
			if status, _ := admin.post(path); status == http.StatusTooManyRequests {
				t.Fatalf("%s limited after %d", path, i)
			}
		}
		if status, _ := admin.post(path); status != http.StatusTooManyRequests {
			t.Fatalf("%s request %d = %d, want 429", path, limit+1, status)
		}
	}
}

func TestSignInScriptIsTheOnlyScript(t *testing.T) {
	h := newPasskeyTestServer(t)
	b := newTestBrowser(t, h)
	response := doRequest(t, h, http.MethodGet, "control.localhost", "/admin/sign-in.js", nil, nil, "")
	if response.StatusCode != http.StatusOK || response.Header.Get("Content-Type") != "text/javascript; charset=utf-8" {
		t.Fatalf("script = %d %q", response.StatusCode, response.Header.Get("Content-Type"))
	}
	if doRequest(t, h, http.MethodGet, "pages.localhost", "/admin/sign-in.js", nil, nil, "").StatusCode != http.StatusMisdirectedRequest {
		t.Fatal("the content origin serves the sign-in script")
	}
	b.useOwnerLink()
	for _, path := range []string{"/admin/login", "/admin/owner-link", "/admin/passkeys", "/admin/tokens", "/activate"} {
		_, body := b.get(path)
		if scripts := regexp.MustCompile(`<script[^>]*>`).FindAllString(body, -1); len(scripts) != 1 || scripts[0] != `<script src="/admin/sign-in.js" defer>` {
			t.Fatalf("%s scripts = %v", path, scripts)
		}
	}
}

// A database made before passkeys has the tables of the first two Workers
// migrations, except rate_limits, which the Go server didn't have yet.
func TestDatabaseFromBeforePasskeysKeepsItsDevicesAndSessions(t *testing.T) {
	path := filepath.Join(t.TempDir(), "old.db")
	old, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"0001_init.sql", "0002_assets.sql"} {
		schema, err := os.ReadFile("../../workers/migrations/" + name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := old.Exec(string(schema)); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := old.Exec(`DROP TABLE rate_limits`); err != nil {
		t.Fatal(err)
	}
	const created, expires = "2026-12-01T00:00:00Z", "2100-01-01T00:00:00Z"
	hasher := &Server{adminPasscode: "admin-secret"}
	if _, err := old.Exec(`INSERT INTO api_tokens (id, token_hash, display_prefix, device_label, scopes, created_at, expires_at) VALUES ('t', ?, 'waymark_t', 'Old laptop', 'pages:read', ?, ?)`,
		hashHighEntropy("waymark_t.secret"), created, expires); err != nil {
		t.Fatal(err)
	}
	if _, err := old.Exec(`INSERT INTO admin_sessions (id, session_hash, authenticated, created_at, expires_at) VALUES ('s', ?, 1, ?, ?)`,
		hasher.hashLowEntropy("old-session"), created, expires); err != nil {
		t.Fatal(err)
	}
	old.Close()

	st, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	h := newDeviceTestServer(t, st)
	check := func() {
		t.Helper()
		if got := authenticatedRequest(t, h, http.MethodGet, "control.localhost", "/api/auth", "waymark_t.secret", nil); got.Code != http.StatusOK {
			t.Fatalf("old device token = %d", got.Code)
		}
		if b := (&testBrowser{t: t, h: h, cookie: &http.Cookie{Name: "waymark_admin", Value: "old-session"}}); !b.signedIn() {
			t.Fatal("old owner session was signed out")
		}
	}
	check()
	adminLogin(t, h) // the passcode still works on an upgraded instance
	b := newTestBrowser(t, h)
	b.useOwnerLink()
	b.addPasskey(newTestAuthenticator(t), "Laptop")
	check()
}

func TestAnonymousVisitorsCannotLockOutTheOwner(t *testing.T) {
	h := newPasskeyTestServer(t)
	now := time.Now()
	for i := range 300 {
		id := fmt.Sprint("visitor-", i)
		_ = h.store.CreateAdminSession(store.AdminSession{ID: id, SessionHash: id, CreatedAt: now, ExpiresAt: now.Add(15 * time.Minute)})
	}
	page := doRequest(t, h, http.MethodGet, "control.localhost", "/admin/owner-link", nil, nil, "")
	if page.StatusCode != http.StatusOK {
		t.Fatalf("owner link page = %d", page.StatusCode)
	}
	b := &testBrowser{t: t, h: h}
	b.keep(page)
	b.useOwnerLink()
	if !b.signedIn() {
		t.Fatal("the owner could not sign in")
	}
}

func TestPasskeyAddedDuringAPasscodeSignInRefusesIt(t *testing.T) {
	// The passkey is committed at the handler's first clock read, then its
	// second, up to the last one, just before the sign-in.
	for read := 1; ; read++ {
		h := newPasskeyTestServer(t)
		b := newTestBrowser(t, h)
		reads := 0
		h.now = func() time.Time {
			if reads++; reads == read {
				if err := h.store.AddPasskey(store.Passkey{ID: "first", CredentialID: "Zmlyc3Q", PublicKey: "a2V5", RPID: h.rpID, Label: "First", CreatedAt: time.Now()}); err != nil {
					t.Error(err)
				}
			}
			return time.Now()
		}
		status, body := b.post("/admin/login", "passcode", "admin-secret")
		if reads < read {
			break
		}
		if status != http.StatusForbidden || !strings.Contains(body, "no longer signs you in") || b.signedIn() {
			t.Fatalf("passkey added at clock read %d: passcode sign-in = %d %s", read, status, body)
		}
	}
}

func TestSignInReplacesTheSessionCookie(t *testing.T) {
	h := newPasskeyTestServer(t)
	device := newTestAuthenticator(t)
	for _, tt := range []struct {
		name, path string
		fields     func(*testBrowser) []string
	}{
		{"passcode", "/admin/login", func(*testBrowser) []string { return []string{"passcode", "admin-secret"} }},
		{"owner link", "/admin/owner-link", func(b *testBrowser) []string { return []string{"secret", newOwnerSecret(t, h.store)} }},
		{"passkey", "/admin/login/passkey", func(b *testBrowser) []string {
			return []string{"credential", device.get(b.challenge("/admin/login/passkey/options"))}
		}},
	} {
		b := newTestBrowser(t, h)
		old := *b
		if status, body := b.post(tt.path, tt.fields(b)...); status != http.StatusSeeOther || !b.signedIn() {
			t.Fatalf("%s sign-in = %d %s", tt.name, status, body)
		}
		if old.signedIn() {
			t.Errorf("%s: the cookie from before sign-in is signed in", tt.name)
		}
		if status, _ := old.post("/admin/login", "passcode", "admin-secret"); status != http.StatusForbidden {
			t.Errorf("%s: the old cookie still has a session: %d", tt.name, status)
		}
		// A second tab has the new cookie but its page still has the old token.
		tab := testBrowser{t: t, h: h, cookie: b.cookie, csrf: old.csrf}
		for _, path := range []string{"/admin/login", "/admin/login/passkey/options", "/admin/owner-link", "/activate", "/admin/passkeys", "/admin/logout"} {
			if status, body := tab.post(path); status != http.StatusForbidden || !strings.Contains(body, "This page has expired.") {
				t.Errorf("%s: stale tab %s = %d %s", tt.name, path, status, body)
			}
		}
		if len(passkeyIDs(t, h)) == 0 && tt.name == "owner link" {
			b.addPasskey(device, "Laptop")
		}
	}
}

func requestFrom(h *Server, address, method, path, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, testControl+path, strings.NewReader(body))
	req.RemoteAddr = net.JoinHostPort(address, "4321")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestAFloodOfAddressesDoesNotResetAPasscodeLimit(t *testing.T) {
	h := newPasskeyTestServer(t)
	b := newTestBrowser(t, h)
	for i := range 5 {
		if status, _ := b.post("/admin/login", "passcode", "guess"); status != http.StatusUnauthorized {
			t.Fatalf("guess %d = %d", i+1, status)
		}
	}
	if status, _ := b.post("/admin/login", "passcode", "guess"); status != http.StatusTooManyRequests {
		t.Fatalf("sixth guess = %d", status)
	}
	for i := range 4200 {
		requestFrom(h, fmt.Sprintf("2001:db8:%x:%x::1", i>>8, i&255), http.MethodPost, "/api/auth/device/token", "{}")
	}
	if status, _ := b.post("/admin/login", "passcode", "guess"); status != http.StatusTooManyRequests {
		t.Fatalf("guess after the flood = %d, want 429", status)
	}
}

func TestSessionExpiringDuringASignInIsRefused(t *testing.T) {
	h := newPasskeyTestServer(t)
	device := newTestAuthenticator(t)
	at := func(offset time.Duration) func() time.Time {
		return func() time.Time { return time.Now().Add(offset) }
	}
	for _, tt := range []struct {
		name, path string
		fields     func(*testBrowser) []string
	}{
		{"passcode", "/admin/login", func(*testBrowser) []string { return []string{"passcode", "admin-secret"} }},
		{"owner link", "/admin/owner-link", func(*testBrowser) []string { return []string{"secret", newOwnerSecret(t, h.store)} }},
		{"passkey", "/admin/login/passkey", func(b *testBrowser) []string {
			return []string{"credential", device.get(b.challenge("/admin/login/passkey/options"))}
		}},
	} {
		if tt.name == "passkey" {
			h.now = time.Now
			owner := newTestBrowser(t, h)
			owner.useOwnerLink()
			owner.addPasskey(device, "Laptop")
		}
		// The session has one minute left. It runs out at the handler's first
		// clock read, then its second, and so on, which covers every step.
		for read := 1; ; read++ {
			h.now = at(-14 * time.Minute)
			b := newTestBrowser(t, h)
			h.now = time.Now
			fields := tt.fields(b)
			reads := 0
			h.now = func() time.Time {
				if reads++; reads >= read {
					return time.Now().Add(2 * time.Minute)
				}
				return time.Now()
			}
			status, _ := b.post(tt.path, fields...)
			if reads < read {
				break
			}
			if status == http.StatusSeeOther {
				t.Errorf("%s signed in although the session expired at clock read %d of %d", tt.name, read, reads)
			}
		}
	}
}

func TestSourcesAreCountedByIPv4AddressOrIPv6Network(t *testing.T) {
	h := newPasskeyTestServer(t)
	// workers/test/passkeys.test.ts has the same list.
	for address, counted := range map[string]string{
		"198.51.100.7":                 "198.51.100.7",
		"::ffff:198.51.100.7":          "198.51.100.7",
		"::ffff:c633:6407":             "198.51.100.7",
		"2001:db8:1:2::1":              "2001:db8:1:2::/64",
		"2001:DB8:1:2:ffff:ffff::9":    "2001:db8:1:2::/64",
		"2001:db8:1:3::1":              "2001:db8:1:3::/64",
		"2001:db8::1":                  "2001:db8:0:0::/64",
		"2001:db8:0:0:1:2:3:4":         "2001:db8:0:0::/64",
		"64:ff9b:0:0:0:0:198.51.100.7": "64:ff9b:0:0::/64",
		"::1":                          "0:0:0:0::/64",
	} {
		req := httptest.NewRequest(http.MethodGet, "/", nil)
		req.RemoteAddr = net.JoinHostPort(address, "4321")
		if key, _ := h.requestSource(req); key != h.hashLowEntropy(counted) {
			t.Errorf("%s is not counted as %s", address, counted)
		}
	}
	for i := range 10 {
		if rec := requestFrom(h, fmt.Sprintf("2001:db8:1:2::%x", i), http.MethodGet, "/admin/login", ""); rec.Code != http.StatusOK {
			t.Fatalf("page %d = %d", i+1, rec.Code)
		}
	}
	if rec := requestFrom(h, "2001:db8:1:2:a:b:c:d", http.MethodGet, "/admin/login", ""); rec.Code != http.StatusTooManyRequests {
		t.Errorf("eleventh page from one /64 = %d, want 429", rec.Code)
	}
	if rec := requestFrom(h, "2001:db8:1:3::1", http.MethodGet, "/admin/login", ""); rec.Code != http.StatusOK {
		t.Errorf("page from another /64 = %d", rec.Code)
	}
}
