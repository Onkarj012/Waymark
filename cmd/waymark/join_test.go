package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

const testSecret = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNO-_"

func join(t *testing.T, args ...string) (string, error) {
	t.Helper()
	out, err := capture(t, func() error { return cmdJoin(args) })
	if strings.Contains(out, testSecret) || (err != nil && strings.Contains(err.Error(), testSecret)) {
		t.Errorf("join printed the secret:\n%s\n%v", out, err)
	}
	return out, err
}

// typed answers the next question on stdin. An empty answer is a closed stdin.
func typed(t *testing.T, answer string) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "stdin")
	if err := os.WriteFile(path, []byte(answer), 0o600); err != nil {
		t.Fatal(err)
	}
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	previous := os.Stdin
	os.Stdin = file
	t.Cleanup(func() { os.Stdin = previous; file.Close() })
}

func TestJoinSavesTheAccessAndSaysWhatItAllows(t *testing.T) {
	for scope, says := range map[string]string{
		"pages:read":             "It can list and open every page, but not change them.",
		"pages:read pages:write": "It can publish, change and delete every page.",
	} {
		s := newLoginServer(t)
		s.inviteScope = scope
		out, err := join(t, s.URL+"/join#"+testSecret)
		saved, _ := loadConfig()
		if err != nil || saved.Token != "invite-token" || saved.URL != s.URL {
			t.Fatalf("%v, saved %+v\n%s", err, saved, out)
		}
		if !slices.Equal(s.secrets, []string{testSecret}) {
			t.Fatalf("secrets sent = %q", s.secrets)
		}
		for _, want := range []string{"Kitchen laptop", says, "ends after 90 days unused"} {
			if !strings.Contains(out, want) {
				t.Errorf("output is missing %q:\n%s", want, out)
			}
		}
		if strings.Contains(out, "\x1b") {
			t.Error("a name from the server can rewrite the terminal")
		}
	}
}

func TestJoinRefusesLinksThatAreNotInvites(t *testing.T) {
	s := newLoginServer(t)
	for _, args := range [][]string{
		{}, {""}, {s.URL + "/join"}, {s.URL + "/join#"}, {s.URL + "/join#short"}, {s.URL + "/join#" + testSecret + "x"},
		{s.URL + "/admin/owner-link#" + testSecret}, {s.URL + "/#" + testSecret}, {s.URL + "/join?x=1#" + testSecret},
		{strings.Replace(s.URL, "http://", "http://user:pass@", 1) + "/join#" + testSecret},
		{"http://control.example.com/join#" + testSecret}, {"ftp://control.example.com/join#" + testSecret}, {testSecret},
		{s.URL + "/join#" + testSecret, "extra"},
	} {
		if out, err := join(t, args...); err == nil {
			t.Errorf("join %q succeeded\n%s", args, out)
		}
	}
	if len(s.secrets) != 0 {
		t.Fatalf("a refused link sent its secret: %q", s.secrets)
	}
}

func TestJoinSendsTheSecretOnlyToTheControlOrigin(t *testing.T) {
	s := newLoginServer(t)
	s.control = "https://control.example.com"
	if out, err := join(t, s.URL+"/join#"+testSecret); err == nil || !strings.Contains(err.Error(), "control address") {
		t.Errorf("join on another origin: %v\n%s", err, out)
	}

	s = newLoginServer(t)
	var followed []string
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { followed = append(followed, r.URL.Path) }))
	t.Cleanup(other.Close)
	for _, path := range []string{"/.well-known/waymark", "/api/auth/join"} {
		s.redirect = map[string]string{path: other.URL + path}
		if out, err := join(t, s.URL+"/join#"+testSecret); err == nil {
			t.Errorf("join followed a redirect of %s\n%s", path, out)
		}
	}
	if len(followed) != 0 || len(s.secrets) != 0 {
		t.Errorf("redirects followed: %q, secrets sent: %q", followed, s.secrets)
	}
}

func TestJoinStopsWhenAnEnvironmentTokenWouldOverrideIt(t *testing.T) {
	s := newLoginServer(t)
	t.Setenv("WAYMARK_TOKEN", "environment-token")
	if _, err := join(t, "--force", s.URL+"/join#"+testSecret); err == nil || !strings.Contains(err.Error(), "unset WAYMARK_TOKEN") {
		t.Errorf("join = %v, want advice to unset WAYMARK_TOKEN", err)
	}
	if len(s.secrets) != 0 || len(s.received) != 0 {
		t.Errorf("sent secrets %q, tokens %q", s.secrets, s.received)
	}
}

