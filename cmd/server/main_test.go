package main

import "testing"

func TestTrustForwardedIPFromEnvRequiresLiteralTrue(t *testing.T) {
	t.Setenv("RAILWAY_ENVIRONMENT_ID", "railway")
	tests := []struct {
		name  string
		value string
		want  bool
	}{
		{name: "unset", want: false},
		{name: "false", value: "false", want: false},
		{name: "other casing", value: "TRUE", want: false},
		{name: "true", value: "true", want: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if tt.name == "unset" {
				t.Setenv("WAYMARK_TRUST_FORWARDED_IP", "")
			} else {
				t.Setenv("WAYMARK_TRUST_FORWARDED_IP", tt.value)
			}
			if got := trustForwardedIPFromEnv(); got != tt.want {
				t.Fatalf("trustForwardedIPFromEnv() = %t, want %t", got, tt.want)
			}
		})
	}
}
