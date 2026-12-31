package web

import (
	_ "embed"
	"encoding/base64"
	"errors"
	"html/template"
	"io"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/go-webauthn/webauthn/protocol"
	"github.com/go-webauthn/webauthn/protocol/webauthncose"
	"github.com/go-webauthn/webauthn/webauthn"

	"github.com/Onkarj012/Waymark/internal/store"
)

const (
	signInScriptPath         = "/admin/sign-in.js"
	passkeyChallengeLifetime = 5 * time.Minute
	ownerLinkLifetime        = 10 * time.Minute
	maxPasskeyLabelBytes     = 120

	ownerLinkCommand = `<p><code>docker compose exec waymark /app/server owner-link</code></p><p class="muted">Without Docker, run <code>server owner-link</code> with the server's own settings.</p>`
)

//go:embed sign-in.js
var signInScript string

// passkeyAlgorithms are ES256 and RS256, which every passkey provider supports.
// workers/src/passkeys.ts offers the same two.
var passkeyAlgorithms = []protocol.CredentialParameter{
	{Type: protocol.PublicKeyCredentialType, Algorithm: webauthncose.AlgES256},
	{Type: protocol.PublicKeyCredentialType, Algorithm: webauthncose.AlgRS256},
}

// owner is the only WebAuthn user. A fixed handle makes a password manager
// replace a lost server-side passkey instead of keeping two for one address.
type owner struct{ credentials []webauthn.Credential }

func (owner) WebAuthnID() []byte                           { return []byte("waymark-owner") }
func (owner) WebAuthnName() string                         { return "Waymark owner" }
func (owner) WebAuthnDisplayName() string                  { return "Waymark owner" }
func (o owner) WebAuthnCredentials() []webauthn.Credential { return o.credentials }

type passkeyRow struct {
	store.Passkey
	Works     bool // made for this control address
	Removable bool
}

func (s *Server) passkeyRows(passkeys []store.Passkey) []passkeyRow {
	working := 0
	for _, p := range passkeys {
		if p.RPID == s.rpID {
			working++
		}
	}
	rows := make([]passkeyRow, 0, len(passkeys))
	for _, p := range passkeys {
		works := p.RPID == s.rpID
		rows = append(rows, passkeyRow{Passkey: p, Works: works, Removable: working > 1 || (working == 1 && !works)})
	}
	return rows
}

func (s *Server) relyingParty() (*webauthn.WebAuthn, error) {
	return webauthn.New(&webauthn.Config{
		RPID: s.rpID, RPDisplayName: "Waymark", RPOrigins: []string{s.controlURL},
		AuthenticatorSelection: protocol.AuthenticatorSelection{
			ResidentKey: protocol.ResidentKeyRequirementRequired, RequireResidentKey: protocol.ResidentKeyRequired(),
			UserVerification: protocol.VerificationRequired,
		},
		AttestationPreference: protocol.PreferNoAttestation,
		Timeouts: webauthn.TimeoutsConfig{
			Login:        webauthn.TimeoutConfig{Timeout: passkeyChallengeLifetime},
			Registration: webauthn.TimeoutConfig{Timeout: passkeyChallengeLifetime},
		},
	})
}

func (s *Server) handleSignInScript(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
	io.WriteString(w, signInScript)
}

// postSession checks the form, origin, session, and CSRF token of a POST.
func (s *Server) postSession(w http.ResponseWriter, r *http.Request) (*store.AdminSession, string, bool) {
	if !parseAdminForm(w, r) {
		return nil, "", false
	}
	if !s.validOrigin(r) {
		http.Error(w, "invalid origin", http.StatusForbidden)
		return nil, "", false
	}
	session, raw, err := s.adminSession(r)
	if err != nil || !s.validCSRF(raw, r.FormValue("csrf")) {
		http.Error(w, expiredPage, http.StatusForbidden)
		return nil, "", false
	}
	return session, raw, true
}