func TestJoinStopsWhenTheEnvironmentNamesAnotherInstance(t *testing.T) {
	s := newLoginServer(t)
	t.Setenv("WAYMARK_URL", "https://control.example.com")
	_, err := join(t, s.URL+"/join#"+testSecret)
	if err == nil || !strings.Contains(err.Error(), "unset WAYMARK_URL") || len(s.secrets) != 0 {
		t.Errorf("join = %v after sending %q, want advice to unset WAYMARK_URL and an unused invite", err, s.secrets)
	}
	t.Setenv("WAYMARK_URL", s.URL)
	if _, err := join(t, s.URL+"/join#"+testSecret); err != nil {
		t.Errorf("join with WAYMARK_URL naming the same instance: %v", err)
	}
}

func TestJoinAsksBeforeReplacingAccessToAnotherInstance(t *testing.T) {
	for _, tt := range []struct {
		name, answer string
		args         []string
		joins        bool
	}{
		{"yes", "y\n", nil, true},
		{"no", "n\n", nil, false},
		{"just enter", "\n", nil, false},
		{"nobody there", "", nil, false},
		{"--force", "", []string{"--force"}, true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			other := newLoginServer(t)
			s := newLoginServer(t)
			if err := saveConfig(config{URL: other.URL, Token: "other-token"}); err != nil {
				t.Fatal(err)
			}
			typed(t, tt.answer)
			out, err := join(t, append(tt.args, s.URL+"/join#"+testSecret)...)
			saved, _ := loadConfig()
			if tt.joins != (err == nil) || tt.joins != (saved.Token == "invite-token") || tt.joins != (len(s.secrets) == 1) {
				t.Fatalf("%v, saved %q, secrets sent %d\n%s", err, saved.Token, len(s.secrets), out)
			}
			if !tt.joins && (saved.Token != "other-token" || !strings.Contains(err.Error(), "still works")) {
				t.Errorf("saved %q, %v", saved.Token, err)
			}
			if len(s.received)+len(other.received) != 0 {
				t.Errorf("the other instance's token was sent: %q %q", s.received, other.received)
			}
		})
	}
}

func TestJoinRemovesReplacedAccessOnlyAfterSaving(t *testing.T) {
	s := newLoginServer(t)
	s.access["old-token"] = []string{"pages:read"}
	if err := saveConfig(config{URL: s.URL, Token: "old-token"}); err != nil {
		t.Fatal(err)
	}
	out, err := join(t, s.URL+"/join#"+testSecret)
	if err != nil || !strings.Contains(out, "replaced its earlier access") || !slices.Equal(s.revoked, []string{"old-token"}) || !slices.Equal(s.savedAt, []string{"invite-token"}) {
		t.Fatalf("%v, revoked %q while the saved token was %q\n%s", err, s.revoked, s.savedAt, out)
	}

	// A used invite must not cost the access this computer already has.
	s = newLoginServer(t)
	s.access["old-token"], s.joinError = []string{"pages:read"}, "invalid_invite"
	if err := saveConfig(config{URL: s.URL, Token: "old-token"}); err != nil {
		t.Fatal(err)
	}
	_, err = join(t, s.URL+"/join#"+testSecret)
	if saved, _ := loadConfig(); err == nil || saved.Token != "old-token" || len(s.revoked) != 0 {
		t.Fatalf("%v, saved %q, revoked %q", err, saved.Token, s.revoked)
	}
}

func TestJoinExplainsRefusals(t *testing.T) {
	for code, says := range map[string]string{
		"invalid_invite": "ask the owner for a new one",
		"rate_limited":   "15 minutes",
		"not found":      "upgrade",
	} {
		s := newLoginServer(t)
		s.joinError = code
		if _, err := join(t, s.URL+"/join#"+testSecret); err == nil || !strings.Contains(err.Error(), says) {
			t.Errorf("%s: %v, want %q", code, err, says)
		}
	}
}

func TestJoinKeepsTheInviteWhenItCouldNotSave(t *testing.T) {
	if os.Getuid() == 0 {
		t.Skip("root can write anywhere")
	}
	s := newLoginServer(t)
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "file"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("WAYMARK_CONFIG_DIR", filepath.Join(dir, "file", "waymark"))
	if _, err := join(t, s.URL+"/join#"+testSecret); err == nil {
		t.Error("join succeeded without a place to save")
	}
	readOnly := filepath.Join(dir, "read-only")
	if err := os.Mkdir(readOnly, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(readOnly, "config.json"), []byte("{}"), 0o400); err != nil {
		t.Fatal(err)
	}
	t.Setenv("WAYMARK_CONFIG_DIR", readOnly)
	if _, err := join(t, s.URL+"/join#"+testSecret); err == nil {
		t.Error("join succeeded with a config file it can't write")
	}
	if len(s.secrets) != 0 {
		t.Errorf("the invite was spent: %q", s.secrets)
	}
}
