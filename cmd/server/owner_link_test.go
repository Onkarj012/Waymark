package main

import (
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/Onkarj012/Waymark/internal/store"
)

var linkPattern = regexp.MustCompile(`http://control\.localhost:8080/admin/owner-link#([A-Za-z0-9_-]{43})`)

func ownerLinkEnv(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "waymark.db")
	st, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	st.Close()
	t.Setenv("DB_PATH", path)
	t.Setenv("CONTROL_BASE_URL", "http://control.localhost:8080")
	return path
}

func TestOwnerLinkPrintsOnlyWhenItCannotOpenABrowserOrWhenAsked(t *testing.T) {
	path := ownerLinkEnv(t)
	opened := ""
	works := func(link string) error { opened = link; return nil }
	fails := func(string) error { return errors.New("no display") }

	var out strings.Builder
	if err := ownerLink(nil, &out, works); err != nil {
		t.Fatal(err)
	}
	if linkPattern.MatchString(out.String()) || strings.Contains(out.String(), "#") || !linkPattern.MatchString(opened) {
		t.Fatalf("opened %q, output %q", opened, out.String())
	}

	out.Reset()
	if err := ownerLink(nil, &out, fails); err != nil {
		t.Fatal(err)
	}
	if !linkPattern.MatchString(out.String()) {
		t.Fatalf("no link printed without a browser: %q", out.String())
	}

	opened = ""
	out.Reset()
	if err := ownerLink([]string{"--print"}, &out, works); err != nil {
		t.Fatal(err)
	}
	match := linkPattern.FindStringSubmatch(out.String())
	if match == nil || opened != "" {
		t.Fatalf("--print opened %q, output %q", opened, out.String())
	}
	for _, name := range []string{path, path + "-wal"} {
		if data, err := os.ReadFile(name); err == nil && strings.Contains(string(data), match[1]) {
			t.Fatalf("%s contains the raw link secret", name)
		}
	}
}

func TestOwnerLinkNeedsTheServersDatabase(t *testing.T) {
	path := filepath.Join(t.TempDir(), "missing.db")
	t.Setenv("DB_PATH", path)
	t.Setenv("CONTROL_BASE_URL", "http://control.localhost:8080")
	err := ownerLink(nil, &strings.Builder{}, func(string) error { return nil })
	if err == nil || !strings.Contains(err.Error(), "no Waymark database") {
		t.Fatalf("error = %v", err)
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("a missing database was created")
	}
}
