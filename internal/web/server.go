// Package web implements the Waymark HTTP server: a scoped JSON API for
// managing pages, and public, unguessable view URLs.
package web

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/Onkarj012/Waymark/internal/render"
	"github.com/Onkarj012/Waymark/internal/store"
	"github.com/Onkarj012/Waymark/theme"
)

const maxBodyBytes = 8 << 20 // 8 MiB cap on uploaded HTML

const maxDocumentBytes = 1_000_000
const maxMetadataBytes = 1_024

// Server is the HTTP handler for Waymark.
type Server struct {
	store            *store.Store
	adminPasscode    string
	baseURL          string
	controlURL       string
	publicHost       string
	controlHost      string
	rpID             string
	tokenTTLDays     int
	secureCookie     bool
	trustForwardedIP bool
	mux              *http.ServeMux
	now              func() time.Time
}

// Config controls the public/content and private/control origins.
type Config struct {
	AdminPasscode    string
	PublicBaseURL    string
	ControlBaseURL   string
	TokenTTLDays     int
	TrustForwardedIP bool
}

// NewConfigured builds a server and rejects unsafe origin combinations.
func NewConfigured(st *store.Store, cfg Config) (*Server, error) {
	publicURL, publicHost, _, err := parseConfiguredOrigin(cfg.PublicBaseURL)
	if err != nil {
		return nil, fmt.Errorf("PUBLIC_BASE_URL: %w", err)
	}
	controlURL, controlHost, secure, err := parseConfiguredOrigin(cfg.ControlBaseURL)
	if err != nil {
		return nil, fmt.Errorf("CONTROL_BASE_URL: %w", err)
	}
	if cfg.AdminPasscode == "" {
		return nil, errors.New("WAYMARK_ADMIN_PASSCODE is required")
	}
	if publicURL == "" {
		return nil, errors.New("PUBLIC_BASE_URL is required")
	}
	if controlURL == "" {
		return nil, errors.New("CONTROL_BASE_URL is required")
	}
	if publicURL == controlURL {
		return nil, errors.New("PUBLIC_BASE_URL and CONTROL_BASE_URL must use different origins")
	}
	if cfg.TokenTTLDays == 0 {
		cfg.TokenTTLDays = 90
	}
	if cfg.TokenTTLDays < 1 || cfg.TokenTTLDays > 365 {
		return nil, errors.New("WAYMARK_TOKEN_TTL_DAYS must be between 1 and 365")
	}
	s := &Server{
		store: st, adminPasscode: cfg.AdminPasscode,
		baseURL: publicURL, controlURL: controlURL, publicHost: publicHost, controlHost: controlHost,
		tokenTTLDays: cfg.TokenTTLDays, trustForwardedIP: cfg.TrustForwardedIP,
		secureCookie: secure, now: time.Now,
	}
	if control, err := url.Parse(controlURL); err == nil {
		s.rpID = control.Hostname()
	}
	mux := http.NewServeMux()

	// Public.
	mux.HandleFunc("GET /healthz", s.handleHealth)
	mux.HandleFunc("GET /theme.css", s.handleThemeCSS)
	mux.HandleFunc("GET /favicon.svg", s.handleFavicon)
	mux.HandleFunc("GET /favicon.ico", s.handleFaviconICO)
	mux.HandleFunc("GET /p/{id}", s.handleServePage)
	mux.HandleFunc("GET /a/{id}/{name}", s.handleServeAsset)
	mux.HandleFunc("GET /{$}", s.handleIndex)
	mux.HandleFunc("GET /.well-known/waymark", s.handleDiscovery)

	// Authenticated JSON API.
	mux.HandleFunc("GET /api/auth", s.auth("pages:read", s.handleAuthCheck))
	mux.HandleFunc("POST /api/pages", s.auth("pages:write", s.handleCreate))
	mux.HandleFunc("GET /api/pages", s.auth("pages:read", s.handleList))
	mux.HandleFunc("GET /api/pages/{id}", s.auth("pages:read", s.handleGetMeta))
	mux.HandleFunc("GET /api/pages/{id}/source", s.auth("pages:read", s.handleGetSource))
	mux.HandleFunc("PUT /api/pages/{id}", s.auth("pages:write", s.handleUpdate))
	mux.HandleFunc("DELETE /api/pages/{id}", s.auth("pages:write", s.handleDelete))
	mux.HandleFunc("POST /api/assets", s.auth("pages:write", s.handleCreateAsset))
	mux.HandleFunc("GET /api/assets", s.auth("pages:read", s.handleListAssets))
	mux.HandleFunc("GET /api/assets/{id}", s.auth("pages:read", s.handleGetAssetMeta))
	mux.HandleFunc("DELETE /api/assets/{id}", s.auth("pages:write", s.handleDeleteAsset))

	mux.HandleFunc("POST /api/auth/device/code", s.handleDeviceCode)
	mux.HandleFunc("POST /api/auth/device/token", s.handleDeviceToken)
	mux.HandleFunc("POST /api/auth/join", s.handleJoin)
	mux.HandleFunc("POST /api/auth/revoke", s.auth("pages:read", s.handleSelfRevoke))
	mux.HandleFunc("GET /activate", s.requireAdmin(s.handleActivate))
	mux.HandleFunc("POST /activate", s.requireAdmin(s.handleActivateDecision))
	mux.HandleFunc("GET /admin/login", s.handleAdminLogin)
	mux.HandleFunc("POST /admin/login", s.handleAdminLoginPost)
	mux.HandleFunc("POST /admin/login/passkey/options", s.handlePasskeyLoginOptions)
	mux.HandleFunc("POST /admin/login/passkey", s.handlePasskeyLogin)
	mux.HandleFunc("GET /admin/owner-link", s.handleOwnerLink)
	mux.HandleFunc("POST /admin/owner-link", s.handleOwnerLinkPost)
	mux.HandleFunc("GET /admin/passkeys", s.requireAdmin(s.handlePasskeys))
	mux.HandleFunc("POST /admin/passkeys/options", s.requireAdmin(s.handlePasskeyAddOptions))
	mux.HandleFunc("POST /admin/passkeys", s.requireAdmin(s.handlePasskeyAdd))
	mux.HandleFunc("POST /admin/passkeys/{id}/remove", s.requireAdmin(s.handlePasskeyRemove))
	mux.HandleFunc("GET "+signInScriptPath, s.handleSignInScript)
	mux.HandleFunc("POST /admin/logout", s.requireAdmin(s.handleAdminLogout))
	mux.HandleFunc("GET /admin/tokens", s.requireAdmin(s.handleAdminTokens))
	mux.HandleFunc("POST /admin/tokens/{id}/revoke", s.requireAdmin(s.handleAdminTokenRevoke))
	mux.HandleFunc("GET /admin/invites", s.requireAdmin(s.handleInviteGet))
	mux.HandleFunc("POST /admin/invites", s.requireAdmin(s.handleInviteCreate))
	mux.HandleFunc("POST /admin/invites/{id}/cancel", s.requireAdmin(s.handleInviteCancel))
	mux.HandleFunc("GET /join", s.handleJoinPage)
	mux.HandleFunc("GET /admin/style.css", s.handleAdminCSS)
	mux.HandleFunc("GET /admin/overpass.woff2", s.handleOwnerFont)
	mux.HandleFunc("GET /admin/overpass-OFL.txt", s.handleOwnerFontLicence)

	s.mux = mux
	return s, nil
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	rec := &statusRecorder{ResponseWriter: w, status: 200}
	start := time.Now()
	control := strings.EqualFold(r.Host, s.controlHost)
	if control {
		s.setControlHeaders(rec)
	}
	person := control && !strings.HasPrefix(r.URL.Path, "/api/")
	_, route := s.mux.Handler(r)
	switch allowed := s.routeAllowed(r); {
	case !allowed && person:
		s.nothingHere(rec, r, http.StatusMisdirectedRequest)
	case !allowed:
		http.Error(rec, "misdirected request", http.StatusMisdirectedRequest)
	case route == "" && person:
		s.nothingHere(rec, r, http.StatusNotFound)
	default:
		s.mux.ServeHTTP(rec, r)
	}
	log.Printf("%s %s -> %d (%s)", r.Method, logPath(r.URL.Path), rec.status, time.Since(start).Round(time.Millisecond))
}

