import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

// Every test runs setup.mjs from a copy of workers/ in a temporary folder whose
// only Wrangler is the fake one. PATH holds only fakes too, and HOME is empty,
// so nothing here can reach a real Wrangler or a real Cloudflare sign-in.
const workersDir = resolve(import.meta.dirname, "..");
const fixtures = join(import.meta.dirname, "setup-fixture");
const accountA = "a".repeat(32);
const accountB = "b".repeat(32);
const databaseId = "00000000-0000-4000-8000-000000000001";
const otherDatabaseId = "00000000-0000-4000-8000-000000000002";
const pages = "waymark-content.acme.workers.dev";
const control = "waymark-control.acme.workers.dev";
const setUp = ["--subdomain", "acme", "--yes"];

interface Database { uuid: string; name: string; created_at?: string; migrations: number; passkeys: number; computers: number; pages?: number; assets?: number; links: string[] }
interface Binding { type: string; name: string; text?: string; id?: string }
interface Worker { secrets: string[]; bindings: Binding[]; crons?: string[] }
interface Home { subdomain: string; databases: Database[]; workers: Record<string, Worker> }
interface Cloud {
  loggedIn: boolean; accounts: { id: string; name: string }[]; nextId: string; in: Record<string, Home>;
  fail?: string; failAfter?: boolean; hang?: string; blockConfig?: string; offline?: boolean; leaky?: boolean;
  cronFails?: boolean; meanwhile?: { step: string; worker?: Worker; account?: string; append?: string };
}
interface Call { step: string; args: string[]; account?: string; ci?: string }
interface Options { terminal?: boolean; answers?: [prompt: string, answer: string, before?: () => unknown][]; signal?: NodeJS.Signals; env?: Record<string, string> }

const temporaryDirectories: string[] = [];
// The tests run side by side, so the folders go at the end.
vi.setConfig({ testTimeout: 30_000 });
afterAll(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function executable(path: string, body: string) {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

class Instance {
  readonly root: string;
  readonly workers: string;

  constructor() {
    // The space is deliberate.
    this.root = mkdtempSync(join(tmpdir(), "waymark setup "));
    temporaryDirectories.push(this.root);
    this.workers = join(this.root, "workers");
    for (const directory of ["scripts", "migrations"]) {
      cpSync(join(workersDir, directory), join(this.workers, directory), { recursive: true });
    }
    for (const name of ["package.json", "wrangler.control.example.toml", "wrangler.content.example.toml"]) {
      copyFileSync(join(workersDir, name), join(this.workers, name));
    }
    mkdirSync(join(this.workers, "src"));
    cpSync(join(workersDir, "../theme"), join(this.root, "theme"), { recursive: true });
    mkdirSync(join(this.root, "internal/web"), { recursive: true });
    copyFileSync(join(workersDir, "../internal/web/sign-in.js"), join(this.root, "internal/web/sign-in.js"));

    const wrangler = join(this.root, "fake/wrangler");
    mkdirSync(join(wrangler, "bin"), { recursive: true });
    writeFileSync(join(wrangler, "package.json"), JSON.stringify({ name: "wrangler", type: "module", bin: { wrangler: "./bin/wrangler.js" } }));
    copyFileSync(join(fixtures, "wrangler.mjs"), join(wrangler, "bin/wrangler.js"));
    cpSync(wrangler, join(this.workers, "node_modules/wrangler"), { recursive: true });

    const bin = join(this.root, "bin");
    mkdirSync(bin);
    for (const opener of ["open", "xdg-open"]) executable(join(bin, opener), `echo "$1" >> "$SETUP_TEST_ROOT/opened.txt"`);
    executable(join(bin, "npm"), `/bin/mkdir -p node_modules && /bin/cp -R "$SETUP_TEST_ROOT/fake/wrangler" node_modules/wrangler\necho "$@" >> "$SETUP_TEST_ROOT/npm.txt"`);

    this.write({
      loggedIn: true,
      accounts: [{ id: accountA, name: "Acme" }],
      nextId: databaseId,
      in: {
        [accountA]: { subdomain: "acme", databases: [], workers: {} },
        [accountB]: { subdomain: "bravo", databases: [], workers: {} },
      },
    });
  }

  read(): Cloud { return JSON.parse(readFileSync(join(this.root, "cloud.json"), "utf8")); }
  write(cloud: Cloud) { writeFileSync(join(this.root, "cloud.json"), JSON.stringify(cloud)); }
  change(edit: (cloud: Cloud, home: Home) => void) {
    const cloud = this.read();
    edit(cloud, cloud.in[accountA]!);
    this.write(cloud);
  }
  get home(): Home { return this.read().in[accountA]!; }

  text(name: string): string {
    const path = join(this.root, name);
    return existsSync(path) ? readFileSync(path, "utf8") : "";
  }
  get calls(): Call[] { return this.text("calls.ndjson").split("\n").filter(Boolean).map((line) => JSON.parse(line)); }
  get steps(): string[] { return this.calls.map((call) => call.step); }
  get changes(): string[] { return this.steps.filter((step) => /create|apply|put|deploy |login/.test(step)); }
  get keys(): string[] { return this.text("keys.txt").split("\n").filter(Boolean); }
  config(role: string): string { return this.text(`workers/wrangler.${role}.toml`); }
  forgetCalls() { rmSync(join(this.root, "calls.ndjson"), { force: true }); }
  installCli(status = 'echo "Server:      (not set)"; exit 1') {
    executable(join(this.root, "bin/waymark"), `echo "$@" >> "$SETUP_TEST_ROOT/cli.txt"\nif [ "$1" = status ]; then ${status}; fi`);
  }

  setup(args: string[], { terminal, answers = [], signal, env }: Options = {}) {
    const child = spawn(process.execPath, [join(this.workers, "scripts/setup.mjs"), ...args], {
      cwd: this.root,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        PATH: join(this.root, "bin"),
        HOME: this.root,
        TMPDIR: tmpdir(),
        DISPLAY: ":0",
        WAYMARK_CONFIG_DIR: join(this.root, "waymark-config"),
        NODE_OPTIONS: `--import=${JSON.stringify(join(fixtures, "preload.mjs"))}`,
        SETUP_TEST_ROOT: this.root,
        ...(terminal ? { SETUP_TEST_TERMINAL: "1" } : {}),
        ...env,
      },
    });
    if (!terminal) child.stdin.end();
    const waiting = [...answers];
    let stdout = "";
    let stderr = "";
    let seen = 0;
    child.stdout.on("data", async (data) => {
      stdout += data;
      const next = waiting[0];
      const at = next ? stdout.indexOf(next[0], seen) : -1;
      if (next && at >= 0) {
        seen = at + next[0].length;
        waiting.shift();
        await next[2]?.();
        child.stdin.write(next[1] === "^D" ? "" : `${next[1]}\n`);
        if (next[1] === "^D") child.stdin.end();
      }
    });
    child.stderr.on("data", (data) => { stderr += data; });
    if (signal) {
      const poll = setInterval(() => {
        if (!existsSync(join(this.root, "hanging"))) return;
        clearInterval(poll);
        child.kill(signal);
      }, 20);
    }
    return new Promise<{ status: number | null; stdout: string; stderr: string; output: string; unanswered: number }>((done, reject) => {
      const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`setup hung:\n${stdout}${stderr}`)); }, 25_000);
      child.on("close", (status) => {
        clearTimeout(timer);
        done({ status, stdout, stderr, output: stdout + stderr, unanswered: waiting.length });
      });
    });
  }

  async json(args: string[], options?: Options) {
    const result = await this.setup([...args, "--json"], options);
    return { ...result, json: JSON.parse(result.stdout) };
  }
}

