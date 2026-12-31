package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"runtime"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/Onkarj012/Waymark/internal/browser"
)

type discoveryResponse struct {
	ControlURL          string `json:"control_url"`
	ContentURL          string `json:"content_url"`
	DeviceAuthorization bool   `json:"device_authorization"`
	Assets              bool   `json:"assets"`
	MaxDocumentBytes    int    `json:"max_document_bytes"`
	MaxAssetBytes       int    `json:"max_asset_bytes"`
}

type deviceCodeResponse struct {
	DeviceCode              string `json:"device_code"`
	UserCode                string `json:"user_code"`
	VerificationURI         string `json:"verification_uri"`
	VerificationURIComplete string `json:"verification_uri_complete"`
	ExpiresIn               int    `json:"expires_in"`
	Interval                int    `json:"interval"`
}

// openBrowser is a variable so tests never open a real one.
var openBrowser = browser.Open

const maxDeviceLabelBytes = 120

type loginOptions struct {
	address    string
	deviceName string
	readOnly   bool
	noBrowser  bool
	force      bool
}

func cmdLogin(args []string) error {
	fs := flag.NewFlagSet("login", flag.ContinueOnError)
	var options loginOptions
	fs.StringVar(&options.address, "server", "", "instance address; the same as giving it as an argument")
	fs.StringVar(&options.deviceName, "device-name", "", "name shown to the owner; default: this computer's name")
	fs.BoolVar(&options.readOnly, "read-only", false, "request only pages:read")
	fs.BoolVar(&options.noBrowser, "no-browser", false, "print the approval link without opening it")
	fs.BoolVar(&options.force, "force", false, "connect again even if this computer already has access")
	if err := parse(fs, args); err != nil {
		return err
	}
	if fs.NArg() > 1 {
		return errors.New("login accepts one address")
	}
	if fs.NArg() == 1 {
		if options.address != "" {
			return errors.New("give the address once, as an argument or with --server")
		}
		options.address = fs.Arg(0)
	}
	return loginWithDevice(options)
}

// loginAddress turns what someone typed into a server URL. A bare host means
// https, or http for this computer's own loopback names.
func loginAddress(value string) (string, error) {
	value = strings.TrimSpace(value)
	if value != "" && !strings.Contains(value, "://") {
		scheme := "https://"
		if u, err := url.Parse(scheme + value); err == nil && isLoopbackHost(u.Hostname()) {
			scheme = "http://"
		}
		value = scheme + value
	}
	return normalizeServerURL(value)
}

// refuseEnvironmentToken stops a login that would change nothing, because every
// other command uses WAYMARK_TOKEN over the saved token.
func refuseEnvironmentToken() error {
	if os.Getenv("WAYMARK_TOKEN") != "" {
		return errors.New("WAYMARK_TOKEN is set, so other commands would ignore this login; run `unset WAYMARK_TOKEN`, then try again")
	}
	return nil
}

// discoverControl returns the control origin of the instance at server.
func discoverControl(server string) (string, error) {
	discovery, err := discover(server)
	if err != nil {
		message := fmt.Sprintf("device discovery failed: %v", err)
		var statusErr discoveryStatusError
		if errors.As(err, &statusErr) && statusErr.status == http.StatusNotFound {
			message += "; upgrade the Waymark deployment, then retry"
		}
		return "", errors.New(message)
	}
	if !discovery.DeviceAuthorization || discovery.ControlURL == "" {
		return "", errors.New("this instance does not support device login")
	}
	controlURL, err := normalizeServerURL(discovery.ControlURL)
	if err != nil {
		return "", fmt.Errorf("server returned an unsafe control URL: %w", err)
	}
	return controlURL, nil
}

func sameOrigin(saved, controlURL string) bool {
	origin, err := normalizeServerURL(saved)
	return err == nil && origin == controlURL
}

// accessToReplace returns a client for the saved token if it belongs to
// controlURL and may still work, and what the server said about it. The saved
// token goes only to the origin it was made for.
func accessToReplace(existing config, controlURL string) (*client, authInfoResponse, bool) {
	if existing.Token == "" || !sameOrigin(existing.URL, controlURL) {
		return nil, authInfoResponse{}, false
	}
	old := &client{base: controlURL, token: existing.Token}
	info, status, err := old.authInfo()
	if err == nil && status == http.StatusUnauthorized {
		return nil, info, false
	}
	return old, info, err == nil && status == http.StatusOK
}