// --- public handlers -------------------------------------------------------

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	io.WriteString(w, "ok")
}

func (s *Server) handleIndex(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	io.WriteString(w, "Waymark\n")
}

// handleAuthCheck returns token metadata after auth() verifies the request.
func (s *Server) handleAuthCheck(w http.ResponseWriter, r *http.Request) {
	credential := credentialFromContext(r.Context())
	s.writeJSON(w, http.StatusOK, map[string]any{
		"ok": true, "credential_type": credential.Kind, "scopes": credential.Scopes,
		"label": credential.Label, "expires_at": credential.ExpiresAt, "renewal_days": s.tokenTTLDays,
	})
}

func (s *Server) handleThemeCSS(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/css; charset=utf-8")
	w.Header().Set("Cache-Control", "public, max-age=3600")
	io.WriteString(w, theme.CSS)
}

func (s *Server) handleFavicon(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "image/svg+xml")
	w.Header().Set("Cache-Control", "public, max-age=86400")
	io.WriteString(w, theme.FaviconSVG)
}

// handleFaviconICO answers the browser's automatic /favicon.ico request for
// pages that declare no icon, so it never shows up as a 421 console error.
func (s *Server) handleFaviconICO(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "public, max-age=86400")
	http.Redirect(w, r, "/favicon.svg", http.StatusMovedPermanently)
}

