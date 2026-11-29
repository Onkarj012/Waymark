package render

import (
	"strings"
	"testing"
)

func TestHostedPreservesWrapperBehavior(t *testing.T) {
	got := Hosted("Status <check>", "<section><p>Hello</p></section>")
	for _, want := range []string{
		`<html lang="en" data-theme="dark">`,
		`<title>Status &lt;check&gt;</title>`,
		`<link rel="stylesheet" href="/theme.css">`,
		`<link rel="icon" href="/favicon.svg" type="image/svg+xml">`,
		`<section><p>Hello</p></section>`,
		`<div class="reading-progress" aria-hidden="true"></div>`,
		`.section-nav a[href^='#']`,
		`<footer class="waymark-credit">`,
	} {
		if !strings.Contains(got, want) {
			t.Errorf("Hosted output missing %q", want)
		}
	}
	if strings.Contains(got, "prefers-color-scheme") || strings.Contains(got, "matchMedia") {
		t.Fatal("Hosted output still uses OS theme preference")
	}
}

func TestHostedThemeSelectionIsDarkFirstAndHonorsStoredLight(t *testing.T) {
	got := Hosted("Title", "<p>Body</p>")
	initStart := strings.Index(got, `<script>(function(){try{var t=localStorage.getItem("waymark-theme")`)
	bodyStart := strings.Index(got, "<body>")
	if initStart < 0 || initStart > bodyStart {
		t.Fatal("theme initialization must run in <head> before <body>")
	}
	if !strings.Contains(got, `if(t==="light")document.documentElement.removeAttribute("data-theme")`) {
		t.Fatal("stored light choice does not remove the dark default")
	}
	if !strings.Contains(got, `else if(t==="dark")document.documentElement.setAttribute("data-theme","dark")`) {
		t.Fatal("stored dark choice does not retain the dark theme")
	}
}

func validRawDocument(inner string) string {
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Title</title>
<style>body { margin: 0; }</style>
</head>
<body>
` + inner + `
</body>
</html>
`
}

func TestValidateRawDocumentAcceptsCompleteSelfContainedHTML(t *testing.T) {
	for _, inner := range []string{
		`<p>Hello</p>`,
		`<article class="plan"><section id="one"><h1>Plan</h1></section></article>`,
		`<figure><svg viewBox="0 0 10 10"><path d="M0 0L10 10"></path></svg></figure>`,
		`<!-- note --><p>Safe</p>`,
	} {
		if err := ValidateRawDocument(validRawDocument(inner)); err != nil {
			t.Errorf("ValidateRawDocument(valid inner %q) = %v", inner, err)
		}
	}
}

// Publishers choose how to style and script a page; the validator only checks
// document structure.
func TestValidateRawDocumentAcceptsAnyStylingApproach(t *testing.T) {
	head := `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>T</title>`
	for name, doc := range map[string]string{
		"tailwind cdn":     head + `<script src="https://cdn.tailwindcss.com"></script></head><body class="p-8"><h1 class="text-3xl">Hi</h1></body></html>`,
		"linked css":       head + `<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/water.css@2/out/water.css"></head><body><p>Hi</p></body></html>`,
		"three.js module":  head + `<script type="importmap">{"imports":{"three":"https://cdn.jsdelivr.net/npm/three/build/three.module.js"}}</script></head><body><canvas></canvas><script type="module">import * as THREE from "three";</script></body></html>`,
		"style in body":    head + `</head><body><style>p{color:red}</style><p>Hi</p></body></html>`,
		"unstyled":         head + `</head><body><p>Plain</p></body></html>`,
		"inline attribute": head + `</head><body style="margin:0"><p>Hi</p></body></html>`,
	} {
		if err := ValidateRawDocument(doc); err != nil {
			t.Errorf("ValidateRawDocument(%s) = %v", name, err)
		}
	}
}

func TestValidateRawDocumentRequiresDocumentStructure(t *testing.T) {
	full := validRawDocument("<p>Hi</p>")
	cases := []struct {
		name    string
		html    string
		wantErr string
	}{
		{"doctype", strings.Replace(full, "<!DOCTYPE html>", "", 1), "doctype"},
		{"html", strings.NewReplacer("<html lang=\"en\">", "", "</html>", "").Replace(full), "<html>"},
		{"head", strings.NewReplacer("<head>", "", "</head>\n", "").Replace(full), "<head>"},
		{"viewport", strings.Replace(full, `<meta name="viewport" content="width=device-width, initial-scale=1">`, "", 1), "viewport"},
		{"title", strings.Replace(full, "<title>Title</title>", "", 1), "<title>"},
		{"body", strings.NewReplacer("<body>\n", "", "\n</body>", "").Replace(full), "<body>"},
		{"house theme link", strings.Replace(full, "<style>body { margin: 0; }</style>", `<link rel="stylesheet" href="/theme.css">`, 1), "house theme"},
		{"relative house theme", strings.Replace(full, "<style>body { margin: 0; }</style>", `<link rel="stylesheet" href="theme.css">`, 1), "house theme"},
		{"absolute house theme", strings.Replace(full, "<style>body { margin: 0; }</style>", `<link rel="stylesheet" href="https://pages.example/theme.css">`, 1), "house theme"},
		{"unquoted house theme", strings.Replace(full, "<style>body { margin: 0; }</style>", `<link rel=stylesheet href=/theme.css>`, 1), "house theme"},
		{"plan profile", validRawDocument(`<article class="plan" data-plan-profile="systems"><p>x</p></article>`), "data-plan-profile"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := ValidateRawDocument(tc.html)
			if err == nil {
				t.Fatalf("ValidateRawDocument(%s) succeeded", tc.name)
			}
			if !strings.Contains(err.Error(), tc.wantErr) {
				t.Fatalf("error %q does not contain %q", err, tc.wantErr)
			}
		})
	}
}

func TestValidateRawDocumentRejectsUnterminatedComments(t *testing.T) {
	html := validRawDocument("<p>Hi</p>") + "<!-- unfinished"
	if err := ValidateRawDocument(html); err == nil || !strings.Contains(err.Error(), "unterminated comment") {
		t.Fatalf("ValidateRawDocument() = %v, want unterminated comment error", err)
	}
}

func TestValidateRawDocumentIgnoresPlanProfileInsideStyle(t *testing.T) {
	html := validRawDocument("<p>Hi</p>")
	html = strings.Replace(html, "body { margin: 0; }", `article.plan[data-plan-profile] { color: red; }`, 1)
	if err := ValidateRawDocument(html); err != nil {
		t.Fatalf("profile selector in CSS rejected: %v", err)
	}
}