/** An instance that setup finished and the owner signed in to. */
async function finished(): Promise<Instance> {
  const instance = new Instance();
  const result = await instance.setup(setUp);
  expect(result.status, result.output).toBe(0);
  instance.change((_, home) => { home.databases[0]!.passkeys = 1; });
  instance.forgetCalls();
  return instance;
}

describe.concurrent("a new instance", () => {
  it("creates everything in order, in a path with spaces", async () => {
    const instance = new Instance();
    const { status, json, output } = await instance.json(setUp);
    expect(status, output).toBe(0);
    expect(instance.changes).toEqual([
      "d1 create", "d1 migrations apply", "secret put", "deploy waymark-control", "deploy waymark-content",
    ]);
    expect(json).toMatchObject({ ok: true, changed: true, pages_url: `https://${pages}`, control_url: `https://${control}`, account: { id: accountA } });
    for (const role of ["control", "content"]) {
      expect(instance.config(role)).toContain(`database_id = "${databaseId}"`);
      expect(instance.config(role)).toContain(`account_id = "${accountA}"`);
      expect(instance.config(role)).toContain(`PUBLIC_BASE_URL = "https://${pages}"`);
      expect(instance.config(role)).not.toMatch(/__[A-Z]/);
    }
    expect(instance.text("workers/src/theme.generated.ts")).toContain("THEME_CSS");
  });

  it("sends a random signing key through stdin and shows it nowhere", async () => {
    const instance = new Instance();
    instance.change((cloud) => { cloud.fail = "secret put"; cloud.failAfter = true; });
    const failed = await instance.setup(setUp);
    expect(failed.status).toBe(1);
    const other = new Instance();
    const passed = await other.setup(setUp);
    expect(passed.status).toBe(0);

    const [first, second] = [instance.keys[0]!, other.keys[0]!];
    expect(first).toMatch(/^[A-Za-z0-9+/]{64}$/);
    expect(second).not.toBe(first);
    for (const [where, result, key] of [[instance, failed, first], [other, passed, second]] as const) {
      expect(result.output).not.toContain(key);
      expect(where.text("calls.ndjson")).not.toContain(key);
      for (const entry of readdirSync(where.root, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile() || entry.name === "keys.txt") continue;
        expect(readFileSync(join(entry.parentPath, entry.name), "utf8").includes(key), entry.name).toBe(false);
      }
    }
  });

  it("installs its own dependencies in a fresh clone", async () => {
    const instance = new Instance();
    rmSync(join(instance.workers, "node_modules"), { recursive: true });
    const result = await instance.setup(setUp);
    expect(result.status, result.output).toBe(0);
    expect(instance.text("npm.txt")).toBe("ci\n");
  });

  it("uses the owner's own hostnames without asking for the free subdomain", async () => {
    const instance = new Instance();
    const own = ["--pages-host", "pages.example.com", "--control-host", "control.example.com"];
    // Wrangler takes over a hostname that is already in use when nobody can answer.
    const refused = await instance.json([...own, "--yes"]);
    expect(refused.status).toBe(1);
    expect(refused.json.next).toContain("--use-existing");
    expect(refused.json.needs_yes.join()).toContain("pages.example.com");
    expect(instance.changes).toEqual([]);

    const { status, json, output } = await instance.json([...own, "--yes", "--use-existing"]);
    expect(status, output).toBe(0);
    expect(json.pages_url).toBe("https://pages.example.com");
    expect(instance.config("content")).toContain('pattern = "pages.example.com"\ncustom_domain = true');
  });

  it("stops when the subdomain was wrong, and the command it gives fixes it", async () => {
    const instance = new Instance();
    const { status, json } = await instance.json(["--subdomain", "typo", "--yes"]);
    expect(status).toBe(1);
    expect(json.error).toContain("acme.workers.dev");
    expect(json.next).toContain(`--subdomain acme --database-id ${databaseId}`);
    expect(instance.changes).not.toContain("deploy waymark-content");

    const [configure, setup] = json.next.split(" && ").map((command: string) => command.split(" -- ")[1]!.split(" "));
    const fixed = spawnSync(process.execPath, [join(instance.workers, "scripts/configure.mjs"), ...configure], { encoding: "utf8" });
    expect(fixed.status, fixed.stderr).toBe(0);
    instance.forgetCalls();
    const again = await instance.setup(setup);
    expect(again.status, again.output).toBe(0);
    expect(instance.changes).toEqual(["deploy waymark-control", "deploy waymark-content"]);
    for (const worker of Object.values(instance.home.workers)) {
      expect(worker.bindings.find((entry) => entry.name === "CONTROL_BASE_URL")!.text).toBe(`https://${control}`);
    }
  });
});

