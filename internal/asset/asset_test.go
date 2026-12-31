package asset

import (
	"strings"
	"testing"
)

func TestContentTypeAcceptsSupportedNames(t *testing.T) {
	cases := map[string]string{
		"chart.png":          "image/png",
		"Hero_Shot-2.JPG":    "image/jpeg",
		"scene.glb":          "model/gltf-binary",
		"data.v2.json":       "application/json; charset=utf-8",
		"Inter.woff2":        "font/woff2",
		"three.module.mjs":   "text/javascript; charset=utf-8",
		"env.hdr":            "image/vnd.radiance",
		"walkthrough.webm":   "video/webm",
		"0-first.csv":        "text/csv; charset=utf-8",
		"model.gltf":         "model/gltf+json; charset=utf-8",
		"geometry.bin":       "application/octet-stream",
		"vector-diagram.svg": "image/svg+xml",
	}
	for name, want := range cases {
		got, err := ContentType(name)
		if err != nil {
			t.Fatalf("ContentType(%q) error: %v", name, err)
		}
		if got != want {
			t.Fatalf("ContentType(%q) = %q, want %q", name, got, want)
		}
	}
}

func TestContentTypeRejectsUnsafeOrUnknownNames(t *testing.T) {
	for _, name := range []string{
		"", ".hidden.png", "-dash.png", "dir/file.png", "..\\x.png", "space name.png",
		"noext", "trailing.", "page.html", "page.htm", "doc.pdf", "run.exe", "ünicode.png",
		strings.Repeat("a", MaxNameBytes) + ".png",
	} {
		if _, err := ContentType(name); err == nil {
			t.Fatalf("ContentType(%q) accepted an invalid name", name)
		}
	}
}
