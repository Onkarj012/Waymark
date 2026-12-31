package web

import (
	"bytes"
	_ "embed"
	"fmt"
	"html/template"
	"io"
	"log"
	"net/http"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/Onkarj012/Waymark/internal/store"
)

// workers/scripts/embed-theme.mjs embeds these same files for the Workers port,
// except the templates, which workers/src/owner-pages.ts writes in TypeScript.
var (
	//go:embed owner-pages.html
	ownerPagesHTML string
	//go:embed owner.css
	ownerCSS string
	//go:embed overpass.woff2
	ownerFont []byte
	//go:embed overpass-OFL.txt
	ownerFontLicence string

	ownerPages = template.Must(template.New("owner").Parse(ownerPagesHTML))
)

// idleAfterDays is when the device list starts suggesting to remove a computer.
const idleAfterDays = 30

// adminView holds what any owner page shows. render fills in the first group.
type adminView struct {
	SignedIn   bool
	CSRF       string
	ControlURL string

	Title       string
	Current     string // the page to mark in the top bar
	Waiting     bool   // the top bar's arrow is an outline
	Error       string
	Next        string
	Code        string
	Name        string
	LongName    bool
	Full        bool
	Requested   string
	From        string
	Summary     string
	NameProblem bool
	Ready       *readyInvite
	Devices     []deviceRow
	Invites     []inviteRow
	Passkeys    []passkeyRow
}

type deviceRow struct {
	ID, Name, LastUsed string
	Full               bool
	IdleDays           int
}

type inviteRow struct {
	ID, Name, Expires string
	Full              bool
}

type readyInvite struct {
	Name, Command string
	Full          bool
}

// render writes one of the templates in owner-pages.html for the session whose
// secret is raw.
func (s *Server) render(w http.ResponseWriter, status int, raw, page string, view adminView) {
	view.CSRF, view.ControlURL = s.csrfToken(raw), s.controlURL
	renderPage(w, status, ownerPages, page, view)
}

// renderPage buffers the page, so a template that fails can't send half of it.
func renderPage(w http.ResponseWriter, status int, pages *template.Template, page string, view adminView) {
	var output bytes.Buffer
	if err := pages.ExecuteTemplate(&output, page, view); err != nil {
		log.Printf("render %s: %v", page, err)
		http.Error(w, "could not render page", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(status)
	_, _ = w.Write(output.Bytes())
}

// problem answers a person's request that can't go on.
func (s *Server) problem(w http.ResponseWriter, r *http.Request, status int, title, message string) {
	session, raw, err := s.adminSession(r)
	s.render(w, status, raw, "problem", adminView{Title: title, Error: message, SignedIn: err == nil && session.Authenticated})
}

func (s *Server) broken(w http.ResponseWriter, r *http.Request, doing string, err error) {
	log.Printf("%s: %v", doing, err)
	s.problem(w, r, http.StatusInternalServerError, "Something went wrong", "Waymark could not "+doing+". Try again.")
}

func (s *Server) expired(w http.ResponseWriter, r *http.Request) {
	s.problem(w, r, http.StatusForbidden, "This page has expired", "Go back, reload the page, and try again.")
}

func (s *Server) tooMany(w http.ResponseWriter, r *http.Request) {
	s.problem(w, r, http.StatusTooManyRequests, "Too many attempts", "Wait 15 minutes, then try again.")
}

func (s *Server) nothingHere(w http.ResponseWriter, r *http.Request, status int) {
	s.problem(w, r, status, "There is no page here", "Check the address. Published pages have a different one.")
}

func (s *Server) handleAdminCSS(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/css; charset=utf-8")
	io.WriteString(w, ownerCSS)
}

// Browsers keep the font for a year. A changed font needs a new file name.
const fontCaching = "public, max-age=31536000, immutable"

func (s *Server) handleOwnerFont(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "font/woff2")
	w.Header().Set("Cache-Control", fontCaching)
	_, _ = w.Write(ownerFont)
}

func (s *Server) handleOwnerFontLicence(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("Cache-Control", fontCaching)
	io.WriteString(w, ownerFontLicence)
}

// --- wording --------------------------------------------------------------------

// invisible are characters that can hide in a name, or turn the text around it.
// It leaves out U+200C and U+200D, which some scripts and emoji need.
var invisible = &unicode.RangeTable{R16: []unicode.Range16{
	{Lo: 0x00ad, Hi: 0x00ad, Stride: 1}, {Lo: 0x061c, Hi: 0x061c, Stride: 1}, {Lo: 0x115f, Hi: 0x1160, Stride: 1},
	{Lo: 0x200b, Hi: 0x200b, Stride: 1}, {Lo: 0x200e, Hi: 0x200f, Stride: 1}, {Lo: 0x202a, Hi: 0x202e, Stride: 1},
	{Lo: 0x2060, Hi: 0x206f, Stride: 1}, {Lo: 0x2800, Hi: 0x2800, Stride: 1}, {Lo: 0x3164, Hi: 0x3164, Stride: 1},
	{Lo: 0xfeff, Hi: 0xfeff, Stride: 1}, {Lo: 0xffa0, Hi: 0xffa0, Stride: 1},
}, LatinOffset: 1}

// cleanName returns a name as one line without invisible characters, or nothing
// if no visible character is left. cleanName() in workers/src/owner-pages.ts does
// the same.
func cleanName(name string) string {
	visible := false
	name = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || unicode.IsSpace(r) {
			return ' '
		}
		if unicode.Is(invisible, r) {
			return -1
		}
		visible = visible || unicode.In(r, unicode.L, unicode.N, unicode.P, unicode.S)
		return r
	}, name)
	if !visible {
		return ""
	}
	return strings.Join(strings.Fields(name), " ")
}