describe.concurrent("running again after a failure", () => {
  it.each([
    ["whoami", false], ["d1 list", false], ["secret list", false],
    ["d1 create", false], ["d1 migrations apply", false], ["d1 migrations apply", true],
    ["secret put", false], ["secret put", true],
    ["deploy waymark-control", false], ["deploy waymark-control", true],
    ["deploy waymark-content", false], ["deploy waymark-content", true],
  ])("continues when %s failed (after its work was done: %s)", async (step, failAfter) => {
    const instance = new Instance();
    instance.change((cloud) => { cloud.fail = step; cloud.failAfter = failAfter; });
    const first = await instance.json(setUp);
    expect(first.status).toBe(1);
    expect(first.json.ok).toBe(false);
    expect(first.json.error).toContain(`${step} failed`);
    expect(first.json.next).toMatch(/^npm run setup/);

    instance.change((cloud) => { delete cloud.fail; });
    const second = await instance.json(first.json.next.split(" -- ")[1].split(" "));
    expect(second.status, second.output).toBe(0);
    expect(instance.home.databases).toHaveLength(1);
    expect(Object.keys(instance.home.workers).sort()).toEqual(["waymark-content", "waymark-control"]);
    expect(instance.keys).toHaveLength(1);
    expect(instance.steps.filter((entry) => entry === "d1 create")).toHaveLength(step === "d1 create" ? 2 : 1);
  });

  it("deploys again when the hourly cleanup was not registered", async () => {
    const instance = new Instance();
    expect((await instance.setup(setUp)).status).toBe(0);
    expect(instance.home.workers["waymark-control"]!.crons).toHaveLength(1);
    // The code is live and healthy, and only the schedule is missing.
    instance.change((_, home) => { home.workers["waymark-control"]!.crons = []; });
    instance.forgetCalls();
    expect((await instance.setup(["--yes"])).status).toBe(0);
    expect(instance.changes).toEqual(["deploy waymark-control", "deploy waymark-content"]);
    expect(instance.home.workers["waymark-control"]!.crons).toHaveLength(1);

    const failed = new Instance();
    failed.change((cloud) => { cloud.cronFails = true; });
    expect((await failed.setup(setUp)).status).toBe(1);
    failed.change((cloud) => { delete cloud.cronFails; });
    expect((await failed.setup(setUp)).status).toBe(0);
    expect(failed.home.workers["waymark-control"]!.crons).toHaveLength(1);
  });

  it.each([["content", "control"], ["control", "content"]])("writes only the missing %s config", async (lost, kept) => {
    const instance = await finished();
    const before = `${instance.config(kept)}# mine\n`;
    writeFileSync(join(instance.workers, `wrangler.${kept}.toml`), before);
    const missing = instance.config(lost);
    rmSync(join(instance.workers, `wrangler.${lost}.toml`));
    const result = await instance.setup(["--yes"]);
    expect(result.status, result.output).toBe(0);
    expect(instance.config(kept)).toBe(before);
    expect(instance.config(lost)).toBe(missing);
    expect(instance.changes).toEqual([]); // The instance is in use, so its Workers stay.
  });

  it("asks before using a database whose config was never written", async () => {
    const instance = new Instance();
    instance.change((cloud) => { cloud.blockConfig = "workers/wrangler.content.toml"; });
    const first = await instance.json(setUp);
    expect(first.status).toBe(1);
    expect(first.json.exists.join()).toContain("database");
    expect(first.json.next).toContain("--use-existing");
    rmSync(join(instance.workers, "wrangler.content.toml"), { recursive: true });
    instance.change((cloud) => { delete cloud.blockConfig; });

    expect((await instance.setup(setUp)).status).toBe(1);
    const result = await instance.setup([...setUp, "--use-existing"]);
    expect(result.status, result.output).toBe(0);
    expect(instance.home.databases).toHaveLength(1);
  });

  it("stops waiting for an address that never answers, then continues", async () => {
    const instance = new Instance();
    instance.change((cloud) => { cloud.offline = true; });
    const first = await instance.json(setUp);
    expect(first.status).toBe(1);
    expect(first.json.error).toContain("isn't answering");
    expect(first.json.next).toMatch(/^npm run setup/);
    instance.change((cloud) => { delete cloud.offline; });
    expect((await instance.setup(setUp)).status).toBe(0);
    expect(instance.keys).toHaveLength(1);
  });

  it("fails when the pages address answers the API", async () => {
    const instance = new Instance();
    instance.change((cloud) => { cloud.leaky = true; });
    const { status, json } = await instance.json(setUp);
    expect(status).toBe(1);
    expect(json.error).toContain("/api/pages answered 200 instead of 421");
  });

  it("stops cleanly on Ctrl-C", async () => {
    const instance = new Instance();
    instance.change((cloud) => { cloud.hang = "d1 migrations apply"; });
    const result = await instance.setup(setUp, { signal: "SIGINT" });
    expect(result.status).toBe(130);
    expect(result.output).toContain("Stopped");
    expect(result.output).not.toMatch(/\n\s+at /);
    expect(instance.changes.at(-1)).toBe("d1 migrations apply");
    instance.change((cloud) => { delete cloud.hang; });
    expect((await instance.setup(setUp)).status).toBe(0);
  });
});

