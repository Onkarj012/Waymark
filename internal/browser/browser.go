// Package browser opens links in the user's web browser.
package browser

import (
	"errors"
	"os"
	"os/exec"
	"runtime"
	"time"
)

// Open opens link, which must be a trusted http or https URL. It fails when
// there is no local screen to open it on.
func Open(link string) error {
	if err := available(runtime.GOOS, os.Getenv); err != nil {
		return err
	}
	name, args := command(runtime.GOOS, link)
	cmd := exec.Command(name, args...)
	if err := cmd.Start(); err != nil {
		return err
	}
	// Some openers stay running as long as the browser does.
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	select {
	case err := <-done:
		return err
	case <-time.After(3 * time.Second):
		return nil
	}
}

func available(goos string, getenv func(string) string) error {
	if getenv("SSH_CONNECTION") != "" || getenv("SSH_TTY") != "" {
		return errors.New("remote session")
	}
	if ci := getenv("CI"); ci != "" && ci != "false" && ci != "0" {
		return errors.New("running in CI")
	}
	if goos != "darwin" && goos != "windows" && getenv("DISPLAY") == "" && getenv("WAYLAND_DISPLAY") == "" {
		return errors.New("no display")
	}
	return nil
}

// command never goes through a shell. On Windows, cmd's "start" would treat an
// & in the link as the start of another command. rundll32 takes the link as is.
func command(goos, link string) (string, []string) {
	switch goos {
	case "darwin":
		return "open", []string{link}
	case "windows":
		return "rundll32", []string{"url.dll,FileProtocolHandler", link}
	default:
		return "xdg-open", []string{link}
	}
}
