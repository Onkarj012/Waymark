package web

import (
	"bytes"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"time"

	"github.com/Onkarj012/Waymark/internal/asset"
	"github.com/Onkarj012/Waymark/internal/store"
)

type assetResp struct {
	ID          string     `json:"id"`
	Name        string     `json:"name"`
	URL         string     `json:"url"`
	ContentType string     `json:"content_type"`
	Size        int        `json:"size"`
	SHA256      string     `json:"sha256"`
	CreatedAt   time.Time  `json:"created_at"`
	ExpiresAt   *time.Time `json:"expires_at,omitempty"`
}

func (s *Server) assetURL(id, name string) string {
	return s.baseURL + "/a/" + id + "/" + name
}

func (s *Server) toAssetResp(a *store.Asset) assetResp {
	return assetResp{
		ID: a.ID, Name: a.Name, URL: s.assetURL(a.ID, a.Name), ContentType: a.ContentType,
		Size: a.Size, SHA256: a.SHA256, CreatedAt: a.CreatedAt, ExpiresAt: a.ExpiresAt,
	}
}

// handleCreateAsset stores the raw request body as an asset. The file name
// comes from ?name= and determines the served content type; ?ttl_days=N
// optionally expires it.
func (s *Server) handleCreateAsset(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	name := query.Get("name")
	contentType, err := asset.ContentType(name)
	if err != nil {
		s.writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	ttlDays := 0
	if v := query.Get("ttl_days"); v != "" {
		ttlDays, err = strconv.Atoi(v)
		if err != nil || ttlDays < 0 {
			s.writeErr(w, http.StatusBadRequest, "ttl_days must be a non-negative integer")
			return
		}
		if ttlDays > maxTTLDays {
			s.writeErr(w, http.StatusBadRequest, ttlTooLong)
			return
		}
	}
	data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, asset.MaxBytes))
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			s.writeErr(w, http.StatusRequestEntityTooLarge, fmt.Sprintf("asset exceeds maximum of %d bytes", asset.MaxBytes))
		} else {
			s.writeErr(w, http.StatusBadRequest, "could not read request body")
		}
		return
	}
	if len(data) == 0 {
		s.writeErr(w, http.StatusBadRequest, "asset is empty")
		return
	}

	now := s.now().UTC()
	a := &store.Asset{
		Name: name, ContentType: contentType, Data: data, Size: len(data),
		SHA256:    fmt.Sprintf("%x", sha256.Sum256(data)),
		CreatedAt: now, ExpiresAt: ttlToExpiry(now, ttlDays),
	}
	var createErr error
	for attempt := 0; attempt < 5; attempt++ {
		id, err := newID()
		if err != nil {
			s.writeErr(w, http.StatusInternalServerError, "could not generate id")
			return
		}
		a.ID = id
		if createErr = s.store.CreateAsset(a); createErr == nil {
			break
		}
	}
	if createErr != nil {
		s.writeErr(w, http.StatusInternalServerError, "could not save asset")
		return
	}
	s.writeJSON(w, http.StatusCreated, s.toAssetResp(a))
}

func (s *Server) handleListAssets(w http.ResponseWriter, r *http.Request) {
	limit := 50
	if v := r.URL.Query().Get("limit"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n >= 0 {
			limit = n
		}
	}
	assets, err := s.store.ListAssets(limit)
	if err != nil {
		s.writeErr(w, http.StatusInternalServerError, "could not list assets")
		return
	}
	out := make([]assetResp, 0, len(assets))
	for i := range assets {
		out = append(out, s.toAssetResp(&assets[i]))
	}
	s.writeJSON(w, http.StatusOK, map[string]any{"assets": out})
}

func (s *Server) handleGetAssetMeta(w http.ResponseWriter, r *http.Request) {
	a, err := s.store.GetAssetMeta(r.PathValue("id"))
	if errors.Is(err, store.ErrAssetNotFound) {
		s.writeErr(w, http.StatusNotFound, "asset not found")
		return
	}
	if err != nil {
		s.writeErr(w, http.StatusInternalServerError, "could not load asset")
		return
	}
	s.writeJSON(w, http.StatusOK, s.toAssetResp(a))
}

func (s *Server) handleDeleteAsset(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	err := s.store.DeleteAsset(id)
	if errors.Is(err, store.ErrAssetNotFound) {
		s.writeErr(w, http.StatusNotFound, "asset not found")
		return
	}
	if err != nil {
		s.writeErr(w, http.StatusInternalServerError, "could not delete asset")
		return
	}
	s.writeJSON(w, http.StatusOK, map[string]any{"id": id, "deleted": true})
}

// handleServeAsset serves an asset's bytes on the content origin. The name
// segment must match the stored name exactly so each asset has one URL.
// Range requests are supported for media seeking. Assets are readable
// cross-origin so pages previewed from file:// and WebGL
// texture loads with crossOrigin work; a sandbox CSP keeps a directly opened
// SVG from running script.
func (s *Server) handleServeAsset(w http.ResponseWriter, r *http.Request) {
	a, err := s.store.GetAsset(r.PathValue("id"))
	if errors.Is(err, store.ErrAssetNotFound) || (err == nil && a.Name != r.PathValue("name")) {
		http.NotFound(w, r)
		return
	}
	if err != nil {
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	if a.ExpiresAt != nil && !a.ExpiresAt.After(s.now()) {
		http.NotFound(w, r)
		return
	}
	setAssetHeaders(w.Header(), a.ContentType)
	w.Header().Set("ETag", `"`+a.SHA256+`"`)
	// ServeContent handles HEAD, If-None-Match, and byte ranges (Safari needs
	// Range support to play video; seeking audio/video relies on it too).
	http.ServeContent(w, r, a.Name, time.Time{}, bytes.NewReader(a.Data))
}

func setAssetHeaders(h http.Header, contentType string) {
	h.Set("Content-Type", contentType)
	h.Set("Cache-Control", "public, max-age=3600")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("X-Robots-Tag", "noindex, nofollow")
	h.Set("Access-Control-Allow-Origin", "*")
	h.Set("Cross-Origin-Resource-Policy", "cross-origin")
	h.Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox")
}