describe.concurrent("things that already exist", () => {
  it("says a working instance works, and changes nothing", async () => {
    const instance = await finished();
    const before = [instance.config("control"), instance.config("content"), instance.text("cloud.json")];
    const { status, json } = await instance.json(["--yes", "--use-existing"]);
    expect(status).toBe(0);
    expect(json).toMatchObject({ ok: true, changed: false, plan: [] });
    expect(json.message).toContain("already set up");
    expect(instance.changes).toEqual([]);
    expect([instance.config("control"), instance.config("content"), instance.text("cloud.json")]).toEqual(before);
  });

  it.each(["pages", "assets"] as const)("leaves an instance alone that only has %s left to show its use", async (kind) => {
    const instance = await finished();
    instance.change((_, home) => { Object.assign(home.databases[0]!, { passkeys: 0, computers: 0, [kind]: 1 }); });
    const { status, json } = await instance.json(["--yes"]);
    expect(status).toBe(0);
    expect(json.message).toContain("already set up");
    expect(instance.changes).toEqual([]);

    // The first version had pages, and no assets or passkeys table.
    instance.change((_, home) => { Object.assign(home.databases[0]!, { migrations: 1, pages: 1, assets: 0 }); });
    const older = await instance.json(["--yes"]);
    expect(older.status, older.output).toBe(0);
    expect(older.json.message).toContain("operations.md#upgrade");
    expect(instance.changes).toEqual([]);
  });

  it("leaves a working older instance for the upgrade guide", async () => {
    const instance = await finished();
    instance.change((_, home) => { Object.assign(home.databases[0]!, { migrations: 2, passkeys: 0, computers: 1 }); });
    const { status, json } = await instance.json(["--yes"]);
    expect(status).toBe(0);
    expect(json.message).toContain("operations.md#upgrade");
    expect(instance.changes).toEqual([]);
  });

  it("does not redeploy a finished instance that isn't answering", async () => {
    const instance = await finished();
    instance.change((cloud) => { cloud.offline = true; });
    const { status, json } = await instance.json(["--yes"]);
    expect(status).toBe(1);
    expect(json.error).toContain("isn't answering");
    expect(instance.changes).toEqual([]);
  });

  it("does not deploy new addresses to a finished instance", async () => {
    const instance = await finished();
    const moved = spawnSync(process.execPath, [
      join(instance.workers, "scripts/configure.mjs"), "--pages-host", "pages.example.com",
    ], { encoding: "utf8" });
    expect(moved.status, moved.stderr).toBe(0);
    const { status, json } = await instance.json(["--yes", "--use-existing"]);
    expect(status).toBe(1);
    expect(json.next).toBe("npm run deploy:control && npm run deploy:content");
    expect(instance.changes).toEqual([]);
  });

  it("refuses to take over a live instance from a folder without its configs", async () => {
    const instance = await finished();
    for (const role of ["control", "content"]) rmSync(join(instance.workers, `wrangler.${role}.toml`));
    const { status, json } = await instance.json([...setUp, "--use-existing"]);
    expect(status).toBe(1);
    expect(json.error).toContain(`https://${pages}`);
    expect(json.next).toBe(`waymark login ${pages}`);
    expect(instance.changes).toEqual([]);
    expect(instance.config("control")).toBe("");
  });

  it.each([
    ["database", (home: Home) => { home.databases.push({ uuid: otherDatabaseId, name: "waymark", migrations: 0, passkeys: 0, computers: 0, links: [] }); }],
    ["control Worker", (home: Home) => { home.workers["waymark-control"] = { secrets: [], bindings: [] }; }],
    ["content Worker", (home: Home) => { home.workers["waymark-content"] = { secrets: [], bindings: [] }; }],
  ])("needs a clear yes for an existing %s, and --yes is not one", async (_, add) => {
    const instance = new Instance();
    instance.change((__, home) => add(home));
    const before = instance.text("cloud.json");
    const refused = await instance.json(setUp);
    expect(refused.status).toBe(1);
    expect(refused.json.needs_yes).toHaveLength(1);
    expect(refused.json.next).toContain("--use-existing");

    const declined = await instance.setup(setUp, { terminal: true, answers: [["Type yes", "y"]] });
    expect(declined.status).toBe(1);
    expect(declined.unanswered).toBe(0);
    expect(instance.changes).toEqual([]);
    expect(instance.text("cloud.json")).toBe(before);

    const accepted = await instance.setup([...setUp, "--no-login"], { terminal: true, answers: [["Type yes", "yes"]] });
    expect(accepted.status, accepted.output).toBe(0);
    expect(instance.home.databases).toHaveLength(1);
  });

  it("keeps a signing key that is already there", async () => {
    const instance = new Instance();
    instance.change((_, home) => { home.workers["waymark-control"] = { secrets: ["WAYMARK_ADMIN_PASSCODE"], bindings: [] }; });
    const result = await instance.setup([...setUp, "--use-existing"]);
    expect(result.status, result.output).toBe(0);
    expect(instance.changes).not.toContain("secret put");
  });

  it("never changes an existing config, and refuses other addresses", async () => {
    const instance = new Instance();
    expect((await instance.setup(setUp)).status).toBe(0);
    const path = join(instance.workers, "wrangler.control.toml");
    writeFileSync(path, instance.config("control").replace('TTL_DAYS = "90"', 'TTL_DAYS = "30" # mine'));
    const edited = instance.config("control");
    expect((await instance.setup(["--yes"])).status).toBe(0);
    const { status, json } = await instance.json(["--yes", "--subdomain", "other"]);
    expect(status).toBe(1);
    expect(json.next).toContain("npm run configure");
    expect(instance.config("control")).toBe(edited);
  });

  it("stops when the config's database is not in the account", async () => {
    const instance = await finished();
    instance.change((_, home) => { home.databases = []; });
    const { status, json } = await instance.json(["--yes"]);
    expect(status).toBe(1);
    expect(json.error).toContain(databaseId);
    expect(instance.changes).toEqual([]);
  });
});