// optionsSession is postSession for the script, which shows JSON errors.
func (s *Server) optionsSession(w http.ResponseWriter, r *http.Request) (*store.AdminSession, bool) {
	r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
	if r.ParseForm() != nil {
		s.writeErr(w, http.StatusBadRequest, "invalid form")
		return nil, false
	}
	session, ok := s.validatedAdminSession(r)
	if !ok {
		s.writeErr(w, http.StatusForbidden, "This page has expired. Reload it and try again.")
		return nil, false
	}
	sourceKey, _ := s.requestSource(r)
	if !s.limiter.allow("passkey-options:"+sourceKey, 30, 15*time.Minute, s.now()) {
		s.writeErr(w, http.StatusTooManyRequests, "Too many attempts. Wait 15 minutes, then try again.")
		return nil, false
	}
	return session, true
}

func (s *Server) writePasskeyOptions(w http.ResponseWriter, session *store.AdminSession, purpose, challenge string, options any) {
	if err := s.store.SavePasskeyChallenge(session.ID, purpose, challenge, s.now().Add(passkeyChallengeLifetime)); err != nil {
		log.Printf("passkey %s: %v", purpose, err)
		s.writeErr(w, http.StatusInternalServerError, "Waymark could not start the passkey prompt. Try again.")
		return
	}
	s.writeJSON(w, http.StatusOK, options)
}

// --- sign in ----------------------------------------------------------------

func (s *Server) handlePasskeyLoginOptions(w http.ResponseWriter, r *http.Request) {
	session, ok := s.optionsSession(w, r)
	if !ok {
		return
	}
	rp, err := s.relyingParty()
	if err != nil {
		s.writeErr(w, http.StatusBadRequest, "Passkeys need a domain name for the control address.")
		return
	}
	// No credential list: the browser offers its own passkeys, and visitors
	// can't read which ones the owner has.
	assertion, ceremony, err := rp.BeginDiscoverableLogin()
	if err != nil {
		s.writeErr(w, http.StatusInternalServerError, "Waymark could not start the passkey prompt. Try again.")
		return
	}
	s.writePasskeyOptions(w, session, "login", ceremony.Challenge, assertion.Response)
}

func (s *Server) handlePasskeyLogin(w http.ResponseWriter, r *http.Request) {
	session, raw, ok := s.postSession(w, r)
	if !ok {
		return
	}
	next := sanitizeNext(r.FormValue("next"))
	sourceKey, _ := s.requestSource(r)
	if !s.limiter.allow("passkey-login:"+sourceKey, 10, 15*time.Minute, s.now()) {
		s.renderAdminLogin(w, http.StatusTooManyRequests, raw, next, "Too many attempts. Wait 15 minutes, then try again.")
		return
	}
	challenge, err := s.store.TakePasskeyChallenge(session.ID, "login", s.now())
	if err != nil {
		s.renderAdminLogin(w, http.StatusUnauthorized, raw, next, "That sign-in attempt expired. Try again.")
		return
	}
	passkey, signCount, err := s.verifyPasskeyLogin(challenge, r.FormValue("credential"))
	var in store.SignIn
	var newRaw string
	if err == nil {
		in, newRaw, err = s.newSignIn(session)
	}
	if err == nil {
		err = s.store.SignInWithPasskey(passkey.ID, signCount, s.now(), in)
	}
	if err != nil {
		log.Printf("passkey sign-in refused: %v", err)
		s.renderAdminLogin(w, http.StatusUnauthorized, raw, next, "That passkey didn't work. It may have been removed. Try another one, or use an owner link.")
		return
	}
	s.setAdminCookie(w, newRaw, adminSessionLifetime)
	http.Redirect(w, r, next, http.StatusSeeOther)
}

