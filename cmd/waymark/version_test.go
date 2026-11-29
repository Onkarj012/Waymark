package main

import (
	"runtime/debug"
	"testing"
)

func TestResolveVersion(t *testing.T) {
	tests := []struct {
		name      string
		stamped   string
		buildInfo *debug.BuildInfo
		want      string
	}{
		{
			name:    "release stamp",
			stamped: "v0.4.0",
			buildInfo: &debug.BuildInfo{
				Main: debug.Module{Version: "v0.3.0"},
			},
			want: "v0.4.0",
		},
		{
			name:    "module version",
			stamped: "dev",
			buildInfo: &debug.BuildInfo{
				Main: debug.Module{Version: "v0.4.0"},
			},
			want: "v0.4.0",
		},
		{
			name:    "development module",
			stamped: "dev",
			buildInfo: &debug.BuildInfo{
				Main: debug.Module{Version: "(devel)"},
			},
			want: "dev",
		},
		{
			name:    "missing build info",
			stamped: "dev",
			want:    "dev",
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if got := resolveVersion(test.stamped, test.buildInfo); got != test.want {
				t.Fatalf("resolveVersion() = %q, want %q", got, test.want)
			}
		})
	}
}
