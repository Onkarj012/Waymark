package web

import (
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/Onkarj012/Waymark/internal/store"
)

const (
	preAuthSessionLifetime = 15 * time.Minute
	adminSessionLifetime   = 30 * 24 * time.Hour

	devicesPath     = "/admin/tokens"
	tooManyAttempts = "Too many attempts. Wait 15 minutes, then try again."
	invalidCode     = "That code is invalid or expired."
)

func (s *Server) handleAdminLogin(w http.ResponseWriter, r *http.Request) {
	raw, ok := s.anonymousSession(w, r)
	if !ok {
		return
	}
	s.renderAdminLogin(w, r, http.StatusOK, raw, sanitizeNext(r.URL.Query().Get("next")), "")
}

// anonymousSession returns the browser's session, or starts a short one that
// only carries CSRF protection until the owner signs in.
func (s *Server) anonymousSession(w http.ResponseWriter, r *http.Request) (string, bool) {
	if _, _, err := s.adminSession(r); err != nil {
		if !s.allow(w, r, "session", 10, 15*time.Minute, func() { s.tooMany(w, r) }) {
			return "", false
		}
	}
	_, raw, err := s.ensureAdminSession(w, r)
	if err != nil {
		s.broken(w, r, "start a session", err)
		return "", false
	}
	return raw, true
}

func (s *Server) handleAdminLoginPost(w http.ResponseWriter, r *http.Request) {
	session, raw, ok := s.postSession(w, r)
	if !ok {
		return
	}
	next := sanitizeNext(r.FormValue("next"))
	if !s.allow(w, r, "login", 5, 15*time.Minute, func() {
		s.renderAdminLogin(w, r, http.StatusTooManyRequests, raw, next, tooManyAttempts)
	}) {
		return
	}
	// Refuse before comparing, so the answer never confirms the signing key.
	if s.passcodeRetired(w, r, raw, next) {
		return
	}
	if !constantTimeSecretEqual(r.FormValue("passcode"), s.adminPasscode) {
		s.renderAdminLogin(w, r, http.StatusUnauthorized, raw, next, "Incorrect admin passcode. Try again.")
		return
	}
	in, newRaw, err := s.newSignIn(session)
	if err == nil {
		err = s.store.SignInWithPasscode(in)
	}
	if errors.Is(err, store.ErrNotFound) {
		// A passkey was added since the check, or another tab signed in first.
		if !s.passcodeRetired(w, r, raw, next) {
			s.expired(w, r)
		}
		return
	}
	if err != nil {
		s.broken(w, r, "sign you in", err)
		return
	}
	s.setAdminCookie(w, newRaw, adminSessionLifetime)
	http.Redirect(w, r, next, http.StatusSeeOther)
}

// passcodeRetired answers the request if a passkey has replaced the passcode.
func (s *Server) passcodeRetired(w http.ResponseWriter, r *http.Request, raw, next string) bool {
	passkeys, err := s.store.ListPasskeys()
	if err != nil {
		s.broken(w, r, "check your passkeys", err)
		return true
	}
	if len(passkeys) == 0 {
		return false
	}
	s.renderAdminLogin(w, r, http.StatusForbidden, raw, next, "The passcode no longer signs you in. Use a passkey or an owner link.")
	return true
}

// newSignIn prepares a new secret for a session that is about to sign in. Call
// it last, because the sign-in checks expiry against the time read here.
func (s *Server) newSignIn(session *store.AdminSession) (store.SignIn, string, error) {
	raw, err := randomBase64(32)
	now := s.now()
	return store.SignIn{
		SessionID: session.ID, OldHash: session.SessionHash, NewHash: s.hashLowEntropy(raw), Now: now, ExpiresAt: now.Add(adminSessionLifetime),
	}, raw, err
}

func (s *Server) renderAdminLogin(w http.ResponseWriter, r *http.Request, status int, raw, next, message string) {
	passkeys, err := s.store.ListPasskeys()
	if err != nil {
		s.broken(w, r, "check your passkeys", err)
		return
	}
	s.render(w, status, raw, "login", adminView{Title: "Sign in", Next: next, Passkeys: s.passkeyRows(passkeys), Error: message})
}

func (s *Server) requireAdmin(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		session, _, err := s.adminSession(r)
		if err != nil || !session.Authenticated {
			nextPath := sanitizeNext(r.URL.RequestURI())
			if r.Method != http.MethodGet {
				nextPath = formPage(r.URL.Path)
			}
			http.Redirect(w, r, "/admin/login?next="+url.QueryEscape(nextPath), http.StatusSeeOther)
			return
		}
		next(w, r)
	}
}

