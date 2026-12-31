import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const temporaryDirectories: string[] = [];

function outputDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "waymark-configure-"));
  temporaryDirectories.push(directory);
  return directory;
}

function configure(directory: string, extra: string[] = [], script = resolve("scripts/configure.mjs")) {
  return spawnSync(process.execPath, [
    script,
    "--subdomain", "example-account",
    "--database-id", "00000000-0000-4000-8000-000000000001",
    "--output-dir", directory,
    ...extra,
  ], { encoding: "utf8" });
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("fork-safe configuration", () => {
  it("rejects unresolved placeholders containing digits before writing either config", () => {
    const fixture = outputDirectory();
    const scripts = join(fixture, "scripts");
    mkdirSync(scripts);
    const script = join(scripts, "configure.mjs");
    writeFileSync(script, readFileSync(resolve("scripts/configure.mjs")));
    for (const role of ["control", "content"]) {
      const name = `wrangler.${role}.example.toml`;
      writeFileSync(join(fixture, name), readFileSync(resolve(name), "utf8") + "\n__D1_UNKNOWN__\n");
    }
    const directory = outputDirectory();
    const result = configure(directory, [], script);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Unresolved placeholder");
    expect(existsSync(join(directory, "wrangler.control.toml"))).toBe(false);
    expect(existsSync(join(directory, "wrangler.content.toml"))).toBe(false);
  });

  it("creates only the expected example-account hosts without placeholders or routes", () => {
    const directory = outputDirectory();
    expect(configure(directory).status).toBe(0);
    const expectedHosts = new Set([
      "https://waymark-control.example-account.workers.dev",
      "https://waymark-content.example-account.workers.dev",
    ]);
    for (const role of ["control", "content"]) {
      const config = readFileSync(join(directory, `wrangler.${role}.toml`), "utf8");
      const hosts = [...config.matchAll(/https:\/\/[^\s"']+/g)].map(([host]) => host);
      expect(new Set(hosts)).toEqual(expectedHosts);
      expect(config).not.toMatch(/__[A-Z][A-Z0-9_]*__|\[\[routes\]\]|custom_domain\s*=|WAYMARK_LEGACY_HOSTS/);
    }
  });

  it.each([
    ["--subdomain", "https://other.workers.dev"],
    ["--subdomain", "../other"],
    ["--database-id", "not-a-uuid"],
  ])("rejects invalid %s input", (flag, value) => {
    expect(configure(outputDirectory(), [flag, value]).status).not.toBe(0);
  });

  it("preserves existing regular configs unless explicitly forced", () => {
    const directory = outputDirectory();
    const control = join(directory, "wrangler.control.toml");
    writeFileSync(control, "owner config");
    expect(configure(directory).status).not.toBe(0);
    expect(readFileSync(control, "utf8")).toBe("owner config");
    expect(configure(directory, ["--force"]).status).toBe(0);
    expect(readFileSync(control, "utf8")).not.toBe("owner config");
  });

  it("refuses symlink targets even with force", () => {
    const directory = outputDirectory();
    const target = join(directory, "preserve.toml");
    writeFileSync(target, "original");
    symlinkSync(target, join(directory, "wrangler.control.toml"));
    expect(configure(directory, ["--force"]).status).not.toBe(0);
    expect(readFileSync(target, "utf8")).toBe("original");
  });
});

const read = (directory: string, role: string) => readFileSync(join(directory, `wrangler.${role}.toml`), "utf8");

function run(directory: string, args: string[]) {
  const result = spawnSync(process.execPath, [
    resolve("scripts/configure.mjs"), "--output-dir", directory, "--json", ...args,
  ], { encoding: "utf8" });
  return { status: result.status, json: JSON.parse(result.stdout) };
}

const ownHosts = ["--pages-host", "pages.example.com", "--control-host", "control.example.com"];

describe("custom domains", () => {
  it("creates a new instance on its own domain", () => {
    const directory = outputDirectory();
    const { status, json } = run(directory, [
      "--subdomain", "example-account", "--database-id", "00000000-0000-4000-8000-000000000001", ...ownHosts,
    ]);
    expect(status).toBe(0);
    expect(json).toMatchObject({ mode: "create", pages_url: "https://pages.example.com", control_url: "https://control.example.com" });
    expect(read(directory, "content")).toContain('[[routes]]\npattern = "pages.example.com"\ncustom_domain = true');
    expect(read(directory, "control")).toContain('[[routes]]\npattern = "control.example.com"\ncustom_domain = true');
  });

  it("moves an existing instance, keeps owner edits, backs up, and redirects the old addresses", () => {
    const directory = outputDirectory();
    configure(directory);
    const path = join(directory, "wrangler.control.toml");
    writeFileSync(path, readFileSync(path, "utf8").replace('TTL_DAYS = "90"', 'TTL_DAYS = "30" # mine'));
    const before = read(directory, "control");

    const { status, json } = run(directory, ownHosts);
    expect(status).toBe(0);
    const control = read(directory, "control");
    expect(control).toContain('TTL_DAYS = "30" # mine');
    expect(control).toContain('WAYMARK_LEGACY_HOSTS = "waymark-control.example-account.workers.dev"');
    expect(control).toContain("workers_dev = true");
    expect(read(directory, "content")).toContain('WAYMARK_LEGACY_HOSTS = "waymark-content.example-account.workers.dev"');
    expect(readFileSync(json.files[0].backup, "utf8")).toBe(before);
    expect(json.redirects).toContainEqual({
      from: "https://waymark-content.example-account.workers.dev", to: "https://pages.example.com",
    });
    expect(json.next.at(-1)).toBe("waymark login --server https://pages.example.com");
  });

  it("warns about passkeys only when the control address changes", () => {
    const directory = outputDirectory();
    configure(directory);
    expect(run(directory, ["--pages-host", "pages.example.com", "--dry-run"]).json.warnings).toEqual([]);
    const { json } = run(directory, ["--control-host", "control.example.com", "--dry-run"]);
    expect(json.warnings).toHaveLength(1);
    expect(json.warnings[0]).toContain("Passkeys stop working");
    expect(json.next).toContain("npm run owner-link");
  });

  it("keeps every earlier address working across a second move and a move back", () => {
    const directory = outputDirectory();
    configure(directory);
    run(directory, ownHosts);
    run(directory, ["--pages-host", "p.example.org"]);
    let content = read(directory, "content");
    expect(content).toContain('WAYMARK_LEGACY_HOSTS = "waymark-content.example-account.workers.dev,pages.example.com"');
    expect(content).toContain('pattern = "pages.example.com"');
    expect(content).toContain('pattern = "p.example.org"');
    expect(read(directory, "control")).toContain('CONTROL_BASE_URL = "https://control.example.com"');

    run(directory, ["--pages-host", "waymark-content.example-account.workers.dev"]);
    content = read(directory, "content");
    expect(content).toContain('WAYMARK_LEGACY_HOSTS = "pages.example.com,p.example.org"');
    expect(content.match(/\[\[routes\]\]/g)).toHaveLength(2);
  });

  it("writes nothing on a dry run or when the addresses are already set", () => {
    const directory = outputDirectory();
    configure(directory);
    const before = read(directory, "content");
    expect(run(directory, [...ownHosts, "--dry-run"]).json).toMatchObject({ dry_run: true, changed: true });
    expect(read(directory, "content")).toBe(before);
    run(directory, ownHosts);
    const files = readdirSync(directory).length;
    expect(run(directory, ownHosts).json).toMatchObject({ changed: false, next: [] });
    expect(readdirSync(directory)).toHaveLength(files);
  });

  it.each([
    ["a URL", ["--pages-host", "https://pages.example.com"]],
    ["one host for both", ["--pages-host", "same.example.com", "--control-host", "same.example.com"]],
    ["the other Worker's address", ["--pages-host", "waymark-control.example-account.workers.dev", "--control-host", "c.example.com"]],
    ["another Worker's free address", ["--pages-host", "other.example-account.workers.dev"]],
  ])("rejects %s without touching the configs", (_, args) => {
    const directory = outputDirectory();
    configure(directory);
    const before = read(directory, "content");
    const { status, json } = run(directory, args);
    expect(status).toBe(1);
    expect(json.ok).toBe(false);
    expect(read(directory, "content")).toBe(before);
    expect(readdirSync(directory)).toHaveLength(2);
  });

  it("leaves configs it cannot edit safely alone", () => {
    const directory = outputDirectory();
    configure(directory);
    const path = join(directory, "wrangler.content.toml");
    writeFileSync(path, `${readFileSync(path, "utf8")}\n[env.staging.vars]\nPUBLIC_BASE_URL = "https://staging.example.com"\n`);
    const { status, json } = run(directory, ownHosts);
    expect(status).toBe(1);
    expect(json.error).toContain("by hand");
    expect(readdirSync(directory)).toHaveLength(2);
  });
});