// removeReplaced ends the access that a new token replaced. Call it only after
// the new token is saved.
func removeReplaced(old *client) {
	if old == nil {
		return
	}
	if err := old.do(http.MethodPost, "/api/auth/revoke", map[string]any{}, nil); err != nil {
		fmt.Fprintf(os.Stderr, "warning: this computer's old access could not be removed: %v\n  The owner can remove it at %s/admin/tokens\n", err, old.base)
	}
}

func loginWithDevice(options loginOptions) error {
	if err := refuseEnvironmentToken(); err != nil {
		return err
	}
	existing, err := loadConfig()
	if err != nil {
		return err
	}
	address := firstNonEmpty(options.address, os.Getenv("WAYMARK_URL"))
	if address == "" {
		hint := ""
		if existing.URL != "" {
			hint = " [" + existing.URL + "]"
		}
		value, err := readLine("Server URL" + hint + ": ")
		if err != nil {
			return err
		}
		address = firstNonEmpty(value, existing.URL)
	}
	server, err := loginAddress(address)
	if err != nil {
		return err
	}
	controlURL, err := discoverControl(server)
	if err != nil {
		return err
	}
	scopes := []string{"pages:read", "pages:write"}
	if options.readOnly {
		scopes = []string{"pages:read"}
	}

	replaced, info, works := accessToReplace(existing, controlURL)
	if works && !options.force && slices.Equal(info.Scopes, scopes) {
		fmt.Printf("✓ This computer is already connected to %s as %q.\n", controlURL, info.Label)
		fmt.Println("  To connect it again, use --force.")
		return nil
	}

	if options.deviceName == "" {
		host, _ := os.Hostname()
		options.deviceName = deviceLabel(computerName(), host)
	}
	if len(options.deviceName) > maxDeviceLabelBytes {
		return errors.New("--device-name must be 120 characters or fewer")
	}
	secret, err := randomDeviceSecret()
	if err != nil {
		return err
	}
	code, err := requestDeviceCode(controlURL, secret, options.deviceName, scopes)
	if err != nil {
		return err
	}
	link, trusted := approvalLink(controlURL, code)
	// Print before opening: the owner may approve on a phone, and an agent
	// running this in the background needs the link at once.
	fmt.Printf("The owner opens this link to approve this computer, on any device:\n%s\n\nCode: %s\nName: %s\n\nWaiting for approval...\n",
		link, printable(code.UserCode), options.deviceName)
	if trusted && !options.noBrowser {
		_ = openBrowser(link) // the printed link is enough
	}
	token, err := pollDeviceToken(controlURL, code, secret)
	if err != nil {
		return err
	}
	if err := saveConfig(config{URL: controlURL, Token: token}); err != nil {
		return err
	}
	fmt.Printf("✓ Logged in to %s\n", controlURL)
	fmt.Printf("  saved to %s\n", configPath())
	removeReplaced(replaced)
	return nil
}

// approvalLink returns the server's approval link if it is on the control
// origin, rebuilt so that it holds only URL-encoded text. Otherwise it returns
// the plain approval page and false, and the link must not be opened.
func approvalLink(controlURL string, code deviceCodeResponse) (string, bool) {
	u, err := url.Parse(code.VerificationURIComplete)
	if err == nil && u.User == nil {
		if origin, err := normalizeServerURL(u.Scheme + "://" + u.Host); err == nil && origin == controlURL {
			return origin + (&url.URL{Path: u.Path, RawQuery: u.Query().Encode()}).String(), true
		}
	}
	return controlURL + "/activate?code=" + url.QueryEscape(code.UserCode), false
}

