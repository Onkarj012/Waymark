package main

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestMain(m *testing.M) {
	openBrowser = func(string) error { return errors.New("tests must not open a browser") }
	os.Exit(m.Run())
}

// loginServer is an instance that approves every device at once.
type loginServer struct {
	*httptest.Server
	link        string              // overrides the approval link
	access      map[string][]string // working tokens and their scopes
	revokeFails bool
	control     string            // overrides the control address it reports
	redirect    map[string]string // paths that answer with a redirect
	inviteScope string
	joinError   string
	secrets     []string // every invite secret sent here
	labels      []string
	received    []string // every token sent here
	revoked     []string
	savedAt     []string // the token in config.json when a revoke arrived
}

func newLoginServer(t *testing.T) *loginServer {
	t.Helper()
	t.Setenv("WAYMARK_CONFIG_DIR", t.TempDir())
	t.Setenv("WAYMARK_URL", "")
	t.Setenv("WAYMARK_TOKEN", "")
	s := &loginServer{access: map[string][]string{}}
	s.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		token := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		if token != "" {
			s.received = append(s.received, token)
		}
		if target := s.redirect[r.URL.Path]; target != "" {
			http.Redirect(w, r, target, http.StatusPermanentRedirect)
			return
		}
		switch r.URL.Path {
		case "/.well-known/waymark":
			json.NewEncoder(w).Encode(discoveryResponse{ControlURL: firstNonEmpty(s.control, s.URL), ContentURL: s.URL, DeviceAuthorization: true})
		case "/api/auth/join":
			var body map[string]string
			json.NewDecoder(r.Body).Decode(&body)
			s.secrets = append(s.secrets, body["secret"])
			switch s.joinError {
			case "":
				json.NewEncoder(w).Encode(map[string]any{"access_token": "invite-token", "token_type": "Bearer", "expires_in": 90 * 86400, "scope": s.inviteScope, "device_label": "Kitchen laptop\x1b[2J"})
				return
			case "not found":
				http.NotFound(w, r)
				return
			case "rate_limited":
				w.WriteHeader(http.StatusTooManyRequests)
			default:
				w.WriteHeader(http.StatusBadRequest)
			}
			json.NewEncoder(w).Encode(map[string]string{"error": s.joinError})
		case "/api/auth/device/code":
			var body struct {
				Label string `json:"device_label"`
			}
			json.NewDecoder(r.Body).Decode(&body)
			s.labels = append(s.labels, body.Label)
			link := s.link
			if link == "" {
				link = s.URL + "/activate?code=ABCD-EFGH"
			}
			w.WriteHeader(http.StatusCreated)
			json.NewEncoder(w).Encode(deviceCodeResponse{DeviceCode: "device-code", UserCode: "ABCD-EFGH", VerificationURI: s.URL + "/activate", VerificationURIComplete: link, ExpiresIn: 30, Interval: 1})
		case "/api/auth/device/token":
			json.NewEncoder(w).Encode(map[string]any{"access_token": "new-token"})
		case "/api/auth":
			scopes, ok := s.access[token]
			if !ok {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			json.NewEncoder(w).Encode(map[string]any{"ok": true, "credential_type": "device_token", "scopes": scopes, "label": "Asha's laptop"})
		case "/api/auth/revoke":
			saved, _ := loadConfig()
			s.revoked, s.savedAt = append(s.revoked, token), append(s.savedAt, saved.Token)
			if s.revokeFails {
				w.WriteHeader(http.StatusInternalServerError)
				return
			}
			io.WriteString(w, `{"revoked":true}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(s.Close)
	return s
}

func (s *loginServer) address() string { return strings.TrimPrefix(s.URL, "http://") }

// capture runs a command and returns what it wrote to stdout and stderr.
func capture(t *testing.T, run func() error) (string, error) {
	t.Helper()
	output, err := os.CreateTemp(t.TempDir(), "output")
	if err != nil {
		t.Fatal(err)
	}
	defer output.Close()
	stdout, stderr := os.Stdout, os.Stderr
	os.Stdout, os.Stderr = output, output
	defer func() { os.Stdout, os.Stderr = stdout, stderr }()
	runErr := run()
	data, err := os.ReadFile(output.Name())
	if err != nil {
		t.Fatal(err)
	}
	return string(data), runErr
}

func stubBrowser(t *testing.T, open func(string) error) {
	t.Helper()
	previous := openBrowser
	openBrowser = open
	t.Cleanup(func() { openBrowser = previous })
}

func login(t *testing.T, args ...string) (string, error) {
	t.Helper()
	return capture(t, func() error { return cmdLogin(args) })
}

func TestLoginTakesTheAddressAsAnArgument(t *testing.T) {
	s := newLoginServer(t)
	for _, args := range [][]string{{s.address()}, {s.URL + "/"}, {"--server", s.URL}} {
		if out, err := login(t, args...); err != nil || !strings.Contains(out, "Logged in to "+s.URL) {
			t.Errorf("login %q: %v\n%s", args, err, out)
		}
	}
	for _, args := range [][]string{{"--server", s.URL, s.address()}, {s.address(), s.address()}} {
		if _, err := login(t, args...); err == nil {
			t.Errorf("login %q succeeded", args)
		}
	}
	t.Setenv("WAYMARK_URL", s.URL)
	if out, err := login(t, "--force"); err != nil {
		t.Errorf("login with WAYMARK_URL: %v\n%s", err, out)
	}
}

func TestLoginAddress(t *testing.T) {
	for value, want := range map[string]string{
		"pages.example.com":         "https://pages.example.com",
		"Pages.Example.com:8443/":   "https://pages.example.com:8443",
		"https://pages.example.com": "https://pages.example.com",
		"localhost:8080":            "http://localhost:8080",
		"pages.localhost:8080":      "http://pages.localhost:8080",
		"127.0.0.1:8080":            "http://127.0.0.1:8080",
		"[::1]:8080":                "http://[::1]:8080",
		"http://pages.example.com":  "",
		"pages.example.com/p/abc":   "",
		"user@pages.example.com":    "",
		"ftp://pages.example.com":   "",
		"":                          "",
	} {
		got, err := loginAddress(value)
		if (err == nil) != (want != "") || got != want {
			t.Errorf("loginAddress(%q) = %q, %v, want %q", value, got, err, want)
		}
	}
}

func TestLoginPrintsTheLinkAndCodeBeforeOpeningTheBrowser(t *testing.T) {
	s := newLoginServer(t)
	link := s.URL + "/activate?code=ABCD-EFGH"
	opened, printedFirst := "", false
	stubBrowser(t, func(got string) error {
		opened = got
		data, _ := os.ReadFile(os.Stdout.Name())
		printedFirst = strings.Contains(string(data), link) && strings.Contains(string(data), "Code: ABCD-EFGH")
		return errors.New("no display") // must not stop the login
	})
	if out, err := login(t, s.address()); err != nil || opened != link || !printedFirst {
		t.Fatalf("opened %q, printed first %t, %v\n%s", opened, printedFirst, err, out)
	}
	opened = ""
	if out, err := login(t, "--no-browser", "--force", s.address()); err != nil || opened != "" || !strings.Contains(out, link) {
		t.Fatalf("--no-browser opened %q, %v\n%s", opened, err, out)
	}
}

func TestLoginOpensOnlyLinksOnTheControlOrigin(t *testing.T) {
	s := newLoginServer(t)
	opened := ""
	stubBrowser(t, func(link string) error { opened = link; return nil })
	for link, want := range map[string]string{
		"https://evil.example/activate?code=ABCD-EFGH": "",
		"javascript:alert(1)":                          "",
		"file:///etc/passwd":                           "",
		"//evil.example/activate":                      "",
		strings.Replace(s.URL, "http://", "http://evil.example@", 1) + "/": "",
		s.URL + ".evil.example/activate":                                   "",
		s.URL + `/activate?code=A"&calc.exe $(id)`:                         s.URL + "/activate?calc.exe+%24%28id%29=&code=A%22",
	} {
		opened, s.link = "", link
		if out, err := login(t, "--force", s.address()); err != nil || opened != want {
			t.Errorf("link %q opened %q, want %q, %v\n%s", link, opened, want, err, out)
		}
	}
}

func TestDeviceLabel(t *testing.T) {
	for _, tt := range []struct{ plain, hostname, want string }{
		{"Asha’s laptop", "Ashas-laptop.local", "Asha’s laptop"},
		{" \n", "Ashas-laptop.local", "Ashas-laptop"},
		{"", "build-01.example.com", "build-01.example.com"},
		{"a\x1b[31mb", "", "a[31mb"},
		{"", "", "this computer"},
		{strings.Repeat("é", 100), "", strings.Repeat("é", 60)},
	} {
		if got := deviceLabel(tt.plain, tt.hostname); got != tt.want {
			t.Errorf("deviceLabel(%q, %q) = %q, want %q", tt.plain, tt.hostname, got, tt.want)
		}
	}
	s := newLoginServer(t)
	login(t, s.address())
	login(t, "--force", "--device-name", "CI, my-repo", s.address())
	if len(s.labels) != 2 || strings.HasPrefix(s.labels[0], "waymark on ") || s.labels[1] != "CI, my-repo" {
		t.Errorf("labels = %q", s.labels)
	}
}

func TestLoginStopsWhenThisComputerIsAlreadyConnected(t *testing.T) {
	full, readOnly := []string{"pages:read", "pages:write"}, []string{"pages:read"}
	for _, tt := range []struct {
		name   string
		access []string // nil means the saved token no longer works
		args   []string
		stops  bool
	}{
		{"same access", full, nil, true},
		{"same read-only access", readOnly, []string{"--read-only"}, true},
		{"--force", full, []string{"--force"}, false},
		{"read-only wants full access", readOnly, nil, false},
		{"full wants read-only access", full, []string{"--read-only"}, false},
		{"access ended", nil, nil, false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			s := newLoginServer(t)
			if tt.access != nil {
				s.access["old-token"] = tt.access
			}
			if err := saveConfig(config{URL: s.URL, Token: "old-token"}); err != nil {
				t.Fatal(err)
			}
			out, err := login(t, append(tt.args, s.address())...)
			if err != nil {
				t.Fatal(err)
			}
			saved, _ := loadConfig()
			if tt.stops {
				if len(s.labels) != 0 || saved.Token != "old-token" || len(s.revoked) != 0 || !strings.Contains(out, "already connected") || !strings.Contains(out, "--force") {
					t.Fatalf("did not stop: %d requests, token %q\n%s", len(s.labels), saved.Token, out)
				}
				return
			}
			if saved.Token != "new-token" {
				t.Fatalf("saved %q\n%s", saved.Token, out)
			}
			if tt.access == nil {
				if len(s.revoked) != 0 {
					t.Fatalf("revoked access that had already ended: %q", s.revoked)
				}
			} else if !slices.Equal(s.revoked, []string{"old-token"}) || !slices.Equal(s.savedAt, []string{"new-token"}) {
				t.Fatalf("revoked %q while the saved token was %q", s.revoked, s.savedAt)
			}
			if strings.Contains(out, "warning") {
				t.Fatalf("unexpected warning:\n%s", out)
			}
		})
	}
}

func TestLoginSucceedsWhenOldAccessCannotBeRemoved(t *testing.T) {
	s := newLoginServer(t)
	s.access["old-token"], s.revokeFails = []string{"pages:read"}, true
	if err := saveConfig(config{URL: s.URL, Token: "old-token"}); err != nil {
		t.Fatal(err)
	}
	out, err := login(t, s.address())
	if saved, _ := loadConfig(); err != nil || saved.Token != "new-token" || !strings.Contains(out, "warning") || !strings.Contains(out, s.URL+"/admin/tokens") {
		t.Fatalf("%v, saved %q\n%s", err, saved.Token, out)
	}
}

func TestLoginKeepsAccessToAnotherInstancePrivate(t *testing.T) {
	other := newLoginServer(t)
	s := newLoginServer(t)
	if err := saveConfig(config{URL: other.URL, Token: "other-token"}); err != nil {
		t.Fatal(err)
	}
	if out, err := login(t, s.address()); err != nil || len(s.received)+len(other.received) != 0 {
		t.Fatalf("%v, tokens sent to the new instance %q and the old one %q\n%s", err, s.received, other.received, out)
	}
}

func TestStatusAndDoctorExplainRenewal(t *testing.T) {
	const renews = "stays connected while you use it, and ends after 90 days unused"
	for _, days := range []int{90, 0} { // 0 is a server without renewal
		fixture := newDoctorFixture(t)
		soon := time.Now().Add(time.Hour).UTC().Truncate(time.Second)
		fixture.override = func(w http.ResponseWriter, r *http.Request, control bool) bool {
			if !control || r.URL.Path != "/api/auth" {
				return false
			}
			body := map[string]any{"ok": true, "credential_type": "device_token", "scopes": []string{"pages:read"}, "expires_at": soon}
			if days > 0 {
				body["renewal_days"] = days
			}
			json.NewEncoder(w).Encode(body)
			return true
		}
		t.Setenv("WAYMARK_URL", fixture.control.URL)
		status, err := capture(t, func() error { return cmdStatus(nil) })
		if err != nil {
			t.Fatal(err)
		}
		doctor, err := runDoctor(t)
		if err != nil {
			t.Fatal(err)
		}
		output, err := runDoctor(t, "--json")
		if err != nil {
			t.Fatal(err)
		}
		report := decodeDoctorReport(t, output)
		if report.SchemaVersion != 1 || report.Credential == nil || !report.Credential.ExpiresAt.Equal(soon) {
			t.Errorf("%d days: JSON contract changed: %s", days, output)
		}
		if days == 0 {
			requireDoctorCheck(t, report, "credential-expiry", "warn")
			if !strings.Contains(status, "Expires:") || strings.Contains(status+doctor+output, "stays connected") || strings.Contains(output, "renewal_days") {
				t.Errorf("without renewal:\n%s%s%s", status, doctor, output)
			}
			continue
		}
		requireDoctorCheck(t, report, "credential-expiry", "pass")
		if !strings.Contains(status, renews) || strings.Contains(status, "Expires:") || !strings.Contains(doctor, renews) || strings.Contains(doctor, "expires:") || !strings.Contains(output, `"renewal_days": 90`) {
			t.Errorf("with renewal:\n%s%s%s", status, doctor, output)
		}
	}
}

// Every other command uses WAYMARK_TOKEN over the saved token, so a login would
// report success and change nothing, or revoke the token they still use.
func TestLoginStopsWhenAnEnvironmentTokenWouldOverrideIt(t *testing.T) {
	for _, args := range [][]string{nil, {"--force"}} {
		s := newLoginServer(t)
		s.access["saved-token"] = []string{"pages:read", "pages:write"}
		if err := saveConfig(config{URL: s.URL, Token: "saved-token"}); err != nil {
			t.Fatal(err)
		}
		t.Setenv("WAYMARK_TOKEN", "saved-token")
		err := cmdLogin(append(args, s.URL))
		if err == nil || !strings.Contains(err.Error(), "unset WAYMARK_TOKEN") {
			t.Errorf("login %v = %v, want advice to unset WAYMARK_TOKEN", args, err)
		}
		saved, _ := loadConfig()
		if saved.Token != "saved-token" || len(s.revoked) != 0 || len(s.received) != 0 || len(s.labels) != 0 {
			t.Errorf("login %v changed access: saved %q, revoked %v, sent %v, requested %v", args, saved.Token, s.revoked, s.received, s.labels)
		}
	}
}
