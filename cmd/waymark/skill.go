package main

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"

	waymarkskill "github.com/Onkarj012/Waymark"
)

const skillInstallHelp = `Usage: waymark skill install [--source DIR] [--client agents|codex|claude]

By default, installs the skill embedded in this CLI as a managed copy. Managed
copies refresh when the CLI version changes. Use --source DIR to install a
symlink to a local skill directory instead.

DIR must contain a regular, non-symlink SKILL.md, normally the repository's
.skills/waymark directory, not the repository root or the SKILL.md file itself.
Directory symlinks are resolved to a canonical path.
The default client is agents (~/.agents/skills/waymark). Other clients use
$CODEX_HOME/skills/waymark (or ~/.codex/skills/waymark) and ~/.claude/skills/waymark.
Existing unmanaged files, directories, and different symlinks are never replaced.
A managed copy that you edited or added files to is not refreshed.
`

const managedSkillMarker = ".waymark-managed.json"

type managedSkill struct {
	Format     string            `json:"format"`
	CLIVersion string            `json:"cli_version"`
	Files      map[string]string `json:"files"` // relative path to SHA-256, to detect user changes
}

const managedSkillFormat = "waymark-managed-skill-v1"

func cmdSkill(args []string) error {
	if len(args) == 1 && (args[0] == "--help" || args[0] == "-h") {
		fmt.Fprint(os.Stderr, skillInstallHelp)
		return flag.ErrHelp
	}
	if len(args) == 0 || args[0] != "install" {
		return errors.New("skill requires the install subcommand; use 'waymark skill install --help'")
	}
	return cmdSkillInstall(args[1:])
}

func cmdSkillInstall(args []string) error {
	fs := flag.NewFlagSet("skill install", flag.ContinueOnError)
	source := fs.String("source", "", "local directory containing SKILL.md (optional; installs an embedded managed copy when omitted)")
	client := fs.String("client", "agents", "agents, codex, or claude")
	fs.Usage = func() { fmt.Fprint(fs.Output(), skillInstallHelp) }
	if err := parse(fs, args); err != nil {
		return err
	}
	sourceProvided := false
	fs.Visit(func(f *flag.Flag) {
		if f.Name == "source" {
			sourceProvided = true
		}
	})
	if fs.NArg() != 0 {
		return errors.New("skill install accepts flags only; pass the skill directory with --source")
	}
	if sourceProvided && *source == "" {
		return errors.New("--source must not be empty; specify the directory containing SKILL.md, normally .skills/waymark")
	}
	destination, err := skillDestination(*client)
	if err != nil {
		return err
	}
	if *source == "" {
		return installEmbeddedSkill(destination)
	}
	return installSourceSkill(*source, destination)
}

func installSourceSkill(source, destination string) error {
	canonical, err := filepath.Abs(source)
	if err != nil {
		return fmt.Errorf("resolve skill source: %w", err)
	}
	canonical, err = filepath.EvalSymlinks(canonical)
	if err != nil {
		return fmt.Errorf("resolve skill source: %w", err)
	}
	info, err := os.Stat(canonical)
	if err != nil {
		return fmt.Errorf("inspect skill source: %w", err)
	}
	if !info.IsDir() {
		return errors.New("--source must be a directory containing SKILL.md, not a file")
	}
	info, err = os.Lstat(filepath.Join(canonical, "SKILL.md"))
	if err != nil {
		return fmt.Errorf("inspect source SKILL.md: %w", err)
	}
	if !info.Mode().IsRegular() {
		return errors.New("source SKILL.md must be a regular file, not a symlink or directory")
	}
	if err := os.MkdirAll(filepath.Dir(destination), 0o755); err != nil {
		return fmt.Errorf("create skill installation directory: %w", err)
	}
	if err := os.Symlink(canonical, destination); err != nil {
		if !errors.Is(err, os.ErrExist) {
			return fmt.Errorf("link skill: %w", err)
		}
		info, err := os.Lstat(destination)
		if err != nil {
			return fmt.Errorf("inspect existing skill installation: %w", err)
		}
		if info.Mode()&os.ModeSymlink == 0 {
			return fmt.Errorf("refusing to overwrite existing file or directory at %s", destination)
		}
		existing, err := filepath.EvalSymlinks(destination)
		if err != nil || existing != canonical {
			return fmt.Errorf("refusing to replace different symlink at %s; inspect and remove it manually only if you intend to replace it", destination)
		}
		fmt.Printf("Skill already installed at %s -> %s\n", destination, canonical)
		return nil
	}
	fmt.Printf("Installed skill at %s -> %s\n", destination, canonical)
	return nil
}