func (s *Server) handleServePage(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	p, err := s.store.Get(id)
	if errors.Is(err, store.ErrNotFound) {
		http.NotFound(w, r)
		return
	}
	if err != nil {
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	if p.ExpiresAt != nil && !p.ExpiresAt.After(s.now()) {
		http.NotFound(w, r) // expired
		return
	}

	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Security-Policy", "frame-ancestors 'none'")
	w.Header().Set("X-Frame-Options", "DENY")
	w.Header().Set("X-Robots-Tag", "noindex, nofollow")
	if p.Raw {
		io.WriteString(w, p.HTML)
		return
	}
	io.WriteString(w, render.Hosted(p.Title, p.HTML))
}

// --- API: requests & responses ---------------------------------------------

type createReq struct {
	Title   string `json:"title"`
	Slug    string `json:"slug,omitempty"`
	HTML    string `json:"html"`
	Raw     *bool  `json:"raw"`
	TTLDays int    `json:"ttl_days,omitempty"`
}

type updateReq struct {
	Title       *string    `json:"title,omitempty"`
	Slug        *string    `json:"slug,omitempty"`
	HTML        *string    `json:"html,omitempty"`
	Raw         *bool      `json:"raw,omitempty"`
	TTLDays     *int       `json:"ttl_days,omitempty"` // >0 sets expiry; <=0 clears it
	IfUpdatedAt *time.Time `json:"if_updated_at,omitempty"`
}

type pageResp struct {
	ID        string     `json:"id"`
	URL       string     `json:"url"`
	Title     string     `json:"title"`
	Slug      string     `json:"slug,omitempty"`
	Raw       bool       `json:"raw"`
	CreatedAt time.Time  `json:"created_at"`
	UpdatedAt time.Time  `json:"updated_at"`
	ExpiresAt *time.Time `json:"expires_at,omitempty"`
	Size      int        `json:"size,omitempty"`
}

// --- API handlers ----------------------------------------------------------

func (s *Server) handleCreate(w http.ResponseWriter, r *http.Request) {
	var req createReq
	if !s.decodePage(w, r, &req) {
		return
	}
	req.Title = strings.TrimSpace(req.Title)
	req.Slug = strings.TrimSpace(req.Slug)
	if !s.checkPageFieldSize(w, "title", req.Title, maxMetadataBytes) ||
		!s.checkPageFieldSize(w, "slug", req.Slug, maxMetadataBytes) ||
		!s.checkPageFieldSize(w, "html", req.HTML, maxDocumentBytes) {
		return
	}
	if req.Title == "" {
		s.writeErr(w, http.StatusBadRequest, "title is required")
		return
	}
	if strings.TrimSpace(req.HTML) == "" {
		s.writeErr(w, http.StatusBadRequest, "html is required")
		return
	}
	if req.Raw == nil || !*req.Raw {
		s.writeErr(w, http.StatusBadRequest, "raw:true is required")
		return
	}
	if err := render.ValidateRawDocument(req.HTML); err != nil {
		s.writeErr(w, http.StatusBadRequest, "invalid raw HTML: "+err.Error())
		return
	}

	if req.TTLDays > maxTTLDays {
		s.writeErr(w, http.StatusBadRequest, ttlTooLong)
		return
	}

	now := s.now().UTC()
	p := &store.Page{
		Title:     req.Title,
		Slug:      strings.TrimSpace(req.Slug),
		HTML:      req.HTML,
		Raw:       true,
		CreatedAt: now,
		UpdatedAt: now,
		ExpiresAt: ttlToExpiry(now, req.TTLDays),
	}

	// Generate a unique id (collisions are astronomically unlikely; retry anyway).
	var createErr error
	for attempt := 0; attempt < 5; attempt++ {
		id, err := newID()
		if err != nil {
			s.writeErr(w, http.StatusInternalServerError, "could not generate id")
			return
		}
		p.ID = id
		if createErr = s.store.Create(p); createErr == nil {
			break
		}
	}
	if createErr != nil {
		s.writeErr(w, http.StatusInternalServerError, "could not save page")
		return
	}

	s.writeJSON(w, http.StatusCreated, s.toResp(p, len(p.HTML)))
}

func (s *Server) handleList(w http.ResponseWriter, r *http.Request) {
	limit := 50
	if v := r.URL.Query().Get("limit"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n >= 0 {
			limit = n
		}
	}
	metas, err := s.store.List(limit)
	if err != nil {
		s.writeErr(w, http.StatusInternalServerError, "could not list pages")
		return
	}
	out := make([]pageResp, 0, len(metas))
	for _, m := range metas {
		out = append(out, pageResp{
			ID:        m.ID,
			URL:       s.pageURL(m.ID),
			Title:     m.Title,
			Slug:      m.Slug,
			Raw:       m.Raw,
			CreatedAt: m.CreatedAt,
			UpdatedAt: m.UpdatedAt,
			ExpiresAt: m.ExpiresAt,
			Size:      m.Size,
		})
	}
	s.writeJSON(w, http.StatusOK, map[string]any{"pages": out})
}

func (s *Server) handleGetMeta(w http.ResponseWriter, r *http.Request) {
	p, err := s.store.Get(r.PathValue("id"))
	if errors.Is(err, store.ErrNotFound) {
		s.writeErr(w, http.StatusNotFound, "page not found")
		return
	}
	if err != nil {
		s.writeErr(w, http.StatusInternalServerError, "could not load page")
		return
	}
	s.writeJSON(w, http.StatusOK, s.toResp(p, len(p.HTML)))
}

type sourceResp struct {
	Schema        string  `json:"schema"`
	Version       int     `json:"version"`
	ControlOrigin string  `json:"control_origin"`
	PublicOrigin  string  `json:"public_origin"`
	ID            string  `json:"id"`
	URL           string  `json:"url"`
	Title         string  `json:"title"`
	Slug          string  `json:"slug"`
	Raw           bool    `json:"raw"`
	CreatedAt     string  `json:"created_at"`
	UpdatedAt     string  `json:"updated_at"`
	ExpiresAt     *string `json:"expires_at"`
	HTML          string  `json:"html"`
	UTF8Bytes     int     `json:"utf8_bytes"`
	SHA256        string  `json:"sha256"`
}

func (s *Server) handleGetSource(w http.ResponseWriter, r *http.Request) {
	snapshot, err := s.store.GetSource(r.PathValue("id"))
	if errors.Is(err, store.ErrNotFound) {
		s.writeErr(w, http.StatusNotFound, "page not found")
		return
	}
	if err != nil {
		s.writeErr(w, http.StatusInternalServerError, "could not load page")
		return
	}
	if snapshot.ExpiresAt != nil {
		expires, err := time.Parse(time.RFC3339Nano, *snapshot.ExpiresAt)
		if err != nil {
			s.writeErr(w, http.StatusInternalServerError, "invalid page expiry")
			return
		}
		if !expires.After(s.now()) {
			s.writeErr(w, http.StatusNotFound, "page not found")
			return
		}
	}
	if !utf8.ValidString(snapshot.HTML) || !utf8.ValidString(snapshot.Title) || !utf8.ValidString(snapshot.Slug) {
		s.writeErr(w, http.StatusUnprocessableEntity, "stored source is not valid UTF-8")
		return
	}
	s.writeJSON(w, http.StatusOK, sourceResp{
		Schema: "waymark-source", Version: 1, ControlOrigin: s.controlURL, PublicOrigin: s.baseURL,
		ID: snapshot.ID, URL: s.pageURL(snapshot.ID), Title: snapshot.Title, Slug: snapshot.Slug,
		Raw: snapshot.Raw, CreatedAt: snapshot.CreatedAt, UpdatedAt: snapshot.UpdatedAt,
		ExpiresAt: snapshot.ExpiresAt, HTML: snapshot.HTML, UTF8Bytes: len(snapshot.HTML),
		SHA256: fmt.Sprintf("%x", sha256.Sum256([]byte(snapshot.HTML))),
	})
}

func (s *Server) handleUpdate(w http.ResponseWriter, r *http.Request) {
	var req updateReq
	if !s.decodePage(w, r, &req) {
		return
	}
	p, err := s.store.Get(r.PathValue("id"))
	if errors.Is(err, store.ErrNotFound) {
		s.writeErr(w, http.StatusNotFound, "page not found")
		return
	}
	if err != nil {
		s.writeErr(w, http.StatusInternalServerError, "could not load page")
		return
	}

	if req.Title != nil {
		t := strings.TrimSpace(*req.Title)
		if !s.checkPageFieldSize(w, "title", t, maxMetadataBytes) {
			return
		}
		if t == "" {
			s.writeErr(w, http.StatusBadRequest, "title cannot be empty")
			return
		}
		p.Title = t
	}
	if req.Slug != nil {
		slug := strings.TrimSpace(*req.Slug)
		if !s.checkPageFieldSize(w, "slug", slug, maxMetadataBytes) {
			return
		}
		p.Slug = slug
	}
	if req.Raw != nil && !*req.Raw {
		s.writeErr(w, http.StatusBadRequest, "raw cannot be false")
		return
	}
	if req.Raw != nil && *req.Raw && req.HTML == nil {
		s.writeErr(w, http.StatusBadRequest, "raw:true requires html")
		return
	}
	if req.HTML != nil {
		if !s.checkPageFieldSize(w, "html", *req.HTML, maxDocumentBytes) {
			return
		}
		if strings.TrimSpace(*req.HTML) == "" {
			s.writeErr(w, http.StatusBadRequest, "html cannot be empty")
			return
		}
		if err := render.ValidateRawDocument(*req.HTML); err != nil {
			s.writeErr(w, http.StatusBadRequest, "invalid raw HTML: "+err.Error())
			return
		}
		p.HTML = *req.HTML
		p.Raw = true
	}
	if req.TTLDays != nil && *req.TTLDays > maxTTLDays {
		s.writeErr(w, http.StatusBadRequest, ttlTooLong)
		return
	}
	now := s.now().UTC()
	if req.TTLDays != nil {
		p.ExpiresAt = ttlToExpiry(now, *req.TTLDays)
	}
	if !now.After(p.UpdatedAt) {
		now = p.UpdatedAt.UTC().Add(time.Nanosecond)
	}
	p.UpdatedAt = now

	var saveErr error
	if req.IfUpdatedAt != nil {
		saveErr = s.store.SaveIfUpdatedAt(p, *req.IfUpdatedAt)
	} else {
		saveErr = s.store.Save(p)
	}
	if errors.Is(saveErr, store.ErrConflict) {
		s.writeErr(w, http.StatusConflict, "page was updated by someone else")
		return
	}
	if errors.Is(saveErr, store.ErrNotFound) {
		s.writeErr(w, http.StatusNotFound, "page not found")
		return
	}
	if saveErr != nil {
		s.writeErr(w, http.StatusInternalServerError, "could not save page")
		return
	}
	s.writeJSON(w, http.StatusOK, s.toResp(p, len(p.HTML)))
}

func (s *Server) handleDelete(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	err := s.store.Delete(id)
	if errors.Is(err, store.ErrNotFound) {
		s.writeErr(w, http.StatusNotFound, "page not found")
		return
	}
	if err != nil {
		s.writeErr(w, http.StatusInternalServerError, "could not delete page")
		return
	}
	s.writeJSON(w, http.StatusOK, map[string]any{"id": id, "deleted": true})
}

// --- helpers ---------------------------------------------------------------

func bearerToken(r *http.Request) string {
	h := r.Header.Get("Authorization")
	if after, ok := strings.CutPrefix(h, "Bearer "); ok {
		return strings.TrimSpace(after)
	}
	return ""
}

func (s *Server) routeAllowed(r *http.Request) bool {
	if r.URL.Path == "/healthz" {
		return true
	}
	host := strings.ToLower(r.Host)
	if host == strings.ToLower(s.publicHost) {
		return r.URL.Path == "/" || r.URL.Path == "/theme.css" || isFavicon(r.URL.Path) || r.URL.Path == "/.well-known/waymark" || strings.HasPrefix(r.URL.Path, "/p/") || strings.HasPrefix(r.URL.Path, "/a/")
	}
	if host == strings.ToLower(s.controlHost) {
		return isFavicon(r.URL.Path) || r.URL.Path == "/.well-known/waymark" || strings.HasPrefix(r.URL.Path, "/api/") || r.URL.Path == "/activate" || r.URL.Path == "/join" || strings.HasPrefix(r.URL.Path, "/admin/")
	}
	return false
}

func isFavicon(path string) bool {
	return path == "/favicon.svg" || path == "/favicon.ico"
}

func parseConfiguredOrigin(value string) (string, string, bool, error) {
	value = strings.TrimRight(strings.TrimSpace(value), "/")
	if value == "" {
		return "", "", false, nil
	}
	u, err := url.Parse(value)
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
		return "", "", false, errors.New("must be an absolute HTTP or HTTPS origin")
	}
	if u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
		return "", "", false, errors.New("must not contain credentials, a path, query, or fragment")
	}
	if u.Scheme == "http" && !isLoopbackHostname(u.Hostname()) {
		return "", "", false, errors.New("must use HTTPS outside loopback development")
	}
	hostname := strings.ToLower(u.Hostname())
	port := u.Port()
	if (u.Scheme == "https" && port == "443") || (u.Scheme == "http" && port == "80") {
		port = ""
	}
	host := hostname
	if port != "" {
		host = net.JoinHostPort(hostname, port)
	} else if strings.Contains(hostname, ":") {
		host = "[" + hostname + "]"
	}
	return u.Scheme + "://" + host, host, u.Scheme == "https", nil
}

