package browser

import (
	"slices"
	"testing"
)

func TestAvailableNeedsALocalScreen(t *testing.T) {
	for _, tt := range []struct {
		name, goos string
		env        map[string]string
		want       bool
	}{
		{"mac", "darwin", nil, true},
		{"windows", "windows", nil, true},
		{"linux desktop", "linux", map[string]string{"DISPLAY": ":0"}, true},
		{"wayland desktop", "linux", map[string]string{"WAYLAND_DISPLAY": "wayland-0"}, true},
		{"linux without a display", "linux", nil, false},
		{"SSH to a mac", "darwin", map[string]string{"SSH_CONNECTION": "1"}, false},
		{"SSH with a forwarded display", "linux", map[string]string{"SSH_TTY": "/dev/pts/0", "DISPLAY": ":10"}, false},
		{"CI", "darwin", map[string]string{"CI": "true"}, false},
		{"CI turned off", "darwin", map[string]string{"CI": "false"}, true},
	} {
		if err := available(tt.goos, func(key string) string { return tt.env[key] }); (err == nil) != tt.want {
			t.Errorf("%s: %v, want available %t", tt.name, err, tt.want)
		}
	}
}

func TestCommandKeepsTheLinkWholeAndAvoidsShells(t *testing.T) {
	const link = "https://control.example.com/activate?code=ABCD-EFGH&next=%2Fx"
	for _, goos := range []string{"darwin", "linux", "windows"} {
		name, args := command(goos, link)
		if slices.Contains([]string{"cmd", "cmd.exe", "powershell", "sh", "bash"}, name) || args[len(args)-1] != link {
			t.Errorf("%s: %s %q", goos, name, args)
		}
	}
}
