import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const workersDir = resolve(import.meta.dirname, "..");
const wrangler = join(workersDir, "node_modules/wrangler/bin/wrangler.js");
let directory: string;
let config: string;

function run(script: string, args: string[], env: Record<string, string> = {}) {
  // SSH_CONNECTION makes the command print instead of opening a real browser.
  return spawnSync(process.execPath, [script, ...args], {
    cwd: directory, encoding: "utf8",
    env: { ...process.env, SSH_CONNECTION: "test", WRANGLER_SEND_METRICS: "false", ...env },
  });
}
const ownerLink = (...args: string[]) =>
  run(join(workersDir, "scripts/owner-link.mjs"), ["--config", config, "--local", "--persist-to", directory, ...args]);

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), "waymark-owner-link-"));
  config = join(directory, "wrangler.control.toml");
  writeFileSync(
    config,
    readFileSync(join(workersDir, "wrangler.control.example.toml"), "utf8")
      .replaceAll("__WORKERS_SUBDOMAIN__", "example")
      .replaceAll("__D1_DATABASE_ID__", "00000000-0000-4000-8000-000000000001")
      .replace('"migrations"', JSON.stringify(join(workersDir, "migrations"))),
  );
});
afterAll(() => rmSync(directory, { recursive: true, force: true }));

describe("npm run owner-link", () => {
  it("asks for the migration, then stores only a hash that lasts ten minutes", () => {
    const early = ownerLink();
    expect(early.status).toBe(1);
    expect(early.stderr).toContain("npm run d1:migrate:local");
    expect(early.stdout).not.toContain("#");

    const migrated = run(wrangler, ["d1", "migrations", "apply", "DB", "--local", "--persist-to", directory, "-c", config]);
    expect(migrated.status, migrated.stderr).toBe(0);
    const made = ownerLink();
    expect(made.status, made.stderr).toBe(0);
    const secret = made.stdout.match(/^https:\/\/waymark-control\.example\.workers\.dev\/admin\/owner-link#([\w-]{43})$/m)?.[1];
    expect(secret).toBeTruthy();

    const query = run(wrangler, ["d1", "execute", "DB", "--local", "--persist-to", directory, "-c", config, "--json", "--command", "SELECT * FROM owner_links"]);
    const [row, ...others] = JSON.parse(query.stdout)[0].results;
    expect(others).toHaveLength(0);
    expect(row.secret_hash).toBe(createHash("sha256").update(secret!).digest("hex"));
    expect(query.stdout).not.toContain(secret);
    expect(Date.parse(row.expires_at) - Date.parse(row.created_at)).toBe(600_000);
    // The Worker compares these as text with its own toISOString() values.
    expect(new Date(row.expires_at).toISOString()).toBe(row.expires_at);
  }, 60_000);

  it("uses the instance in the config, whatever Wrangler's own settings say", () => {
    const args = ["--config", config, "--local", "--persist-to", directory];
    const script = join(workersDir, "scripts/owner-link.mjs");
    const made = run(script, args, { CLOUDFLARE_ENV: "production" });
    expect(made.status, made.stderr).toBe(0);
    const refused = run(script, args, { CLOUDFLARE_API_BASE_URL: "http://127.0.0.1:9" });
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("CLOUDFLARE_API_BASE_URL");
  }, 60_000);

  it("explains a missing config", () => {
    const result = run(join(workersDir, "scripts/owner-link.mjs"), ["--local", "--config", join(directory, "none.toml")]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("workers folder");
  });
});