func installEmbeddedSkill(destination string) error {
	if err := os.MkdirAll(filepath.Dir(destination), 0o755); err != nil {
		return fmt.Errorf("create skill installation directory: %w", err)
	}
	info, err := os.Lstat(destination)
	if err == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return fmt.Errorf("refusing to overwrite existing file or symlink at %s", destination)
		}
		markerPath := filepath.Join(destination, managedSkillMarker)
		markerInfo, markerErr := os.Lstat(markerPath)
		if markerErr != nil || !markerInfo.Mode().IsRegular() {
			return fmt.Errorf("refusing to overwrite unmanaged directory at %s", destination)
		}
		markerData, readErr := os.ReadFile(markerPath)
		var marker managedSkill
		if readErr != nil || json.Unmarshal(markerData, &marker) != nil || marker.Format != managedSkillFormat || marker.CLIVersion == "" {
			return fmt.Errorf("refusing to overwrite directory with an invalid Waymark managed marker at %s", destination)
		}
		if marker.CLIVersion == version {
			fmt.Printf("Skill already installed at %s (CLI %s)\n", destination, version)
			return nil
		}
		if err := checkManagedSkillUnchanged(destination, marker); err != nil {
			return err
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("inspect existing skill installation: %w", err)
	}

	temp, err := os.MkdirTemp(filepath.Dir(destination), ".waymark-skill-install-")
	if err != nil {
		return fmt.Errorf("create temporary skill installation: %w", err)
	}
	defer os.RemoveAll(temp)
	if err := writeEmbeddedSkill(temp); err != nil {
		return err
	}
	if info == nil {
		if err := os.Rename(temp, destination); err != nil {
			return fmt.Errorf("install embedded skill: %w", err)
		}
		fmt.Printf("Installed embedded skill at %s (CLI %s)\n", destination, version)
		return nil
	}
	backup := destination + ".waymark-backup"
	if _, err := os.Lstat(backup); err == nil {
		return fmt.Errorf("refusing to refresh managed skill while backup path exists: %s", backup)
	} else if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("inspect managed skill backup path: %w", err)
	}
	if err := os.Rename(destination, backup); err != nil {
		return fmt.Errorf("prepare managed skill refresh: %w", err)
	}
	if err := os.Rename(temp, destination); err != nil {
		if rollbackErr := os.Rename(backup, destination); rollbackErr != nil {
			return fmt.Errorf("install refreshed skill: %v (restore previous skill: %w)", err, rollbackErr)
		}
		return fmt.Errorf("install refreshed skill: %w", err)
	}
	if err := os.RemoveAll(backup); err != nil {
		return fmt.Errorf("remove previous managed skill after refresh: %w", err)
	}
	fmt.Printf("Refreshed embedded skill at %s (CLI %s)\n", destination, version)
	return nil
}

func checkManagedSkillUnchanged(destination string, marker managedSkill) error {
	return filepath.WalkDir(destination, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return fmt.Errorf("inspect managed skill: %w", walkErr)
		}
		relative, err := filepath.Rel(destination, path)
		if err != nil {
			return err
		}
		if entry.IsDir() || relative == managedSkillMarker {
			return nil
		}
		if entry.Type().IsRegular() {
			data, err := os.ReadFile(path)
			if err != nil {
				return fmt.Errorf("inspect managed skill: %w", err)
			}
			if marker.Files[filepath.ToSlash(relative)] == fmt.Sprintf("%x", sha256.Sum256(data)) {
				return nil
			}
		}
		return fmt.Errorf("refusing to refresh the skill at %s because %s was added or changed; move that directory elsewhere, then run this command again", destination, relative)
	})
}

func writeEmbeddedSkill(destination string) error {
	root := ".skills/waymark"
	files := map[string]string{}
	err := fs.WalkDir(waymarkskill.Files, root, func(name string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		relative, err := filepath.Rel(root, filepath.FromSlash(name))
		if err != nil {
			return err
		}
		if entry.IsDir() {
			if relative == "." {
				return nil
			}
			return os.MkdirAll(filepath.Join(destination, relative), 0o755)
		}
		data, err := waymarkskill.Files.ReadFile(name)
		if err != nil {
			return err
		}
		files[filepath.ToSlash(relative)] = fmt.Sprintf("%x", sha256.Sum256(data))
		path := filepath.Join(destination, relative)
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			return err
		}
		return os.WriteFile(path, data, 0o644)
	})
	if err != nil {
		return fmt.Errorf("write embedded skill: %w", err)
	}
	marker, err := json.Marshal(managedSkill{Format: managedSkillFormat, CLIVersion: version, Files: files})
	if err != nil {
		return fmt.Errorf("encode managed skill marker: %w", err)
	}
	marker = append(marker, '\n')
	if err := os.WriteFile(filepath.Join(destination, managedSkillMarker), marker, 0o644); err != nil {
		return fmt.Errorf("write managed skill marker: %w", err)
	}
	return nil
}

func skillDestination(client string) (string, error) {
	switch client {
	case "agents", "codex", "claude":
	default:
		return "", fmt.Errorf("unsupported skill client %q; choose agents, codex, or claude", client)
	}
	if client == "codex" && os.Getenv("CODEX_HOME") != "" {
		return filepath.Abs(filepath.Join(os.Getenv("CODEX_HOME"), "skills", "waymark"))
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("find home directory for skill installation: %w", err)
	}
	return filepath.Abs(filepath.Join(home, "."+client, "skills", "waymark"))
}