// formPage is the page that holds the form posted to path. A browser can't open
// the form's own address after signing in again.
func formPage(path string) string {
	switch {
	case path == "/activate":
		return path
	case strings.HasPrefix(path, "/admin/passkeys"):
		return "/admin/passkeys"
	}
	return devicesPath
}

func (s *Server) handleActivate(w http.ResponseWriter, r *http.Request) {
	_, raw, _ := s.adminSession(r)
	code := strings.ToUpper(strings.TrimSpace(r.URL.Query().Get("code")))
	if code == "" {
		s.renderEnterCode(w, http.StatusOK, raw, "", "")
		return
	}
	if !s.allow(w, r, "lookup", 20, 10*time.Minute, func() {
		s.renderEnterCode(w, http.StatusTooManyRequests, raw, code, "Too many codes. Wait 10 minutes, then try again.")
	}) {
		return
	}
	grant, ok := s.pendingGrant(w, r, http.StatusOK, raw, code)
	if !ok {
		return
	}
	view := grantView("Approve a computer", grant)
	view.Waiting = true
	view.Requested, view.From = requestedText(grant.CreatedAt, s.now()), grant.SourceHint
	view.Code = normalizeUserCode(code)
	if len(view.Code) == 8 {
		view.Code = view.Code[:4] + "-" + view.Code[4:]
	}
	s.render(w, http.StatusOK, raw, "approve", view)
}

func (s *Server) renderEnterCode(w http.ResponseWriter, status int, raw, code, message string) {
	s.render(w, status, raw, "enter-code", adminView{Title: "Approve a computer", SignedIn: true, Waiting: true, Code: code, Error: message})
}

// pendingGrant returns the request that waits under this code, or answers with
// the page for typing a code, using status.
func (s *Server) pendingGrant(w http.ResponseWriter, r *http.Request, status int, raw, code string) (*store.DeviceAuthorization, bool) {
	grant, err := s.store.DeviceAuthorizationByUserCode(s.hashLowEntropy(normalizeUserCode(code)), s.now())
	if err != nil && !errors.Is(err, store.ErrGrantNotFound) && !errors.Is(err, store.ErrGrantExpired) {
		s.broken(w, r, "look up the code", err)
		return nil, false
	}
	if err != nil || grant.Status != "pending" {
		s.renderEnterCode(w, status, raw, code, invalidCode)
		return nil, false
	}
	return grant, true
}

func grantView(title string, grant *store.DeviceAuthorization) adminView {
	name := shownName(grant.DeviceLabel)
	return adminView{Title: title, SignedIn: true, Name: name, LongName: longName(name), Full: fullAccess(grant.Scopes)}
}

func (s *Server) handleActivateDecision(w http.ResponseWriter, r *http.Request) {
	_, raw, ok := s.postSession(w, r)
	if !ok {
		return
	}
	decision := r.FormValue("decision")
	if decision != "approved" && decision != "denied" {
		s.problem(w, r, http.StatusBadRequest, "That didn't work", "Go back, then choose Approve or Deny.")
		return
	}
	code := strings.ToUpper(strings.TrimSpace(r.FormValue("code")))
	grant, ok := s.pendingGrant(w, r, http.StatusBadRequest, raw, code)
	if !ok {
		return
	}
	err := s.store.DecideDeviceAuthorization(s.hashLowEntropy(normalizeUserCode(code)), decision, s.now())
	if errors.Is(err, store.ErrGrantNotFound) {
		s.renderEnterCode(w, http.StatusBadRequest, raw, code, invalidCode)
		return
	}
	if err != nil {
		s.broken(w, r, "save your decision", err)
		return
	}
	s.render(w, http.StatusOK, raw, decision, grantView("Computer "+decision, grant))
}

func (s *Server) handleAdminTokens(w http.ResponseWriter, r *http.Request) {
	_, raw, _ := s.adminSession(r)
	s.renderDevices(w, r, http.StatusOK, raw, adminView{})
}

// renderDevices adds the current devices and invites to view.
func (s *Server) renderDevices(w http.ResponseWriter, r *http.Request, status int, raw string, view adminView) {
	tokens, err := s.store.ListAPITokens()
	if err != nil {
		s.broken(w, r, "list your devices", err)
		return
	}
	invites, err := s.store.ListInvites()
	if err != nil {
		s.broken(w, r, "list your invites", err)
		return
	}
	now := s.now()
	view.Title, view.Current, view.SignedIn = "Devices", "devices", true
	view.Devices, view.Invites = deviceRows(tokens, now), inviteRows(invites, now)
	view.Summary = devicesSummary(len(view.Devices))
	s.render(w, status, raw, "devices", view)
}