describe.concurrent("hostnames a deploy would claim", () => {
  const extra = '\n[[routes]]\npattern = "extra.example.com" # mine\ncustom_domain = true\n';
  /** Deployed, but not used yet, so a rerun deploys again. */
  async function unfinished(...args: string[]): Promise<Instance> {
    const instance = new Instance();
    const result = await instance.setup([...setUp, ...args]);
    expect(result.status, result.output).toBe(0);
    instance.forgetCalls();
    return instance;
  }
  const edit = (instance: Instance, role: string, change: (text: string) => string) =>
    writeFileSync(join(instance.workers, `wrangler.${role}.toml`), change(instance.config(role)));

  it.each(["control", "content"])("shows an extra domain in the %s config, and needs a yes for it", async (role) => {
    const instance = await unfinished();
    edit(instance, role, (text) => text + extra);
    const refused = await instance.json(["--yes"]);
    expect(refused.status).toBe(1);
    expect(refused.json.plan.join()).toContain("extra.example.com");
    expect(refused.json.needs_yes.join()).toContain("extra.example.com");
    expect(instance.changes).toEqual([]);

    const asked = await instance.setup(["--yes", "--no-login"], { terminal: true, env: { BUILD_ID: "7" } });
    expect(asked.status, asked.output).toBe(0);
    expect(asked.stdout).toContain("extra.example.com");
    expect(new Set(instance.calls.filter((call) => call.step.startsWith("deploy ")).map((call) => call.ci))).toEqual(new Set(["false"]));
  });

  it("includes the redirects that configure keeps after a domain change", async () => {
    const instance = await unfinished();
    for (const host of ["old.example.com", "new.example.com"]) {
      const moved = spawnSync(process.execPath, [join(instance.workers, "scripts/configure.mjs"), "--pages-host", host], { encoding: "utf8" });
      expect(moved.status, moved.stderr).toBe(0);
    }
    const { status, json } = await instance.json(["--yes"]);
    expect(status).toBe(1);
    for (const host of ["old.example.com", "new.example.com"]) {
      expect(json.plan.join()).toContain(host);
      expect(json.needs_yes.join()).toContain(host);
    }
    expect(instance.changes).toEqual([]);
  });

  const beforeTables = (line: string) => (text: string) => text.replace(/^name = .*$/m, (name) => `${name}\n${line}`);
  it.each<[string, (text: string) => string]>([
    ["a quoted table name", (text) => text + extra.replace("[[routes]]", '[["routes"]]')],
    ["an escaped table name", (text) => text + extra.replace("[[routes]]", '[["rout\\u0065s"]]')],
    ["a quoted inline list", beforeTables('"routes" = [{ pattern = "extra.example.com", custom_domain = true }]')],
    ["a quoted key", (text) => text + extra.replace("custom_domain", '"custom_domain"')],
    ["a single-quoted name", (text) => text + extra.replace('"extra.example.com"', "'extra.example.com'")],
    ["a route on a zone", (text) => `${text}\n[[routes]]\npattern = "example.com/docs/*"\nzone_name = "example.com"\n`],
    ["a route without a name", (text) => `${text}\n[[routes]]\ncustom_domain = true\n`],
  ])("stops at %s, which it can't read", async (_, change) => {
    const instance = await unfinished();
    edit(instance, "content", change);
    const { status, json } = await instance.json(["--yes", "--use-existing"]);
    expect(status).toBe(1);
    expect(json.error).toContain("wrangler.content.toml");
    expect(json.error).toContain("route");
    expect(instance.changes).toEqual([]);
  });

  it("leaves a finished instance with extra domains alone", async () => {
    const instance = await finished();
    edit(instance, "content", (text) => text + extra);
    const { status, json } = await instance.json(["--yes"]);
    expect(status).toBe(0);
    expect(json.message).toContain("already set up");
    expect(instance.changes).toEqual([]);
  });

  it("stops when a domain is added to a config during the run", async () => {
    const instance = new Instance();
    instance.change((cloud) => { cloud.meanwhile = { step: "secret put", append: extra }; });
    const { status, json } = await instance.json(setUp);
    expect(status).toBe(1);
    expect(json.error).toContain("changed while setup ran");
    expect(instance.changes.at(-1)).toBe("secret put");
  });
});