func isLoopbackHostname(host string) bool {
	host = strings.ToLower(host)
	if host == "localhost" || strings.HasSuffix(host, ".localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func logPath(path string) string {
	if strings.HasPrefix(path, "/p/") {
		return "/p/[redacted]"
	}
	if strings.HasPrefix(path, "/api/pages/") {
		return "/api/pages/[redacted]"
	}
	if strings.HasPrefix(path, "/a/") {
		return "/a/[redacted]"
	}
	if strings.HasPrefix(path, "/api/assets/") {
		return "/api/assets/[redacted]"
	}
	return path
}

func (s *Server) checkPageFieldSize(w http.ResponseWriter, field, value string, maximum int) bool {
	if len(value) > maximum {
		s.writeErr(w, http.StatusRequestEntityTooLarge, fmt.Sprintf("%s exceeds maximum of %d UTF-8 bytes", field, maximum))
		return false
	}
	return true
}

func validJSONUnicode(body []byte) bool {
	if !utf8.Valid(body) {
		return false
	}
	for index := 0; index < len(body); index++ {
		if body[index] != '\\' {
			continue
		}
		index++
		if index >= len(body) || body[index] != 'u' {
			continue
		}
		if index+5 > len(body) {
			return false
		}
		code, err := strconv.ParseUint(string(body[index+1:index+5]), 16, 16)
		if err != nil {
			return false
		}
		index += 4
		if code >= 0xD800 && code <= 0xDBFF {
			if index+7 > len(body) || body[index+1] != '\\' || body[index+2] != 'u' {
				return false
			}
			low, err := strconv.ParseUint(string(body[index+3:index+7]), 16, 16)
			if err != nil || low < 0xDC00 || low > 0xDFFF {
				return false
			}
			index += 6
		} else if code >= 0xDC00 && code <= 0xDFFF {
			return false
		}
	}
	return true
}

func (s *Server) decodePage(w http.ResponseWriter, r *http.Request, dst any) bool {
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBodyBytes))
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			s.writeErr(w, http.StatusRequestEntityTooLarge, fmt.Sprintf("request body exceeds maximum of %d bytes", maxBodyBytes))
		} else {
			s.writeErr(w, http.StatusBadRequest, "could not read request body")
		}
		return false
	}
	if !validJSONUnicode(body) {
		s.writeErr(w, http.StatusBadRequest, "invalid JSON: invalid UTF-8 or unpaired Unicode surrogate")
		return false
	}
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		s.writeErr(w, http.StatusBadRequest, "invalid JSON: expected an object")
		return false
	}
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(dst); err != nil {
		s.writeErr(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
		return false
	}
	if err := decoder.Decode(new(any)); err != io.EOF {
		s.writeErr(w, http.StatusBadRequest, "invalid JSON: expected exactly one object")
		return false
	}
	return true
}

