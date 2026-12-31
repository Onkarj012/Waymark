package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strings"
	"time"
)

type joinResponse struct {
	AccessToken string `json:"access_token"`
	ExpiresIn   int    `json:"expires_in"`
	Scope       string `json:"scope"`
	DeviceLabel string `json:"device_label"`
	Error       string `json:"error"`
}

var inviteSecretPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)

func cmdJoin(args []string) error {
	fs := flag.NewFlagSet("join", flag.ContinueOnError)
	force := fs.Bool("force", false, "replace access to another instance without asking")
	if err := parse(fs, args); err != nil {
		return err
	}
	if fs.NArg() != 1 {
		return errors.New("give the whole invite link, in quotes: waymark join '<link>'")
	}
	server, secret, err := parseInviteLink(fs.Arg(0))
	if err != nil {
		return err
	}
	return joinWithInvite(server, secret, *force)
}

// parseInviteLink splits an invite link into the control origin and the secret.
// Its errors never repeat the link.
func parseInviteLink(link string) (string, string, error) {
	u, err := url.Parse(strings.TrimSpace(link))
	if err != nil || u.User != nil || u.Path != "/join" || u.RawQuery != "" || !inviteSecretPattern.MatchString(u.Fragment) {
		return "", "", errors.New("that is not a whole invite link; copy all of it, and put it in quotes")
	}
	server, err := normalizeServerURL(u.Scheme + "://" + u.Host)
	return server, u.Fragment, err
}

func joinWithInvite(server, secret string, force bool) error {
	if err := refuseEnvironmentToken(); err != nil {
		return err
	}
	// Every other command would use this address and refuse the new access.
	if address := os.Getenv("WAYMARK_URL"); address != "" && !sameOrigin(address, server) {
		return errors.New("WAYMARK_URL is set to another address, so other commands would not use this access; run `unset WAYMARK_URL`, then try again; the invite still works")
	}
	existing, err := loadConfig()
	if err != nil {
		return err
	}
	controlURL, err := discoverControl(server)
	if err != nil {
		return err
	}
	if controlURL != server {
		return errors.New("this link is not on the instance's control address; ask the owner for a new one")
	}

	// The invite works once, so settle everything that could stop us before using it.
	if existing.Token != "" && !sameOrigin(existing.URL, server) && !force {
		answer, err := readLine(fmt.Sprintf("This computer is connected to %s. Connect it to %s instead? [y/N] ", printable(existing.URL), server))
		if err != nil {
			return err
		}
		if answer = strings.ToLower(strings.TrimSpace(answer)); answer != "y" && answer != "yes" {
			return errors.New("nothing changed, and the invite still works; to replace the other access without being asked, use --force")
		}
	}
	if err := checkConfigWritable(); err != nil {
		return err
	}
	replaced, old, works := accessToReplace(existing, server)

	access, err := useInvite(server, secret)
	if err != nil {
		return err
	}
	if err := saveConfig(config{URL: server, Token: access.AccessToken}); err != nil {
		unused := &client{base: server, token: access.AccessToken}
		_ = unused.do(http.MethodPost, "/api/auth/revoke", map[string]any{}, nil)
		return fmt.Errorf("the invite was used, but its access could not be saved: %w; ask the owner for a new one", err)
	}
	fmt.Printf("✓ Connected to %s as %q\n", server, printable(access.DeviceLabel))
	fmt.Printf("  saved to %s\n", configPath())
	if slices.Contains(strings.Fields(access.Scope), "pages:write") {
		fmt.Println("  It can publish, change and delete every page.")
	} else {
		fmt.Println("  It can list and open every page, but not change them.")
	}
	if days := access.ExpiresIn / 86400; days > 0 {
		fmt.Printf("  It %s.\n", renewalText(days))
	}
	if works {
		fmt.Printf("  This replaced its earlier access as %q.\n", printable(old.Label))
	}
	removeReplaced(replaced)
	return nil
}

// useInvite exchanges the secret for a device token. The secret goes only into
// the request body, and safeHTTPClient never follows a redirect with it.
func useInvite(server, secret string) (joinResponse, error) {
	payload, err := json.Marshal(map[string]string{"secret": secret})
	if err != nil {
		return joinResponse{}, err
	}
	resp, err := safeHTTPClient(30*time.Second).Post(server+"/api/auth/join", "application/json", bytes.NewReader(payload))
	if err != nil {
		return joinResponse{}, fmt.Errorf("%w; try again, and if the invite was already used, ask the owner for a new one", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return joinResponse{}, errors.New("this instance has no invites yet; ask the owner to upgrade it")
	}
	var access joinResponse
	decodeErr := json.NewDecoder(resp.Body).Decode(&access)
	switch {
	case access.Error == "invalid_invite":
		return access, errors.New("this invite was already used, was cancelled, or has expired; ask the owner for a new one")
	case access.Error == "rate_limited":
		return access, errors.New("too many attempts; wait 15 minutes, then try again")
	case resp.StatusCode != http.StatusOK:
		return access, fmt.Errorf("server %d: %s", resp.StatusCode, printable(access.Error))
	case decodeErr != nil || access.AccessToken == "":
		return access, errors.New("the server sent an incomplete answer; ask the owner for a new invite")
	}
	return access, nil
}

// checkConfigWritable reports whether saveConfig could work, without changing
// the saved login.
func checkConfigWritable() error {
	dir := configDir()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("create %s: %w", dir, err)
	}
	file, err := os.OpenFile(configPath(), os.O_WRONLY, 0)
	if errors.Is(err, os.ErrNotExist) {
		if file, err = os.CreateTemp(dir, ".waymark-*"); err == nil {
			defer os.Remove(file.Name())
		}
	}
	if err != nil {
		return fmt.Errorf("this computer could not save its access: %w", err)
	}
	return file.Close()
}