// shownName is the name for a page. The CLI and other clients choose it.
func shownName(name string) string {
	if name = cleanName(name); name == "" {
		return "Unnamed"
	}
	return name
}

func longName(name string) bool { return utf8.RuneCountInString(name) > 24 }

func fullAccess(scopes string) bool { return hasScope(splitScopes(scopes), "pages:write") }

// daysSince counts calendar days in UTC, because the server doesn't know the
// owner's time zone.
func daysSince(then, now time.Time) int {
	const day = 24 * time.Hour
	return int(now.UTC().Truncate(day).Sub(then.UTC().Truncate(day)) / day)
}

func shortDate(t time.Time) string { return t.UTC().Format("Jan 2, 2006") }

func lastUsedText(at *time.Time, now time.Time) string {
	if at == nil {
		return "Not used yet"
	}
	switch days := daysSince(*at, now); {
	case days < 1:
		return "Last used today"
	case days == 1:
		return "Last used yesterday"
	case days < 7:
		return fmt.Sprintf("Last used %d days ago", days)
	}
	return "Last used " + shortDate(*at)
}

func requestedText(at, now time.Time) string {
	switch minutes := int(now.Sub(at) / time.Minute); {
	case minutes < 1:
		return "Just now"
	case minutes == 1:
		return "1 minute ago"
	default:
		return fmt.Sprintf("%d minutes ago", minutes)
	}
}

// expiresText allows a minute, so an invite made just now has 24 hours left.
func expiresText(at, now time.Time) string {
	switch hours := int((at.Sub(now) + time.Minute) / time.Hour); {
	case hours < 1:
		return "Expires in less than an hour"
	case hours == 1:
		return "Expires in 1 hour"
	default:
		return fmt.Sprintf("Expires in %d hours", hours)
	}
}

func countWord(n int) string {
	words := []string{"no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"}
	if n < len(words) {
		return words[n]
	}
	return fmt.Sprint(n)
}

func devicesSummary(count int) string {
	switch count {
	case 0:
		return "No computer can use your Waymark yet."
	case 1:
		return "This computer can use your Waymark."
	}
	return "These " + countWord(count) + " computers can use your Waymark."
}

func passkeysSummary(working, total int) string {
	switch {
	case working == 0 && total == 1:
		return "This one doesn't sign you in at this address."
	case working == 0:
		return "None of these sign you in at this address."
	case working < total && working == 1:
		return "One of these signs you in at this address."
	case working < total:
		word := countWord(working)
		return strings.ToUpper(word[:1]) + word[1:] + " of these sign you in at this address."
	case total == 1:
		return "This signs you in as the owner."
	case total == 2:
		return "Either of these signs you in as the owner."
	}
	return "Any of these signs you in as the owner."
}

// deviceRows leaves out revoked and expired devices, so the list shows only what
// has access.
func deviceRows(tokens []store.APIToken, now time.Time) []deviceRow {
	rows := []deviceRow{}
	for _, t := range tokens {
		if t.RevokedAt != nil || !t.ExpiresAt.After(now) {
			continue
		}
		used := t.CreatedAt
		if t.LastUsedAt != nil {
			used = *t.LastUsedAt
		}
		row := deviceRow{ID: t.ID, Name: shownName(t.DeviceLabel), Full: fullAccess(t.Scopes), LastUsed: lastUsedText(t.LastUsedAt, now)}
		if days := daysSince(used, now); days >= idleAfterDays {
			row.IdleDays = days
		}
		rows = append(rows, row)
	}
	return rows
}

func inviteRows(invites []store.Invite, now time.Time) []inviteRow {
	rows := []inviteRow{}
	for _, i := range invites {
		rows = append(rows, inviteRow{ID: i.ID, Name: shownName(i.DeviceLabel), Full: fullAccess(i.Scopes), Expires: expiresText(i.ExpiresAt, now)})
	}
	return rows
}
