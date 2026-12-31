package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestAssetUploadLimitUsesExactCommaSeparatedBytes(t *testing.T) {
	path := filepath.Join(t.TempDir(), "large.png")
	if err := os.WriteFile(path, make([]byte, 1_500_001), 0o600); err != nil {
		t.Fatal(err)
	}
	err := cmdAssetUpload([]string{path})
	if err == nil || !strings.Contains(err.Error(), "1,500,001 bytes exceeds the 1,500,000-byte limit") {
		t.Fatalf("cmdAssetUpload() error = %v", err)
	}
}
