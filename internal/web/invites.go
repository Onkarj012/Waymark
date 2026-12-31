package web

import (
	"errors"
	"log"
	"net/http"
	"time"
	"unicode/utf8"

	"github.com/Onkarj012/Waymark/internal/store"
)

const (
	inviteLifetime    = 24 * time.Hour
	maxOpenInvites    = 20
	maxInviteNameSize = 60 // characters, as in the form
)

// handleJoinPage is what an invite link shows in a browser. The secret is after
// "#", so it never gets here, and the page starts no session.
func (s *Server) handleJoinPage(w http.ResponseWriter, r *http.Request) {
	s.render(w, http.StatusOK, "", "join", adminView{Title: "Connect a computer"})
}

func (s *Server) handleInviteCreate(w http.ResponseWriter, r *http.Request) {
	_, raw, ok := s.postSession(w, r)
	if !ok {
		return
	}
	full := r.FormValue("access") == "full"
	name := cleanName(r.FormValue("name"))
	if name == "" || utf8.RuneCountInString(name) > maxInviteNameSize {
		s.renderDevices(w, r, http.StatusBadRequest, raw, adminView{
			Error: "Give the computer a short name, such as Kitchen laptop.", Name: name, NameProblem: true, Full: full,
		})
		return
	}
	scopes := "pages:read"
	if full {
		scopes = "pages:read pages:write"
	}
	secret, err := randomBase64(32)
	if err != nil {
		s.broken(w, r, "make an invite", err)
		return
	}
	id, err := randomBase64(12)
	if err != nil {
		s.broken(w, r, "make an invite", err)
		return
	}
	now := s.now()
	err = s.store.CreateInvite(store.Invite{
		ID: id, SecretHash: hashHighEntropy(secret), DeviceLabel: name, Scopes: scopes, CreatedAt: now, ExpiresAt: now.Add(inviteLifetime),
	}, maxOpenInvites)
	if errors.Is(err, store.ErrLimitReached) {
		s.renderDevices(w, r, http.StatusConflict, raw, adminView{
			Error: "You have " + countWord(maxOpenInvites) + " open invites. Cancel one first.", Name: name, Full: full,
		})
		return
	}
	if err != nil {
		s.broken(w, r, "make an invite", err)
		return
	}
	// The only time the secret is shown, so this can't redirect.
	s.renderDevices(w, r, http.StatusOK, raw, adminView{Ready: &readyInvite{
		Name: name, Command: "waymark join '" + s.controlURL + "/join#" + secret + "'", Full: full,
	}})
}

// handleInviteGet answers a browser that opens the form's address again.
func (s *Server) handleInviteGet(w http.ResponseWriter, r *http.Request) {
	http.Redirect(w, r, devicesPath, http.StatusSeeOther)
}

func (s *Server) handleInviteCancel(w http.ResponseWriter, r *http.Request) {
	if _, _, ok := s.postSession(w, r); !ok {
		return
	}
	if err := s.store.CancelInvite(r.PathValue("id")); err != nil {
		s.broken(w, r, "cancel the invite", err)
		return
	}
	http.Redirect(w, r, devicesPath, http.StatusSeeOther)
}

type joinRequest struct {
	Secret string `json:"secret"`
}

// handleJoin gives the computer that has an invite's secret a device token.
func (s *Server) handleJoin(w http.ResponseWriter, r *http.Request) {
	if !s.allow(w, r, "join", 20, 15*time.Minute, func() { s.writeErr(w, http.StatusTooManyRequests, "rate_limited") }) {
		return
	}
	var req joinRequest
	if !s.decode(w, r, &req) {
		return
	}
	rawToken, id, prefix, err := newAPIToken()
	if err != nil {
		s.writeErr(w, http.StatusInternalServerError, "could not issue token")
		return
	}
	now := s.now()
	token, err := s.store.UseInvite(hashHighEntropy(req.Secret), store.APIToken{
		ID: id, TokenHash: hashHighEntropy(rawToken), DisplayPrefix: prefix, CreatedAt: now, ExpiresAt: now.Add(time.Duration(s.tokenTTLDays) * 24 * time.Hour),
	})
	if errors.Is(err, store.ErrNotFound) {
		s.writeErr(w, http.StatusBadRequest, "invalid_invite")
		return
	}
	if err != nil {
		log.Printf("join: %v", err)
		s.writeErr(w, http.StatusInternalServerError, "could not use the invite")
		return
	}
	s.writeJSON(w, http.StatusOK, map[string]any{
		"access_token": rawToken, "token_type": "Bearer", "expires_in": s.tokenTTLDays * 86400, "scope": token.Scopes, "device_label": token.DeviceLabel,
	})
}
