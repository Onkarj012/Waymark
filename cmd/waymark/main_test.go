package main

import (
	"strings"
	"testing"
)

func TestInsufficientScopeErrorExplainsReadOnlyDevice(t *testing.T) {
	err := apiError(403, []byte(`{"error":"insufficient_scope"}`))
	if err == nil || !strings.Contains(err.Error(), "this device has read-only scope") {
		t.Fatalf("apiError() = %v, want read-only scope guidance", err)
	}
}