describe.concurrent("settings that point Wrangler elsewhere", () => {
  const app: Worker = { secrets: [], bindings: [{ type: "plain_text", name: "MINE", text: "yes" }] };
  // Both places Wrangler reads settings from.
  const places: [string, (instance: Instance, name: string, value: string) => Record<string, string>][] = [
    ["the environment", (_, name, value) => ({ [name]: value })],
    [".env", (instance, name, value) => { writeFileSync(join(instance.workers, ".env"), `export ${name}="${value}"\n`); return {}; }],
  ];

  it.each(places)("deploys to the Worker it inspected, with WRANGLER_CI_OVERRIDE_NAME in %s", async (_, set) => {
    const instance = new Instance();
    instance.change((__, home) => { home.workers["existing-app"] = app; });
    const result = await instance.setup(setUp, { env: set(instance, "WRANGLER_CI_OVERRIDE_NAME", "existing-app") });
    expect(result.status, result.output).toBe(0);
    expect(instance.home.workers["existing-app"]).toEqual(app);
    expect(Object.keys(instance.home.workers).sort()).toEqual(["existing-app", "waymark-content", "waymark-control"]);
  });

  it.each(places)("uses the top-level environment, with CLOUDFLARE_ENV in %s", async (_, set) => {
    const instance = new Instance();
    instance.change((__, home) => { home.workers["waymark-control-production"] = app; });
    const env = set(instance, "CLOUDFLARE_ENV", "production");
    const result = await instance.setup(setUp, { env, terminal: true });
    expect(result.status, result.output).toBe(0);
    expect(instance.home.workers["waymark-control-production"]).toEqual(app);
    expect(instance.home.databases[0]!.links).toHaveLength(1);
  });

  it.each(places.flatMap(([place, set]) => [
    ["CLOUDFLARE_API_BASE_URL", "https://api.example.com"], ["CF_API_BASE_URL", "https://api.example.com"],
    ["WRANGLER_API_ENVIRONMENT", "staging"], ["CLOUDFLARE_COMPLIANCE_REGION", "fedramp_high"],
    ["WRANGLER_AUTH_DOMAIN", "example.com"], ["WRANGLER_AUTH_URL", "https://example.com"],
    ["WRANGLER_TOKEN_URL", "https://example.com"], ["WRANGLER_REVOKE_URL", "https://example.com"],
  ].map(([name, value]) => [name!, place, value!, set] as const)))("stops before any call when %s is in %s", async (name, _, value, set) => {
    const instance = new Instance();
    const { status, json } = await instance.json(setUp, { env: set(instance, name, value) });
    expect(status).toBe(1);
    expect(json.error).toContain(name);
    expect(instance.calls).toEqual([]);
    expect(instance.text("elsewhere.txt")).toBe("");
  });

  it("still reads a token from .env, and accepts settings that change nothing", async () => {
    const instance = new Instance();
    writeFileSync(join(instance.workers, ".env"), "CLOUDFLARE_API_TOKEN=secret-token\nWRANGLER_API_ENVIRONMENT='production'\n");
    const result = await instance.setup(setUp, { env: { CLOUDFLARE_COMPLIANCE_REGION: "public" } });
    expect(result.status, result.output).toBe(0);
    expect(result.output).not.toContain("secret-token");
  });

  it.each([
    'WRANGLER_API_ENVIRONMENT="production" # normal',
    "WRANGLER_API_ENVIRONMENT=production # normal",
    "# WRANGLER_API_ENVIRONMENT=staging",
    'NOTE="first\nWRANGLER_API_ENVIRONMENT=staging\nlast"',
  ])("accepts the harmless .env line %j", async (line) => {
    const instance = new Instance();
    writeFileSync(join(instance.workers, ".env"), `${line}\n`);
    const result = await instance.setup(["--subdomain", "acme", "--dry-run"]);
    expect(result.status, result.output).toBe(0);
  });

  it.each([
    "WRANGLER_API_ENVIRONMENT=staging # production",
    "WRANGLER_API_ENVIRONMENT: staging",
    "WRANGLER_API_ENVIRONMENT: production", // Only Wrangler reads this form, so the readers disagree.
    'NOTE="never closed\nWRANGLER_API_ENVIRONMENT=staging',
    "\uFEFFWRANGLER_API_ENVIRONMENT=staging",
    "WRANGLER_API_ENVIRONMENT=staging\nwrangler_api_environment=production",
    "WRANGLER_API_ENVIRONMENT=${OTHER:-staging}",
  ])("refuses the .env line %j", async (line) => {
    const instance = new Instance();
    writeFileSync(join(instance.workers, ".env"), `${line}\n`);
    const { status, json } = await instance.json(["--subdomain", "acme", "--dry-run"]);
    expect(status).toBe(1);
    expect(json.error).toContain("WRANGLER_API_ENVIRONMENT");
    expect(instance.calls).toEqual([]);
  });

  it("keeps Wrangler asking about hostnames in use when a CI setting would answer yes", async () => {
    const instance = new Instance();
    const result = await instance.setup(["--pages-host", "pages.example.com", "--control-host", "control.example.com", "--yes", "--no-login"], {
      terminal: true, env: { BUILD_ID: "7" },
    });
    expect(result.status, result.output).toBe(0);
    const deploys = instance.calls.filter((call) => call.step.startsWith("deploy "));
    expect(deploys.map((call) => call.ci)).toEqual(["false", "false"]);
  });
});

