package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"text/tabwriter"
	"time"

	"github.com/Onkarj012/Waymark/internal/asset"
)

type assetResp struct {
	ID          string     `json:"id"`
	Name        string     `json:"name"`
	URL         string     `json:"url"`
	ContentType string     `json:"content_type"`
	Size        int        `json:"size"`
	SHA256      string     `json:"sha256"`
	CreatedAt   time.Time  `json:"created_at"`
	ExpiresAt   *time.Time `json:"expires_at"`
}

func cmdAsset(args []string) error {
	if len(args) == 0 {
		return errors.New("usage: waymark asset upload|list|get|delete ...")
	}
	switch args[0] {
	case "upload", "put":
		return cmdAssetUpload(args[1:])
	case "list", "ls":
		return cmdAssetList(args[1:])
	case "get":
		return cmdAssetGet(args[1:])
	case "delete", "rm":
		return cmdAssetDelete(args[1:])
	default:
		return fmt.Errorf("unknown asset command %q (want upload, list, get, or delete)", args[0])
	}
}

type pendingAsset struct {
	path string
	name string
	data []byte
}

func cmdAssetUpload(args []string) error {
	fs := flag.NewFlagSet("asset upload", flag.ContinueOnError)
	ttl := fs.Int("ttl", 0, "auto-delete after N days (0 = never)")
	name := fs.String("name", "", "public file name (default: the file's base name; single file only)")
	jsonOut := fs.Bool("json", false, "print the raw JSON response")
	server := commonFlags(fs)
	if err := parse(fs, args); err != nil {
		return err
	}
	if fs.NArg() == 0 {
		return errors.New("missing <file> argument")
	}
	if *name != "" && fs.NArg() != 1 {
		return errors.New("--name works with exactly one <file>")
	}
	if *ttl < 0 {
		return errors.New("--ttl must be 0 or more")
	}

	// Validate every file before uploading any, so a bad file in a batch does
	// not leave a partial upload behind.
	pending := make([]pendingAsset, 0, fs.NArg())
	for _, path := range fs.Args() {
		assetName := filepath.Base(path)
		if *name != "" {
			assetName = *name
		}
		if _, err := asset.ContentType(assetName); err != nil {
			return fmt.Errorf("%s: %w (use --name to choose a valid file name)", path, err)
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		if len(data) == 0 {
			return fmt.Errorf("%s: asset is empty", path)
		}
		if len(data) > asset.MaxBytes {
			return fmt.Errorf("%s: %s bytes exceeds the %s-byte limit; compress or resize it", path, commaSeparated(len(data)), commaSeparated(asset.MaxBytes))
		}
		pending = append(pending, pendingAsset{path: path, name: assetName, data: data})
	}

	c, err := newClient(server)
	if err != nil {
		return err
	}
	uploaded := make([]assetResp, 0, len(pending))
	for _, p := range pending {
		query := url.Values{"name": {p.name}}
		if *ttl > 0 {
			query.Set("ttl_days", strconv.Itoa(*ttl))
		}
		var resp assetResp
		if err := c.doBytes(http.MethodPost, "/api/assets?"+query.Encode(), p.data, &resp); err != nil {
			if len(uploaded) > 0 && !*jsonOut {
				printAssets(uploaded)
			}
			return fmt.Errorf("%s: %w", p.path, err)
		}
		uploaded = append(uploaded, resp)
	}
	if *jsonOut {
		return printJSON(uploaded)
	}
	printAssets(uploaded)
	return nil
}

func commaSeparated(value int) string {
	text := strconv.Itoa(value)
	for i := len(text) - 3; i > 0; i -= 3 {
		text = text[:i] + "," + text[i:]
	}
	return text
}

func printAssets(assets []assetResp) {
	for _, a := range assets {
		meta := "  id " + a.ID + " · " + humanSize(a.Size)
		if a.ExpiresAt != nil {
			meta += " · expires " + a.ExpiresAt.Local().Format("2006-01-02 15:04")
		}
		fmt.Printf("✓ %s\n%s\n%s\n", a.Name, a.URL, meta)
	}
}

func cmdAssetList(args []string) error {
	fs := flag.NewFlagSet("asset list", flag.ContinueOnError)
	limit := fs.Int("limit", 50, "max assets to show (0 = all)")
	jsonOut := fs.Bool("json", false, "print the raw JSON response")
	server := commonFlags(fs)
	if err := parse(fs, args); err != nil {
		return err
	}
	if fs.NArg() != 0 {
		return errors.New("asset list does not accept positional arguments")
	}
	c, err := newClient(server)
	if err != nil {
		return err
	}
	var out struct {
		Assets []assetResp `json:"assets"`
	}
	if err := c.do(http.MethodGet, fmt.Sprintf("/api/assets?limit=%d", *limit), nil, &out); err != nil {
		return err
	}
	if *jsonOut {
		return printJSON(out.Assets)
	}
	if len(out.Assets) == 0 {
		fmt.Println("No assets yet.")
		return nil
	}
	tw := tabwriter.NewWriter(os.Stdout, 0, 2, 2, ' ', 0)
	fmt.Fprintln(tw, "ID\tNAME\tSIZE\tEXPIRES\tURL")
	for _, a := range out.Assets {
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\n", a.ID, truncate(a.Name, 32), humanSize(a.Size), expiryStr(a.ExpiresAt), a.URL)
	}
	return tw.Flush()
}

func cmdAssetGet(args []string) error {
	fs := flag.NewFlagSet("asset get", flag.ContinueOnError)
	jsonOut := fs.Bool("json", false, "print the raw JSON response")
	server := commonFlags(fs)
	if err := parse(fs, args); err != nil {
		return err
	}
	if fs.NArg() != 1 {
		return errors.New("asset get accepts exactly one <id> argument")
	}
	c, err := newClient(server)
	if err != nil {
		return err
	}
	var resp assetResp
	if err := c.do(http.MethodGet, "/api/assets/"+url.PathEscape(fs.Arg(0)), nil, &resp); err != nil {
		return err
	}
	if *jsonOut {
		return printJSON(resp)
	}
	printAssets([]assetResp{resp})
	return nil
}

func cmdAssetDelete(args []string) error {
	fs := flag.NewFlagSet("asset delete", flag.ContinueOnError)
	server := commonFlags(fs)
	if err := parse(fs, args); err != nil {
		return err
	}
	if fs.NArg() != 1 {
		return errors.New("asset delete accepts exactly one <id> argument")
	}
	c, err := newClient(server)
	if err != nil {
		return err
	}
	if err := c.do(http.MethodDelete, "/api/assets/"+url.PathEscape(fs.Arg(0)), nil, nil); err != nil {
		return err
	}
	fmt.Printf("✓ Deleted asset %s\n", fs.Arg(0))
	return nil
}

// doBytes sends a raw byte body and decodes a JSON response.
func (c *client) doBytes(method, path string, body []byte, out any) error {
	req, err := http.NewRequest(method, c.base+path, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/octet-stream")
	req.Header.Set("Authorization", "Bearer "+c.token)
	resp, err := safeHTTPClient(60 * time.Second).Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	if err != nil {
		return err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return apiError(resp.StatusCode, data)
	}
	if out != nil {
		if err := json.Unmarshal(data, out); err != nil {
			return fmt.Errorf("decode response: %w", err)
		}
	}
	return nil
}