func (s *Server) verifyPasskeyLogin(challenge, response string) (*store.Passkey, uint32, error) {
	rp, err := s.relyingParty()
	if err != nil {
		return nil, 0, err
	}
	parsed, err := protocol.ParseCredentialRequestResponseBytes([]byte(response))
	if err != nil {
		return nil, 0, err
	}
	passkeys, err := s.store.ListPasskeys()
	if err != nil {
		return nil, 0, err
	}
	var passkey *store.Passkey
	for i := range passkeys {
		if passkeys[i].CredentialID == base64.RawURLEncoding.EncodeToString(parsed.RawID) && passkeys[i].RPID == s.rpID {
			passkey = &passkeys[i]
		}
	}
	if passkey == nil {
		return nil, 0, errors.New("unknown passkey")
	}
	publicKey, err := base64.RawURLEncoding.DecodeString(passkey.PublicKey)
	if err != nil {
		return nil, 0, err
	}
	stored := webauthn.Credential{
		ID: parsed.RawID, PublicKey: publicKey,
		Flags:         webauthn.CredentialFlags{BackupEligible: passkey.BackupEligible},
		Authenticator: webauthn.Authenticator{SignCount: passkey.SignCount},
	}
	verified, err := rp.ValidateDiscoverableLogin(
		func(_, _ []byte) (webauthn.User, error) { return owner{[]webauthn.Credential{stored}}, nil },
		webauthn.SessionData{Challenge: challenge, RelyingPartyID: s.rpID, UserVerification: protocol.VerificationRequired},
		parsed,
	)
	if err != nil {
		return nil, 0, err
	}
	// The library only flags a counter that went backwards. That means the
	// passkey was copied, so refuse it, as the Workers library does.
	if verified.Authenticator.CloneWarning {
		return nil, 0, errors.New("signature counter did not increase")
	}
	return passkey, verified.Authenticator.SignCount, nil
}

// --- manage passkeys ----------------------------------------------------------

func (s *Server) handlePasskeys(w http.ResponseWriter, r *http.Request) {
	_, raw, _ := s.adminSession(r)
	s.renderPasskeys(w, http.StatusOK, raw, "")
}

func (s *Server) renderPasskeys(w http.ResponseWriter, status int, raw, message string) {
	passkeys, err := s.store.ListPasskeys()
	if err != nil {
		http.Error(w, "could not list passkeys", http.StatusInternalServerError)
		return
	}
	tmpl := template.Must(adminPage.Clone())
	template.Must(tmpl.New("content").Parse(`<section><h1>Passkeys</h1><p role="alert"{{if not .Error}} hidden{{end}}>{{.Error}}</p>{{range .Passkeys}}<article><p><strong>{{.Label}}</strong></p><p class="muted">Added {{.CreatedAt.Format "Jan 2, 2006"}}<br>{{if .LastUsedAt}}Last used {{.LastUsedAt.Format "Jan 2, 2006"}}{{else}}Not used yet{{end}}{{if not .Works}}<br>Made for {{.RPID}}. It doesn't work on this address.{{end}}</p>{{if .Removable}}<form method="post" action="/admin/passkeys/{{.ID}}/remove"><input type="hidden" name="csrf" value="{{$.CSRF}}"><button class="danger" type="submit" aria-label="Remove {{.Label}}">Remove</button></form>{{else if .Works}}<p class="muted">To remove this passkey, add another one first.</p>{{end}}</article>{{else}}<p>You have no passkeys yet. Add one to sign in with your fingerprint, face, or device PIN. After that, the admin passcode no longer signs you in.</p>{{end}}</section><section><h2>Add a passkey</h2><form method="post" action="/admin/passkeys" data-passkey="create" data-options="/admin/passkeys/options"><input type="hidden" name="csrf" value="{{.CSRF}}"><input type="hidden" name="credential"><label for="label">Name</label><input id="label" name="label" placeholder="My laptop" required maxlength="60" autocomplete="off"><div class="actions"><button type="submit">Add passkey</button></div></form><noscript><p>Passkeys need JavaScript. Turn it on for this page.</p></noscript></section><p><a href="/admin/tokens">Device tokens</a></p><form method="post" action="/admin/logout"><input type="hidden" name="csrf" value="{{.CSRF}}"><button type="submit">Sign out</button></form>`))
	s.renderAdminStatus(w, status, tmpl, adminView{Title: "Passkeys", Passkeys: s.passkeyRows(passkeys), CSRF: s.csrfToken(raw), Error: message})
}

