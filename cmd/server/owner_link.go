package main

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"runtime"
	"time"

	"github.com/Onkarj012/Waymark/internal/store"
	"github.com/Onkarj012/Waymark/internal/web"
)

// ownerLink makes a one-time link that signs a browser in as the owner. It
// writes to the running server's database, so it needs the same settings.
func ownerLink(args []string, out io.Writer, open func(string) error) error {
	flags := flag.NewFlagSet("owner-link", flag.ContinueOnError)
	flags.SetOutput(out)
	print := flags.Bool("print", false, "print the link instead of opening a browser")
	if err := flags.Parse(args); errors.Is(err, flag.ErrHelp) {
		return nil
	} else if err != nil {
		return err
	}
	if flags.NArg() > 0 {
		return fmt.Errorf("unexpected argument %q", flags.Arg(0))
	}

	dbPath := getenv("DB_PATH", "./waymark.db")
	// Opening a missing file would create an empty database nobody serves.
	if _, err := os.Stat(dbPath); err != nil {
		return fmt.Errorf("no Waymark database at %s: start the server first, and use its DB_PATH", dbPath)
	}
	st, err := store.Open(dbPath)
	if err != nil {
		return err
	}
	defer st.Close()
	link, err := web.CreateOwnerLink(st, os.Getenv("CONTROL_BASE_URL"))
	if err != nil {
		return err
	}

	if !*print && open(link) == nil {
		fmt.Fprintln(out, "Opened an owner link in your browser. Press the button there within 10 minutes.")
		fmt.Fprintln(out, "If no page appeared, run this again with --print.")
		return nil
	}
	fmt.Fprintln(out, "Open this link within 10 minutes. It works once.")
	fmt.Fprintln(out, "Don't share it: whoever uses it becomes the owner.")
	fmt.Fprintln(out)
	fmt.Fprintln(out, link)
	return nil
}

// openBrowser fails when there is no local screen to open the link on.
func openBrowser(link string) error {
	if os.Getenv("SSH_CONNECTION") != "" {
		return errors.New("remote session")
	}
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		cmd = exec.Command("open", link)
	case "windows":
		cmd = exec.Command("rundll32", "url.dll,FileProtocolHandler", link)
	default:
		if os.Getenv("DISPLAY") == "" && os.Getenv("WAYLAND_DISPLAY") == "" {
			return errors.New("no display")
		}
		cmd = exec.Command("xdg-open", link)
	}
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
