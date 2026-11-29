// Package asset defines the publishable asset contract shared by the server
// and CLI: which file names are accepted, the content type each extension is
// served with, and the per-asset size limit.
//
// Assets let a page reference images, fonts, data files, 3D models, media, and
// scripts that do not fit (or do not belong) inline in its HTML document. The
// extension decides the served content type; clients cannot choose arbitrary
// types. workers/src/assets.ts mirrors this table exactly.
package asset

import (
	"errors"
	"fmt"
	"strings"
)

// MaxBytes caps one asset. Cloudflare D1 limits a row to 2,000,000 bytes, so
// this leaves room for metadata while matching the Go server's limit.
const MaxBytes = 1_500_000

// MaxNameBytes caps the stored file name used in the public URL.
const MaxNameBytes = 128

// types maps a lowercase extension to the Content-Type it is served with.
var types = map[string]string{
	// Images and textures.
	"png":  "image/png",
	"jpg":  "image/jpeg",
	"jpeg": "image/jpeg",
	"gif":  "image/gif",
	"webp": "image/webp",
	"avif": "image/avif",
	"svg":  "image/svg+xml",
	"ico":  "image/x-icon",
	"ktx2": "image/ktx2",
	"hdr":  "image/vnd.radiance",
	"exr":  "image/x-exr",
	// Fonts.
	"woff2": "font/woff2",
	"woff":  "font/woff",
	"ttf":   "font/ttf",
	"otf":   "font/otf",
	// Data.
	"json":    "application/json; charset=utf-8",
	"geojson": "application/geo+json; charset=utf-8",
	"csv":     "text/csv; charset=utf-8",
	"tsv":     "text/tab-separated-values; charset=utf-8",
	"txt":     "text/plain; charset=utf-8",
	"md":      "text/markdown; charset=utf-8",
	"xml":     "application/xml; charset=utf-8",
	"parquet": "application/vnd.apache.parquet",
	"arrow":   "application/vnd.apache.arrow.file",
	// 3D models and binary buffers.
	"glb":  "model/gltf-binary",
	"gltf": "model/gltf+json; charset=utf-8",
	"bin":  "application/octet-stream",
	"obj":  "model/obj",
	"mtl":  "model/mtl",
	"stl":  "model/stl",
	"ply":  "application/octet-stream",
	"usdz": "model/vnd.usdz+zip",
	// Audio and video.
	"mp3":  "audio/mpeg",
	"ogg":  "audio/ogg",
	"wav":  "audio/wav",
	"m4a":  "audio/mp4",
	"mp4":  "video/mp4",
	"webm": "video/webm",
	"vtt":  "text/vtt; charset=utf-8",
	// Code the page loads itself (pages already run publisher JavaScript).
	"js":   "text/javascript; charset=utf-8",
	"mjs":  "text/javascript; charset=utf-8",
	"css":  "text/css; charset=utf-8",
	"wasm": "application/wasm",
}

// ContentType validates name and returns the Content-Type its extension maps
// to. Names are a single path segment of ASCII letters, digits, '.', '_', and
// '-', starting with a letter or digit, with a supported extension.
func ContentType(name string) (string, error) {
	if name == "" {
		return "", errors.New("asset name is required")
	}
	if len(name) > MaxNameBytes {
		return "", fmt.Errorf("asset name exceeds maximum of %d bytes", MaxNameBytes)
	}
	for i := 0; i < len(name); i++ {
		c := name[i]
		alnum := c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9'
		if i == 0 && !alnum {
			return "", errors.New("asset name must start with a letter or digit")
		}
		if !alnum && c != '.' && c != '_' && c != '-' {
			return "", errors.New("asset name may contain only letters, digits, '.', '_', and '-'")
		}
	}
	dot := strings.LastIndexByte(name, '.')
	if dot < 0 || dot == len(name)-1 {
		return "", errors.New("asset name needs a file extension")
	}
	ext := strings.ToLower(name[dot+1:])
	contentType, ok := types[ext]
	if !ok {
		return "", fmt.Errorf("unsupported asset type: .%s", ext)
	}
	return contentType, nil
}

// Extensions returns the supported extensions, for help text.
func Extensions() []string {
	out := make([]string, 0, len(types))
	for ext := range types {
		out = append(out, ext)
	}
	return out
}