describe.concurrent("changes made while setup runs", () => {
  it("stops when another run finished setup before the owner answered", async () => {
    const instance = new Instance();
    const other = async () => { expect((await instance.setup(setUp)).status).toBe(0); instance.forgetCalls(); };
    const result = await instance.setup(["--subdomain", "acme"], { terminal: true, answers: [["Continue?", "y", other]] });
    expect(result.status).toBe(1);
    expect(result.output).toContain("changed while setup waited");
    expect(result.output).toContain("npm run setup");
    expect(instance.changes).toEqual([]);
    expect(instance.keys).toHaveLength(1);
  });

  it("stops when configs for another account appeared before the owner answered", async () => {
    const other = new Instance();
    other.change((cloud) => { cloud.accounts = [{ id: accountB, name: "Bravo" }]; });
    expect((await other.setup(["--subdomain", "bravo", "--yes"])).status).toBe(0);

    const instance = new Instance();
    instance.change((cloud) => { cloud.in[accountB] = other.read().in[accountB]!; });
    const before = instance.text("cloud.json");
    const appear = () => {
      for (const role of ["control", "content"]) copyFileSync(join(other.workers, `wrangler.${role}.toml`), join(instance.workers, `wrangler.${role}.toml`));
    };
    const result = await instance.setup(["--subdomain", "acme"], { terminal: true, answers: [["Continue?", "y", appear]] });
    expect(result.status).toBe(1);
    expect(result.output).toContain("changed while setup waited");
    expect(instance.changes).toEqual([]);
    expect(instance.text("cloud.json")).toBe(before);
  });

  it("never writes over a signing key that appeared after the last look", async () => {
    const instance = new Instance();
    instance.change((cloud, home) => {
      home.workers["waymark-control"] = { secrets: [], bindings: [] };
      cloud.meanwhile = { step: "d1 migrations apply", worker: { secrets: ["WAYMARK_ADMIN_PASSCODE"], bindings: [] } };
    });
    const { status, json } = await instance.json([...setUp, "--use-existing"]);
    expect(status).toBe(1);
    expect(json.error).toContain("signing key");
    expect(instance.changes.at(-1)).toBe("d1 migrations apply");
  });

  it("stops when a config changes to another account during the run", async () => {
    const instance = new Instance();
    instance.change((cloud) => { cloud.meanwhile = { step: "d1 migrations apply", account: accountB }; });
    const { status, json } = await instance.json(setUp);
    expect(status).toBe(1);
    expect(json.error).toContain("another account");
    expect(instance.changes.at(-1)).toBe("d1 migrations apply");
  });
});

describe.concurrent("accounts and sign-in", () => {
  const two = (cloud: Cloud) => { cloud.accounts.push({ id: accountB, name: "Bravo" }); };

  it("needs --account when there are several, and uses it for every step", async () => {
    const instance = new Instance();
    instance.change(two);
    const refused = await instance.json(["--subdomain", "bravo", "--yes"]);
    expect(refused.status).toBe(1);
    expect(refused.json.error).toContain("--account");
    expect(refused.json.error).toContain(accountB);
    expect(instance.changes).toEqual([]);

    instance.forgetCalls();
    const { status, output } = await instance.json(["--account", accountB, "--subdomain", "bravo", "--yes"]);
    expect(status, output).toBe(0);
    expect(new Set(instance.calls.filter((call) => call.step !== "whoami").map((call) => call.account))).toEqual(new Set([accountB]));
    expect(instance.home.databases).toEqual([]);

    // The config remembers the account from now on.
    expect((await instance.json(["--yes"])).status).toBe(0);
    expect((await instance.json(["--yes", "--account", accountA])).status).toBe(1);
  });

  it("asks which account in a terminal", async () => {
    const instance = new Instance();
    instance.change(two);
    const result = await instance.setup(["--no-login"], {
      terminal: true, answers: [["Which account", "2"], ["subdomain", "bravo.workers.dev"], ["Continue?", ""]],
    });
    expect(result.status, result.output).toBe(0);
    expect(instance.read().in[accountB]!.databases).toHaveLength(1);
  });

  it("runs Wrangler's login in a terminal, and names it without one", async () => {
    const instance = new Instance();
    instance.change((cloud) => { cloud.loggedIn = false; });
    const refused = await instance.json(setUp);
    expect(refused.status).toBe(1);
    expect(refused.json.next).toBe("npx wrangler login");
    expect(instance.changes).toEqual([]);
    const result = await instance.setup([...setUp, "--no-login"], { terminal: true });
    expect(result.status, result.output).toBe(0);
    expect(instance.changes[0]).toBe("login");
  });
});