func (s *Server) handlePasskeyAddOptions(w http.ResponseWriter, r *http.Request) {
	session, ok := s.optionsSession(w, r)
	if !ok {
		return
	}
	rp, err := s.relyingParty()
	if err != nil {
		s.writeErr(w, http.StatusBadRequest, "Passkeys need a domain name for the control address.")
		return
	}
	passkeys, err := s.store.ListPasskeys()
	if err != nil {
		s.writeErr(w, http.StatusInternalServerError, "Waymark could not start the passkey prompt. Try again.")
		return
	}
	existing := []protocol.CredentialDescriptor{}
	for _, p := range passkeys {
		if id, err := base64.RawURLEncoding.DecodeString(p.CredentialID); err == nil && p.RPID == s.rpID {
			existing = append(existing, protocol.CredentialDescriptor{Type: protocol.PublicKeyCredentialType, CredentialID: id})
		}
	}
	creation, ceremony, err := rp.BeginRegistration(owner{}, webauthn.WithCredentialParameters(passkeyAlgorithms), webauthn.WithExclusions(existing))
	if err != nil {
		s.writeErr(w, http.StatusInternalServerError, "Waymark could not start the passkey prompt. Try again.")
		return
	}
	s.writePasskeyOptions(w, session, "register", ceremony.Challenge, creation.Response)
}

func (s *Server) handlePasskeyAdd(w http.ResponseWriter, r *http.Request) {
	session, raw, ok := s.postSession(w, r)
	if !ok {
		return
	}
	if !s.allowPasskeyChange(w, r, raw) {
		return
	}
	label := strings.TrimSpace(r.FormValue("label"))
	if label == "" || len(label) > maxPasskeyLabelBytes {
		s.renderPasskeys(w, http.StatusBadRequest, raw, "Give the passkey a shorter name, such as My laptop.")
		return
	}
	challenge, err := s.store.TakePasskeyChallenge(session.ID, "register", s.now())
	if err != nil {
		s.renderPasskeys(w, http.StatusBadRequest, raw, "That attempt expired. Try again.")
		return
	}
	credential, err := s.verifyPasskeyRegistration(challenge, r.FormValue("credential"))
	if err != nil {
		log.Printf("passkey refused: %v", err)
		s.renderPasskeys(w, http.StatusBadRequest, raw, "Waymark could not check that passkey, so it wasn't added. Try again.")
		return
	}
	id, err := randomBase64(12)
	if err != nil {
		http.Error(w, "could not add passkey", http.StatusInternalServerError)
		return
	}
	err = s.store.AddPasskey(store.Passkey{
		ID: id, CredentialID: base64.RawURLEncoding.EncodeToString(credential.ID), PublicKey: base64.RawURLEncoding.EncodeToString(credential.PublicKey),
		RPID: s.rpID, Label: label, SignCount: credential.Authenticator.SignCount, BackupEligible: credential.Flags.BackupEligible, CreatedAt: s.now(),
	})
	if errors.Is(err, store.ErrPasskeyExists) {
		s.renderPasskeys(w, http.StatusConflict, raw, "That passkey is already in the list.")
		return
	}
	if err != nil {
		http.Error(w, "could not add passkey", http.StatusInternalServerError)
		return
	}
	http.Redirect(w, r, "/admin/passkeys", http.StatusSeeOther)
}

func (s *Server) verifyPasskeyRegistration(challenge, response string) (*webauthn.Credential, error) {
	rp, err := s.relyingParty()
	if err != nil {
		return nil, err
	}
	parsed, err := protocol.ParseCredentialCreationResponseBytes([]byte(response))
	if err != nil {
		return nil, err
	}
	return rp.CreateCredential(owner{}, webauthn.SessionData{
		Challenge: challenge, RelyingPartyID: s.rpID, UserID: owner{}.WebAuthnID(),
		UserVerification: protocol.VerificationRequired, CredParams: passkeyAlgorithms,
	}, parsed)
}

func (s *Server) handlePasskeyRemove(w http.ResponseWriter, r *http.Request) {
	_, raw, ok := s.postSession(w, r)
	if !ok {
		return
	}
	if !s.allowPasskeyChange(w, r, raw) {
		return
	}
	err := s.store.RemovePasskey(r.PathValue("id"), s.rpID)
	if errors.Is(err, store.ErrLastPasskey) {
		s.renderPasskeys(w, http.StatusConflict, raw, "Add another passkey before you remove this one.")
		return
	}
	if err != nil && !errors.Is(err, store.ErrNotFound) {
		http.Error(w, "could not remove passkey", http.StatusInternalServerError)
		return
	}
	http.Redirect(w, r, "/admin/passkeys", http.StatusSeeOther)
}