func (s *Server) decode(w http.ResponseWriter, r *http.Request, dst any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, maxBodyBytes)
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		s.writeErr(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
		return false
	}
	return true
}

func (s *Server) toResp(p *store.Page, size int) pageResp {
	return pageResp{
		ID:        p.ID,
		URL:       s.pageURL(p.ID),
		Title:     p.Title,
		Slug:      p.Slug,
		Raw:       p.Raw,
		CreatedAt: p.CreatedAt,
		UpdatedAt: p.UpdatedAt,
		ExpiresAt: p.ExpiresAt,
		Size:      size,
	}
}

func (s *Server) pageURL(id string) string {
	return s.baseURL + "/p/" + id
}

func (s *Server) writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(v); err != nil {
		log.Printf("write json: %v", err)
	}
}

func (s *Server) writeErr(w http.ResponseWriter, status int, msg string) {
	s.writeJSON(w, status, map[string]string{"error": msg})
}

// Longer lifetimes overflow time.Duration and store an expiry in the past.
const maxTTLDays = 36500

var ttlTooLong = fmt.Sprintf("ttl_days must be at most %d; use 0 to never expire", maxTTLDays)

// ttlToExpiry converts a TTL in days to an absolute expiry, or nil if days <= 0.
func ttlToExpiry(now time.Time, days int) *time.Time {
	if days <= 0 {
		return nil
	}
	t := now.Add(time.Duration(days) * 24 * time.Hour)
	return &t
}

type statusRecorder struct {
	http.ResponseWriter
	status int
}

func (r *statusRecorder) WriteHeader(code int) {
	r.status = code
	r.ResponseWriter.WriteHeader(code)
}