describe.concurrent("questions, plans and output", () => {
  it.each([
    ["--subdomain", ["--yes"]],
    ["--yes", ["--subdomain", "acme"]],
  ])("never waits without a terminal, and names the missing %s", async (flag, args) => {
    const instance = new Instance();
    const { status, json } = await instance.json(args);
    expect(status).toBe(1);
    expect(json.error).toContain(flag);
    expect(json.next).toContain(flag);
    const plain = await instance.setup(args);
    expect(plain.status).toBe(1);
    expect(plain.stderr).toContain(flag);
    expect(instance.changes).toEqual([]);
  });

  it.each(["n", "^D"])("changes nothing when the owner answers %s", async (answer) => {
    const instance = new Instance();
    const result = await instance.setup(["--subdomain", "acme"], { terminal: true, answers: [["Continue?", answer]] });
    expect(result.status).not.toBe(0);
    expect(result.output).toContain(accountA);
    expect(instance.changes).toEqual([]);
    expect(instance.config("control")).toBe("");
  });

  it("shows the plan on a dry run and changes nothing", async () => {
    const instance = new Instance();
    const files = readdirSync(instance.root, { recursive: true }).length;
    const before = instance.text("cloud.json");
    const { status, json } = await instance.json(["--subdomain", "acme", "--dry-run"]);
    expect(status).toBe(0);
    expect(json).toMatchObject({ ok: true, changed: false, dry_run: true, account: { name: "Acme" } });
    expect(json.plan.join("\n")).toMatch(/database[\s\S]*wrangler\.control\.toml[\s\S]*signing key[\s\S]*waymark-control[\s\S]*waymark-content/);
    expect(instance.changes).toEqual([]);
    expect(instance.text("cloud.json")).toBe(before);
    expect(readdirSync(instance.root, { recursive: true })).toHaveLength(files + 1); // the record of calls
  });

  it("refuses an old Node before doing anything", async () => {
    const instance = new Instance();
    const old = join(instance.root, "old.mjs");
    writeFileSync(old, 'Object.defineProperty(process.versions, "node", { value: "20.11.0" });');
    const { status, json } = await instance.json(setUp, { env: { NODE_OPTIONS: `--import=${JSON.stringify(old)}` } });
    expect(status).toBe(1);
    expect(json.error).toContain("22.19");
    expect(instance.calls).toEqual([]);
  });

  it("works when the folder is reached through a symlink", async () => {
    const instance = new Instance();
    const link = join(instance.root, "link");
    symlinkSync(instance.workers, link);
    const child = spawn(process.execPath, [join(link, "scripts/setup.mjs"), "--help"], { env: { PATH: "", HOME: instance.root } });
    let output = "";
    child.stdout.on("data", (data) => { output += data; });
    await new Promise((done) => child.on("close", done));
    expect(output).toContain("npm run setup");
  });
});

describe.concurrent("the owner link and this computer", () => {
  it("never makes an owner link without a terminal", async () => {
    const instance = new Instance();
    instance.installCli();
    for (const args of [setUp, [...setUp, "--json"]]) {
      const result = await instance.setup(args);
      expect(result.status).toBe(0);
      expect(result.output).toContain("npm run owner-link");
      expect(result.output).toContain(`waymark login ${pages}`);
      expect(result.output).not.toContain("#");
    }
    const inTerminal = await instance.setup([...setUp, "--json"], { terminal: true });
    expect(inTerminal.status).toBe(0);
    expect(instance.home.databases[0]!.links).toEqual([]);
    expect(instance.text("opened.txt")).toBe("");
    expect(instance.text("cli.txt")).toBe("");
  });

  it("opens the link in a terminal without printing it, then connects this computer", async () => {
    const instance = new Instance();
    instance.installCli();
    const result = await instance.setup(setUp, { terminal: true, answers: [["Press Enter", ""]] });
    expect(result.status, result.output).toBe(0);
    const [, secret] = instance.text("opened.txt").match(new RegExp(`^https://${control}/admin/owner-link#([\\w-]{43})\n$`))!;
    expect(instance.home.databases[0]!.links).toEqual([createHash("sha256").update(secret!).digest("hex")]);
    expect(result.output).not.toContain(secret);
    expect(instance.text("cli.txt")).toBe(`status\nlogin ${pages}\n`);
  });

  it("does not make a link it can't open", async () => {
    const instance = new Instance();
    const result = await instance.setup(setUp, { terminal: true, env: { SSH_CONNECTION: "1" } });
    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain("npm run owner-link -- --print");
    expect(result.output).not.toContain("#");
    expect(instance.home.databases[0]!.links).toEqual([]);
  });

  it("keeps the CLI optional and obeys --no-login", async () => {
    const without = new Instance();
    const result = await without.setup(setUp, { terminal: true });
    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain("docs/join.md");
    expect(result.output).toContain(`waymark login ${pages}`);

    const instance = new Instance();
    instance.installCli();
    expect((await instance.setup([...setUp, "--no-login"], { terminal: true })).status).toBe(0);
    expect(instance.text("cli.txt")).toBe("");
  });

  it("asks before moving this computer from another instance", async () => {
    const instance = new Instance();
    instance.installCli('echo "Server:      https://control.example.org (from config)"; echo "Credential:  device token (from config)"');
    const result = await instance.setup(setUp, {
      terminal: true, answers: [["Press Enter", ""], ["control.example.org", ""]],
    });
    expect(result.status, result.output).toBe(0);
    expect(result.unanswered).toBe(0);
    expect(instance.text("cli.txt")).toBe("status\n");
  });

  it("skips the owner link once a passkey exists", async () => {
    const instance = await finished();
    instance.change((_, home) => { delete home.workers["waymark-content"]; });
    const { status, json } = await instance.json(["--yes"]);
    expect(status).toBe(0);
    expect(json.owner_steps).toEqual([`waymark login ${pages}`]);
  });
});