func (s *Server) allowPasskeyChange(w http.ResponseWriter, r *http.Request, raw string) bool {
	sourceKey, _ := s.requestSource(r)
	if s.limiter.allow("passkey-change:"+sourceKey, 20, 15*time.Minute, s.now()) {
		return true
	}
	s.renderPasskeys(w, http.StatusTooManyRequests, raw, "Too many attempts. Wait 15 minutes, then try again.")
	return false
}

// --- owner links --------------------------------------------------------------

// CreateOwnerLink stores the hash of a new one-time owner link and returns the
// link. Whoever opens it and confirms becomes the owner.
func CreateOwnerLink(st *store.Store, controlBaseURL string) (string, error) {
	controlURL, _, _, err := parseConfiguredOrigin(controlBaseURL)
	if err != nil {
		return "", errors.New("CONTROL_BASE_URL " + err.Error())
	}
	if controlURL == "" {
		return "", errors.New("CONTROL_BASE_URL is required")
	}
	secret, err := randomBase64(32)
	if err != nil {
		return "", err
	}
	now := time.Now()
	if err := st.CreateOwnerLink(hashHighEntropy(secret), now, now.Add(ownerLinkLifetime)); err != nil {
		return "", err
	}
	return controlURL + "/admin/owner-link#" + secret, nil
}

func (s *Server) handleOwnerLink(w http.ResponseWriter, r *http.Request) {
	raw, ok := s.anonymousSession(w, r)
	if !ok {
		return
	}
	s.renderOwnerLink(w, http.StatusOK, raw, "")
}

func (s *Server) renderOwnerLink(w http.ResponseWriter, status int, raw, message string) {
	tmpl := template.Must(adminPage.Clone())
	template.Must(tmpl.New("content").Parse(`<section><h1>Sign in with an owner link</h1><p role="alert"{{if not .Error}} hidden{{end}}>{{.Error}}</p><p>This signs in this browser as the owner for 30 days. The link then stops working.</p><form method="post" action="/admin/owner-link" data-owner-link><input type="hidden" name="csrf" value="{{.CSRF}}"><input type="hidden" name="secret"><div class="actions"><button type="submit" disabled>Sign in as owner</button></div></form><noscript><p>Owner links need JavaScript. Turn it on for this page.</p></noscript></section><section><h2>Need a new link?</h2><p>Run this on the machine that hosts Waymark:</p>` + ownerLinkCommand + `</section>`))
	s.renderAdminStatus(w, status, tmpl, adminView{Title: "Owner link", CSRF: s.csrfToken(raw), Error: message})
}

func (s *Server) handleOwnerLinkPost(w http.ResponseWriter, r *http.Request) {
	session, raw, ok := s.postSession(w, r)
	if !ok {
		return
	}
	sourceKey, _ := s.requestSource(r)
	if !s.limiter.allow("owner-link:"+sourceKey, 10, 15*time.Minute, s.now()) {
		s.renderOwnerLink(w, http.StatusTooManyRequests, raw, "Too many attempts. Wait 15 minutes, then make a new link.")
		return
	}
	in, newRaw, err := s.newSignIn(session)
	if err == nil {
		err = s.store.UseOwnerLink(hashHighEntropy(r.FormValue("secret")), s.now(), in)
	}
	if errors.Is(err, store.ErrNotFound) {
		s.renderOwnerLink(w, http.StatusUnauthorized, raw, "This link was already used or has expired. Make a new one.")
		return
	}
	if err != nil {
		log.Printf("owner link: %v", err)
		http.Error(w, "could not use owner link", http.StatusInternalServerError)
		return
	}
	s.setAdminCookie(w, newRaw, adminSessionLifetime)
	http.Redirect(w, r, "/admin/passkeys", http.StatusSeeOther)
}