// computerName returns the name the owner gave this computer, such as "Asha's
// laptop", or nothing where the system has none.
func computerName() string {
	var command []string
	switch runtime.GOOS {
	case "darwin":
		command = []string{"scutil", "--get", "ComputerName"}
	case "linux":
		command = []string{"hostnamectl", "--pretty"}
	default:
		return ""
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	output, err := exec.CommandContext(ctx, command[0], command[1:]...).Output()
	if err != nil {
		return ""
	}
	return string(output)
}

// deviceLabel picks the name the owner sees, within the server's length limit.
func deviceLabel(name, hostname string) string {
	label := firstNonEmpty(printable(name), strings.TrimSuffix(printable(hostname), ".local"), "this computer")
	for len(label) > maxDeviceLabelBytes {
		_, size := utf8.DecodeLastRuneInString(label)
		label = label[:len(label)-size]
	}
	return label
}

// printable drops control characters, which could rewrite the terminal.
func printable(value string) string {
	return strings.TrimSpace(strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return -1
		}
		return r
	}, value))
}

type discoveryStatusError struct{ status int }

func (e discoveryStatusError) Error() string { return fmt.Sprintf("server returned HTTP %d", e.status) }

func discover(server string) (discoveryResponse, error) {
	resp, err := safeHTTPClient(15 * time.Second).Get(server + "/.well-known/waymark")
	if err != nil {
		return discoveryResponse{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return discoveryResponse{}, discoveryStatusError{status: resp.StatusCode}
	}
	var discovery discoveryResponse
	if err := json.NewDecoder(resp.Body).Decode(&discovery); err != nil {
		return discovery, err
	}
	return discovery, nil
}

func requestDeviceCode(controlURL, secret, label string, scopes []string) (deviceCodeResponse, error) {
	payload, err := json.Marshal(map[string]any{"device_secret": secret, "device_label": label, "scopes": scopes})
	if err != nil {
		return deviceCodeResponse{}, err
	}
	resp, err := safeHTTPClient(15*time.Second).Post(controlURL+"/api/auth/device/code", "application/json", bytes.NewReader(payload))
	if err != nil {
		return deviceCodeResponse{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		return deviceCodeResponse{}, responseError(resp)
	}
	var code deviceCodeResponse
	if err := json.NewDecoder(resp.Body).Decode(&code); err != nil {
		return code, err
	}
	if code.DeviceCode == "" || code.UserCode == "" || code.VerificationURI == "" || code.ExpiresIn <= 0 {
		return code, errors.New("server returned an incomplete device authorization response")
	}
	if code.Interval < 1 {
		code.Interval = 5
	}
	return code, nil
}

func pollDeviceToken(controlURL string, code deviceCodeResponse, secret string) (string, error) {
	deadline := time.Now().Add(time.Duration(code.ExpiresIn) * time.Second)
	interval := time.Duration(code.Interval) * time.Second
	for time.Now().Before(deadline) {
		payload, err := json.Marshal(map[string]string{"device_code": code.DeviceCode, "device_secret": secret})
		if err != nil {
			return "", err
		}
		resp, err := safeHTTPClient(15*time.Second).Post(controlURL+"/api/auth/device/token", "application/json", bytes.NewReader(payload))
		if err != nil {
			return "", err
		}
		var result struct {
			AccessToken string `json:"access_token"`
			Error       string `json:"error"`
		}
		decodeErr := json.NewDecoder(resp.Body).Decode(&result)
		resp.Body.Close()
		if decodeErr != nil {
			return "", decodeErr
		}
		if resp.StatusCode == http.StatusOK && result.AccessToken != "" {
			return result.AccessToken, nil
		}
		switch result.Error {
		case "authorization_pending":
		case "slow_down":
			if retry, err := time.ParseDuration(resp.Header.Get("Retry-After") + "s"); err == nil && retry > interval {
				interval = retry
			} else {
				interval += 5 * time.Second
			}
		case "access_denied":
			return "", errors.New("device authorization was denied")
		case "expired_token":
			return "", errors.New("device authorization expired")
		default:
			return "", fmt.Errorf("device authorization failed: %s", result.Error)
		}
		time.Sleep(interval)
	}
	return "", errors.New("device authorization expired")
}

func randomDeviceSecret() (string, error) {
	value := make([]byte, 32)
	if _, err := rand.Read(value); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(value), nil
}

func responseError(resp *http.Response) error {
	data, _ := io.ReadAll(resp.Body)
	var body struct {
		Error string `json:"error"`
	}
	if json.Unmarshal(data, &body) == nil && body.Error != "" {
		return fmt.Errorf("server %d: %s", resp.StatusCode, body.Error)
	}
	return fmt.Errorf("server %d: %s", resp.StatusCode, strings.TrimSpace(string(data)))
}
