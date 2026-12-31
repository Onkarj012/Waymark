package web

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/Onkarj012/Waymark/internal/asset"
	"github.com/Onkarj012/Waymark/internal/store"
)

func assetTestServer(t *testing.T) (*Server, *store.Store, string) {
	t.Helper()
	st, err := store.Open(filepath.Join(t.TempDir(), "assets.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	return newDeviceTestServer(t, st), st, seedDeviceToken(t, st)
}

func uploadAsset(t *testing.T, h http.Handler, token, query string, data []byte) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "http://control.localhost/api/assets?"+query, bytes.NewReader(data))
	req.Host = "control.localhost"
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/octet-stream")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func publicGet(h http.Handler, path string, header map[string]string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodGet, "http://pages.localhost"+path, nil)
	req.Host = "pages.localhost"
	for k, v := range header {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestAssetUploadServeListDelete(t *testing.T) {
	h, _, token := assetTestServer(t)
	png := []byte("\x89PNG\r\n\x1a\nfake-image-bytes")

	rec := uploadAsset(t, h, token, "name=chart.png&ttl_days=7", png)
	if rec.Code != http.StatusCreated {
		t.Fatalf("upload status = %d, body = %s", rec.Code, rec.Body.String())
	}
	var created assetResp
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	if len(created.ID) != 12 || created.Name != "chart.png" || created.ContentType != "image/png" || created.Size != len(png) {
		t.Fatalf("created = %+v", created)
	}
	if created.URL != "http://pages.localhost/a/"+created.ID+"/chart.png" {
		t.Fatalf("url = %q", created.URL)
	}
	if created.SHA256 != fmt.Sprintf("%x", sha256.Sum256(png)) || created.ExpiresAt == nil {
		t.Fatalf("created = %+v", created)
	}

	served := publicGet(h, "/a/"+created.ID+"/chart.png", nil)
	if served.Code != http.StatusOK || !bytes.Equal(served.Body.Bytes(), png) {
		t.Fatalf("serve status = %d", served.Code)
	}
	for header, want := range map[string]string{
		"Content-Type":                 "image/png",
		"X-Content-Type-Options":       "nosniff",
		"Access-Control-Allow-Origin":  "*",
		"Cross-Origin-Resource-Policy": "cross-origin",
		"X-Robots-Tag":                 "noindex, nofollow",
		"Content-Security-Policy":      "default-src 'none'; style-src 'unsafe-inline'; sandbox",
		"ETag":                         `"` + created.SHA256 + `"`,
	} {
		if got := served.Header().Get(header); got != want {
			t.Errorf("%s = %q, want %q", header, got, want)
		}
	}
	if notModified := publicGet(h, "/a/"+created.ID+"/chart.png", map[string]string{"If-None-Match": `"` + created.SHA256 + `"`}); notModified.Code != http.StatusNotModified {
		t.Fatalf("conditional status = %d", notModified.Code)
	}
	ranged := publicGet(h, "/a/"+created.ID+"/chart.png", map[string]string{"Range": "bytes=1-3"})
	if ranged.Code != http.StatusPartialContent || ranged.Body.String() != "PNG" || ranged.Header().Get("Content-Range") != fmt.Sprintf("bytes 1-3/%d", len(png)) {
		t.Fatalf("range = %d %q %q", ranged.Code, ranged.Body.String(), ranged.Header().Get("Content-Range"))
	}
	if wrongName := publicGet(h, "/a/"+created.ID+"/other.png", nil); wrongName.Code != http.StatusNotFound {
		t.Fatalf("wrong name status = %d", wrongName.Code)
	}

	list := authenticatedRequest(t, h, http.MethodGet, "control.localhost", "/api/assets", token, nil)
	var listed struct {
		Assets []assetResp `json:"assets"`
	}
	if err := json.Unmarshal(list.Body.Bytes(), &listed); err != nil || len(listed.Assets) != 1 || listed.Assets[0].ID != created.ID || listed.Assets[0].Size != len(png) {
		t.Fatalf("list = %s (%v)", list.Body.String(), err)
	}
	meta := authenticatedRequest(t, h, http.MethodGet, "control.localhost", "/api/assets/"+created.ID, token, nil)
	if meta.Code != http.StatusOK || !strings.Contains(meta.Body.String(), created.SHA256) {
		t.Fatalf("meta = %d %s", meta.Code, meta.Body.String())
	}

	deleted := authenticatedRequest(t, h, http.MethodDelete, "control.localhost", "/api/assets/"+created.ID, token, nil)
	if deleted.Code != http.StatusOK {
		t.Fatalf("delete status = %d", deleted.Code)
	}
	if gone := publicGet(h, "/a/"+created.ID+"/chart.png", nil); gone.Code != http.StatusNotFound {
		t.Fatalf("deleted asset status = %d", gone.Code)
	}
	if again := authenticatedRequest(t, h, http.MethodDelete, "control.localhost", "/api/assets/"+created.ID, token, nil); again.Code != http.StatusNotFound {
		t.Fatalf("second delete status = %d", again.Code)
	}
}

func TestAssetUploadValidation(t *testing.T) {
	h, _, token := assetTestServer(t)
	for _, tc := range []struct {
		query string
		data  []byte
		code  int
		want  string
	}{
		{"", []byte("x"), http.StatusBadRequest, "name is required"},
		{"name=page.html", []byte("x"), http.StatusBadRequest, "unsupported asset type"},
		{"name=../x.png", []byte("x"), http.StatusBadRequest, "start with a letter or digit"},
		{"name=a.png&ttl_days=-1", []byte("x"), http.StatusBadRequest, "ttl_days"},
		{"name=a.png&ttl_days=36501", []byte("x"), http.StatusBadRequest, "ttl_days"},
		{"name=a.png", nil, http.StatusBadRequest, "asset is empty"},
		{"name=a.png", bytes.Repeat([]byte("x"), asset.MaxBytes+1), http.StatusRequestEntityTooLarge, "exceeds maximum"},
	} {
		rec := uploadAsset(t, h, token, tc.query, tc.data)
		if rec.Code != tc.code || !strings.Contains(rec.Body.String(), tc.want) {
			t.Errorf("query %q: status %d body %s, want %d containing %q", tc.query, rec.Code, rec.Body.String(), tc.code, tc.want)
		}
	}
	if rec := uploadAsset(t, h, token, "name=a.png", bytes.Repeat([]byte("x"), asset.MaxBytes)); rec.Code != http.StatusCreated {
		t.Fatalf("max-size upload status = %d", rec.Code)
	}
}

func TestAssetRoutesRespectOriginsAndScopes(t *testing.T) {
	h, st, token := assetTestServer(t)
	// Public host cannot reach the asset API, even with a token.
	req := httptest.NewRequest(http.MethodPost, "http://pages.localhost/api/assets?name=a.png", strings.NewReader("x"))
	req.Host = "pages.localhost"
	req.Header.Set("Authorization", "Bearer "+token)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusMisdirectedRequest {
		t.Fatalf("public-host upload status = %d", rec.Code)
	}
	// Control host does not serve asset bytes.
	created := uploadAsset(t, h, token, "name=a.png", []byte("x"))
	var a assetResp
	json.Unmarshal(created.Body.Bytes(), &a)
	controlGet := httptest.NewRequest(http.MethodGet, "http://control.localhost/a/"+a.ID+"/a.png", nil)
	controlGet.Host = "control.localhost"
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, controlGet)
	if rec.Code != http.StatusMisdirectedRequest {
		t.Fatalf("control-host asset status = %d", rec.Code)
	}
	// No token.
	if rec := uploadAsset(t, h, "", "name=a.png", []byte("x")); rec.Code != http.StatusUnauthorized {
		t.Fatalf("anonymous upload status = %d", rec.Code)
	}
	// Read-only token cannot upload.
	now := time.Now().UTC()
	grant := store.DeviceAuthorization{
		ID: "ro-grant", DeviceCodeHash: "ro-code", DeviceSecretHash: "ro-secret", UserCodeHash: "ro-user",
		DeviceLabel: "read-only", Scopes: "pages:read", SourceKey: "ro-source", SourceHint: "local",
		CreatedAt: now, ExpiresAt: now.Add(time.Minute), PollIntervalSeconds: 5,
	}
	if err := st.CreateDeviceAuthorization(grant, 5, 50); err != nil {
		t.Fatal(err)
	}
	if err := st.DecideDeviceAuthorization(grant.UserCodeHash, "approved", now); err != nil {
		t.Fatal(err)
	}
	raw := "waymark_ro.secret"
	if _, err := st.PollDeviceAuthorization(grant.DeviceCodeHash, grant.DeviceSecretHash, now, store.APIToken{
		ID: "ro", TokenHash: hashHighEntropy(raw), DisplayPrefix: "waymark_ro", DeviceLabel: "read-only",
		Scopes: "pages:read", CreatedAt: now, ExpiresAt: now.Add(time.Hour),
	}); err != nil {
		t.Fatal(err)
	}
	if rec := uploadAsset(t, h, raw, "name=a.png", []byte("x")); rec.Code != http.StatusForbidden {
		t.Fatalf("read-only upload status = %d", rec.Code)
	}
}

func TestExpiredAssetsAreHiddenAndSwept(t *testing.T) {
	h, st, token := assetTestServer(t)
	rec := uploadAsset(t, h, token, "name=data.json&ttl_days=1", []byte(`{"a":1}`))
	var a assetResp
	json.Unmarshal(rec.Body.Bytes(), &a)
	if a.ContentType != "application/json; charset=utf-8" {
		t.Fatalf("content type = %q", a.ContentType)
	}
	h.now = func() time.Time { return time.Now().Add(48 * time.Hour) }
	if served := publicGet(h, "/a/"+a.ID+"/data.json", nil); served.Code != http.StatusNotFound {
		t.Fatalf("expired asset status = %d", served.Code)
	}
	n, err := st.DeleteExpiredAssets(time.Now().Add(48 * time.Hour))
	if err != nil || n != 1 {
		t.Fatalf("sweep = %d, %v", n, err)
	}
}

func TestPublicPagesAreNoindex(t *testing.T) {
	h, _, token := assetTestServer(t)
	created := authenticatedRequest(t, h, http.MethodPost, "control.localhost", "/api/pages", token,
		bytes.NewReader(createJSON(t, "T", validRawHTML("T", "<p>x</p>"), nil)))
	var p struct {
		ID string `json:"id"`
	}
	json.Unmarshal(created.Body.Bytes(), &p)
	if got := publicGet(h, "/p/"+p.ID, nil).Header().Get("X-Robots-Tag"); got != "noindex, nofollow" {
		t.Fatalf("X-Robots-Tag = %q", got)
	}
}

func TestLogPathRedactsAssetIDs(t *testing.T) {
	for input, want := range map[string]string{
		"/a/secret/chart.png": "/a/[redacted]",
		"/api/assets/secret":  "/api/assets/[redacted]",
		"/api/assets":         "/api/assets",
	} {
		if got := logPath(input); got != want {
			t.Errorf("logPath(%q) = %q, want %q", input, got, want)
		}
	}
}
