package web

import (
	_ "embed"
	"encoding/base64"
	"errors"
	"io"
	"log"
	"net/http"
	"slices"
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
	ID, Name, RPID  string
	Added, LastUsed string
	Works           bool // made for this control address
	Removable       bool
}

func (s *Server) passkeyRows(passkeys []store.Passkey) []passkeyRow {
	working := 0
	for _, p := range passkeys {
		if p.RPID == s.rpID {
			working++
		}
	}
	now := s.now()
	rows := make([]passkeyRow, 0, len(passkeys))
	for _, p := range passkeys {
		works := p.RPID == s.rpID
		rows = append(rows, passkeyRow{
			ID: p.ID, Name: shownName(p.Label), RPID: p.RPID, Added: "Added " + shortDate(p.CreatedAt), LastUsed: lastUsedText(p.LastUsedAt, now),
			Works: works, Removable: working > 1 || (working == 1 && !works),
		})
	}
	// The ones that work come first.
	slices.SortStableFunc(rows, func(a, b passkeyRow) int {
		switch {
		case a.Works == b.Works:
			return 0
		case a.Works:
			return -1
		}
		return 1
	})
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
	r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
	if err := r.ParseForm(); err != nil {
		s.problem(w, r, http.StatusBadRequest, "That didn't work", "Waymark could not read the form. Go back and try again.")
		return nil, "", false
	}
	if !s.validOrigin(r) {
		s.problem(w, r, http.StatusForbidden, "That didn't work", "The request didn't come from this page. Go back, reload the page, and try again.")
		return nil, "", false
	}
	session, raw, err := s.adminSession(r)
	if err != nil || !s.validCSRF(raw, r.FormValue("csrf")) {
		s.expired(w, r)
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
	if !s.allow(w, r, "passkey-options", 30, 15*time.Minute, func() {
		s.writeErr(w, http.StatusTooManyRequests, tooManyAttempts)
	}) {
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
	if !s.allow(w, r, "passkey-login", 10, 15*time.Minute, func() {
		s.renderAdminLogin(w, r, http.StatusTooManyRequests, raw, next, tooManyAttempts)
	}) {
		return
	}
	challenge, err := s.store.TakePasskeyChallenge(session.ID, "login", s.now())
	if err != nil {
		s.renderAdminLogin(w, r, http.StatusUnauthorized, raw, next, "That sign-in attempt expired. Try again.")
		return
	}
	passkey, signCount, err := s.verifyPasskeyLogin(challenge, r.FormValue("credential"))
	var in store.SignIn
	var newRaw string
	if err == nil {
		in, newRaw, err = s.newSignIn(session)
	}
	if err == nil {
		err = s.store.SignInWithPasskey(passkey.ID, signCount, in)
	}
	if err != nil {
		log.Printf("passkey sign-in refused: %v", err)
		s.renderAdminLogin(w, r, http.StatusUnauthorized, raw, next, "That passkey didn't work. It may have been removed. Try another one, or use an owner link.")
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
	s.renderPasskeys(w, r, http.StatusOK, raw, "")
}

func (s *Server) renderPasskeys(w http.ResponseWriter, r *http.Request, status int, raw, message string) {
	passkeys, err := s.store.ListPasskeys()
	if err != nil {
		s.broken(w, r, "list your passkeys", err)
		return
	}
	view := adminView{Title: "Passkeys", Current: "passkeys", SignedIn: true, Passkeys: s.passkeyRows(passkeys), Error: message}
	page, working := "passkeys", 0
	for _, row := range view.Passkeys {
		if row.Works {
			working++
		}
	}
	view.Summary = passkeysSummary(working, len(passkeys))
	if len(passkeys) == 0 {
		page = "first-passkey"
	}
	s.render(w, status, raw, page, view)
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
		s.renderPasskeys(w, r, http.StatusBadRequest, raw, "Give the passkey a shorter name, such as My laptop.")
		return
	}
	challenge, err := s.store.TakePasskeyChallenge(session.ID, "register", s.now())
	if err != nil {
		s.renderPasskeys(w, r, http.StatusBadRequest, raw, "That attempt expired. Try again.")
		return
	}
	credential, err := s.verifyPasskeyRegistration(challenge, r.FormValue("credential"))
	if err != nil {
		log.Printf("passkey refused: %v", err)
		s.renderPasskeys(w, r, http.StatusBadRequest, raw, "Waymark could not check that passkey, so it wasn't added. Try again.")
		return
	}
	id, err := randomBase64(12)
	if err != nil {
		s.broken(w, r, "add the passkey", err)
		return
	}
	err = s.store.AddPasskey(store.Passkey{
		ID: id, CredentialID: base64.RawURLEncoding.EncodeToString(credential.ID), PublicKey: base64.RawURLEncoding.EncodeToString(credential.PublicKey),
		RPID: s.rpID, Label: label, SignCount: credential.Authenticator.SignCount, BackupEligible: credential.Flags.BackupEligible, CreatedAt: s.now(),
	})
	if errors.Is(err, store.ErrPasskeyExists) {
		s.renderPasskeys(w, r, http.StatusConflict, raw, "That passkey is already in the list.")
		return
	}
	if err != nil {
		s.broken(w, r, "add the passkey", err)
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
		s.renderPasskeys(w, r, http.StatusConflict, raw, "Add another passkey before you remove this one.")
		return
	}
	if err != nil && !errors.Is(err, store.ErrNotFound) {
		s.broken(w, r, "remove the passkey", err)
		return
	}
	http.Redirect(w, r, "/admin/passkeys", http.StatusSeeOther)
}

func (s *Server) allowPasskeyChange(w http.ResponseWriter, r *http.Request, raw string) bool {
	return s.allow(w, r, "passkey-change", 20, 15*time.Minute, func() {
		s.renderPasskeys(w, r, http.StatusTooManyRequests, raw, tooManyAttempts)
	})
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
	s.render(w, http.StatusOK, raw, "owner-link", adminView{Title: "Owner link"})
}

func (s *Server) handleOwnerLinkPost(w http.ResponseWriter, r *http.Request) {
	session, raw, ok := s.postSession(w, r)
	if !ok {
		return
	}
	if !s.allow(w, r, "owner-link", 10, 15*time.Minute, func() { s.tooMany(w, r) }) {
		return
	}
	in, newRaw, err := s.newSignIn(session)
	if err == nil {
		err = s.store.UseOwnerLink(hashHighEntropy(r.FormValue("secret")), in)
	}
	if errors.Is(err, store.ErrNotFound) {
		passkeys, err := s.store.ListPasskeys()
		if err != nil {
			s.broken(w, r, "check your passkeys", err)
			return
		}
		s.render(w, http.StatusUnauthorized, raw, "owner-link-used", adminView{Title: "Owner link", Passkeys: s.passkeyRows(passkeys)})
		return
	}
	if err != nil {
		s.broken(w, r, "use the owner link", err)
		return
	}
	s.setAdminCookie(w, newRaw, adminSessionLifetime)
	http.Redirect(w, r, "/admin/passkeys", http.StatusSeeOther)
}