func (s *Server) handleAdminTokenRevoke(w http.ResponseWriter, r *http.Request) {
	if _, _, ok := s.postSession(w, r); !ok {
		return
	}
	if err := s.store.RevokeAPIToken(r.PathValue("id"), s.now()); err != nil && !errors.Is(err, store.ErrNotFound) {
		s.broken(w, r, "remove the computer", err)
		return
	}
	http.Redirect(w, r, devicesPath, http.StatusSeeOther)
}

func (s *Server) handleAdminLogout(w http.ResponseWriter, r *http.Request) {
	session, _, ok := s.postSession(w, r)
	if !ok {
		return
	}
	if err := s.store.DeleteAdminSession(session.ID); err != nil {
		s.broken(w, r, "sign you out", err)
		return
	}
	s.clearAdminCookie(w)
	http.Redirect(w, r, "/admin/login", http.StatusSeeOther)
}

func (s *Server) ensureAdminSession(w http.ResponseWriter, r *http.Request) (*store.AdminSession, string, error) {
	if session, raw, err := s.adminSession(r); err == nil {
		return session, raw, nil
	}
	raw, err := randomBase64(32)
	if err != nil {
		return nil, "", err
	}
	id, err := randomBase64(12)
	if err != nil {
		return nil, "", err
	}
	now := s.now().UTC()
	session := store.AdminSession{ID: id, SessionHash: s.hashLowEntropy(raw), CreatedAt: now, ExpiresAt: now.Add(preAuthSessionLifetime)}
	if err := s.store.CreateAdminSession(session); err != nil {
		return nil, "", err
	}
	s.setAdminCookie(w, raw, preAuthSessionLifetime)
	return &session, raw, nil
}

func (s *Server) adminSession(r *http.Request) (*store.AdminSession, string, error) {
	cookie, err := r.Cookie(s.adminCookieName())
	if err != nil || cookie.Value == "" {
		return nil, "", store.ErrNotFound
	}
	session, err := s.store.AdminSessionByHash(s.hashLowEntropy(cookie.Value), s.now())
	return session, cookie.Value, err
}

func (s *Server) adminCookieName() string {
	if s.secureCookie {
		return "__Host-waymark_admin"
	}
	return "waymark_admin"
}

func (s *Server) clearAdminCookie(w http.ResponseWriter) {
	http.SetCookie(w, &http.Cookie{Name: s.adminCookieName(), Value: "", Path: "/", HttpOnly: true, Secure: s.secureCookie, SameSite: http.SameSiteStrictMode, MaxAge: -1})
}

func (s *Server) setAdminCookie(w http.ResponseWriter, raw string, lifetime time.Duration) {
	http.SetCookie(w, &http.Cookie{Name: s.adminCookieName(), Value: raw, Path: "/", HttpOnly: true, Secure: s.secureCookie, SameSite: http.SameSiteStrictMode, MaxAge: int(lifetime.Seconds())})
}

func (s *Server) csrfToken(raw string) string {
	h := hmac.New(sha256.New, []byte(s.adminPasscode))
	h.Write([]byte("csrf:" + raw))
	return hex.EncodeToString(h.Sum(nil))
}

func (s *Server) validCSRF(raw, supplied string) bool {
	want := s.csrfToken(raw)
	return subtle.ConstantTimeCompare([]byte(want), []byte(supplied)) == 1
}

func (s *Server) validOrigin(r *http.Request) bool {
	return r.Header.Get("Origin") == s.controlURL
}

func (s *Server) validatedAdminSession(r *http.Request) (*store.AdminSession, bool) {
	session, raw, err := s.adminSession(r)
	if err != nil || !s.validOrigin(r) || !s.validCSRF(raw, r.FormValue("csrf")) {
		return nil, false
	}
	return session, true
}

func (s *Server) setControlHeaders(w http.ResponseWriter) {
	w.Header().Set("Cache-Control", "no-store")
	// Chrome serializes same-origin form submissions with Origin: null under
	// no-referrer, which makes exact-origin CSRF enforcement reject valid forms.
	w.Header().Set("Referrer-Policy", "same-origin")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; script-src "+s.controlURL+signInScriptPath+"; connect-src 'self'; style-src 'self'; font-src 'self'; img-src "+s.controlURL+"/favicon.svg; form-action 'self'; base-uri 'none'; frame-ancestors 'none'")
}

func sanitizeNext(value string) string {
	if value == "" || !strings.HasPrefix(value, "/") || strings.HasPrefix(value, "//") || strings.Contains(value, "\\") {
		return devicesPath
	}
	u, err := url.Parse(value)
	if err != nil || u.IsAbs() || u.Host != "" {
		return devicesPath
	}
	return u.RequestURI()
}
