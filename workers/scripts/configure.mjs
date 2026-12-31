import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { lstat, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const workersDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const roles = ["control", "content"];
const nextCommands = {
  create: [
    "npm run d1:migrate:remote",
    "npx wrangler secret put WAYMARK_ADMIN_PASSCODE -c wrangler.control.toml",
    "npm run deploy:control",
    "npm run deploy:content",
  ],
  change: ["npm run deploy:control", "npm run deploy:content"],
};
const usage = `Usage: npm run configure -- [options]

New instance, writes both configs:
  --subdomain <label>    Your account's workers.dev label, not a URL or hostname
  --database-id <uuid>   D1 database ID returned by wrangler d1 create waymark
  --pages-host <host>    Optional: your own hostname for public pages
  --control-host <host>  Optional: your own hostname for the API and sign-in
  --account-id <id>      Optional: the account to use, if you have several
  --force                Replace existing config files, after backing them up

Existing instance, changes only its addresses:
  --pages-host <host>    New hostname for public pages
  --control-host <host>  New hostname for the API and sign-in

Either:
  --output-dir <path>    Use configs in another directory; default: workers/
  --dry-run              Show the result without writing anything
  --json                 Print one JSON object; never prompt
  --help                 Show this help

Missing new-instance values are prompted for in an interactive terminal.
This command only touches local files. It never creates resources or deploys.
npm run setup does the whole setup, including this step.
`;

export function checkHost(flag, host) {
  const labels = host.split(".");
  const valid = host.length <= 253 && labels.length >= 2 &&
    labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) &&
    !/^\d+$/.test(labels.at(-1));
  if (!valid) {
    throw new Error(`${flag} must be a lowercase hostname such as pages.example.com, without https:// or a path.`);
  }
}

function checkDistinct(pagesHost, controlHost) {
  if (pagesHost === controlHost) {
    throw new Error("The pages and control hostnames must be different. Published pages must not share an origin with sign-in.");
  }
}

export function checkMatching(control, content) {
  for (const key of ["pagesHost", "controlHost", "databaseId", "accountId"]) {
    if (control[key] !== content[key]) {
      throw new Error("The two configs disagree about their addresses, database or account. Make them match first.");
    }
  }
}

export const isWorkersDev = (host) => host.endsWith(".workers.dev");

function routeBlock(host) {
  return `\n[[routes]]\npattern = "${host}"\ncustom_domain = true\n`;
}

/** Reads the one top-level string assignment of a key. Anything unusual, such
 * as a second value under [env.*], is left for the owner to edit by hand. */
function readSetting(text, key, path, optional = false) {
  const lines = text.match(new RegExp(`^[ \\t]*${key}[ \\t]*=.*$`, "gm")) ?? [];
  if (lines.length === 0 && optional) return undefined;
  const value = lines.length === 1 && lines[0].match(/=[ \t]*"([^"\\]*)"[ \t]*(?:#.*)?$/);
  if (!value) {
    throw new Error(`${path} must set ${key} exactly once, as a quoted string. Edit this file by hand.`);
  }
  return value[1];
}

function replaceSetting(text, key, value) {
  return text.replace(new RegExp(`^([ \\t]*${key}[ \\t]*=[ \\t]*)"[^"]*"`, "m"), (_, start) => `${start}"${value}"`);
}

function hostOf(url, key, path) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "https:" && !parsed.port) return parsed.hostname;
  } catch { /* reported below */ }
  throw new Error(`${path} must set ${key} to an https:// address. Edit this file by hand.`);
}

export function readExisting(text, path) {
  if (/^[ \t]*routes?[ \t]*=/m.test(text)) {
    throw new Error(`${path} uses an inline route setting. Edit this file by hand.`);
  }
  const legacy = (readSetting(text, "WAYMARK_LEGACY_HOSTS", path, true) ?? "")
    .split(",").map((host) => host.trim().toLowerCase()).filter(Boolean);
  return {
    name: readSetting(text, "name", path),
    accountId: readSetting(text, "account_id", path, true),
    databaseId: readSetting(text, "database_id", path),
    pagesHost: hostOf(readSetting(text, "PUBLIC_BASE_URL", path), "PUBLIC_BASE_URL", path),
    controlHost: hostOf(readSetting(text, "CONTROL_BASE_URL", path), "CONTROL_BASE_URL", path),
    legacy,
    routes: [...text.matchAll(/^[ \t]*pattern[ \t]*=[ \t]*"([^"]*)"/gm)].map((match) => match[1]),
  };
}

/** The hostnames that deploying this config claims. A route in any form other
 * than the one configure writes is an error, because Wrangler could take over a
 * hostname that nobody was shown. */
export function customDomains(text, path) {
  const unreadable = new Error(`${path} has a route that setup can't read, so it can't show you what a deploy would take over. It reads only [[routes]] with a quoted pattern and custom_domain = true. Change the route, or deploy this Worker yourself in a terminal.`);
  const routes = [];
  let route;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(#.*)?$/.test(line)) continue;
    if (/^[ \t]*\[\[[ \t]*routes[ \t]*\]\][ \t]*(#.*)?$/.test(line)) {
      routes.push(route = {});
      continue;
    }
    if (/^[ \t]*\[/.test(line)) route = undefined;
    if (route) {
      const setting = line.match(/^[ \t]*(pattern|custom_domain|zone_id|zone_name|enabled|previews_enabled)[ \t]*=[ \t]*("[^"\\]*"|true|false)[ \t]*(?:#.*)?$/);
      if (!setting) throw unreadable;
      route[setting[1]] = JSON.parse(setting[2]);
    } else if (/^[ \t]*\[*[ \t]*(["']?routes?["']?[ \t]*[\].=]|"[^"=]*\\)/.test(line)) {
      throw unreadable;
    }
  }
  return routes.map(({ pattern, custom_domain: isDomain }) => {
    if (isDomain !== true || typeof pattern !== "string") throw unreadable;
    try {
      checkHost("pattern", pattern);
    } catch {
      throw unreadable;
    }
    return pattern;
  });
}

/** Points one Worker's config at the new addresses. The old address keeps its
 * route and becomes a redirect, so links already shared still open. */
function changeAddresses(text, current, role, pagesHost, controlHost) {
  const host = role === "content" ? pagesHost : controlHost;
  const oldHost = role === "content" ? current.pagesHost : current.controlHost;
  let next = replaceSetting(text, "PUBLIC_BASE_URL", `https://${pagesHost}`);
  next = replaceSetting(next, "CONTROL_BASE_URL", `https://${controlHost}`);

  const redirects = [...new Set([...current.legacy, oldHost])].filter((entry) => entry !== host);
  if (/^[ \t]*WAYMARK_LEGACY_HOSTS[ \t]*=/m.test(next)) {
    next = replaceSetting(next, "WAYMARK_LEGACY_HOSTS", redirects.join(","));
  } else if (redirects.length > 0) {
    next = next.replace(/^[ \t]*CONTROL_BASE_URL[ \t]*=.*$/m, (line) => `${line}\nWAYMARK_LEGACY_HOSTS = "${redirects.join(",")}"`);
  }
  if (redirects.some(isWorkersDev) || isWorkersDev(host)) {
    if (/^[ \t]*workers_dev[ \t]*=[ \t]*false/m.test(next)) {
      next = next.replace(/^([ \t]*workers_dev[ \t]*=[ \t]*)false/m, "$1true");
    } else if (!/^[ \t]*workers_dev[ \t]*=/m.test(next)) {
      // Wrangler turns workers.dev off by default once a config has routes.
      next = next.replace(/^[ \t]*name[ \t]*=.*$/m, (line) => `${line}\nworkers_dev = true`);
    }
  }
  if (!isWorkersDev(host) && !current.routes.includes(host)) {
    next = `${next.trimEnd()}\n${routeBlock(host)}`;
  }
  return { text: next, redirects: redirects.map((from) => ({ from: `https://${from}`, to: `https://${host}` })) };
}

function lineChanges(before, after) {
  const count = (lines) => lines.reduce((map, line) => map.set(line, (map.get(line) ?? 0) + 1), new Map());
  const only = (lines, other) => {
    const remaining = count(other);
    return lines.filter((line) => {
      const left = remaining.get(line) ?? 0;
      if (left > 0) remaining.set(line, left - 1);
      return left === 0 && line.trim() !== "";
    });
  };
  const [old, fresh] = [before.split("\n"), after.split("\n")];
  return { removed: only(old, fresh), added: only(fresh, old) };
}

async function fileState(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

/** The two addresses of a new instance. The subdomain isn't needed when both
 * are the owner's own hostnames. */
export function newHosts({ subdomain, "pages-host": ownPages, "control-host": ownControl }) {
  if ((ownPages === undefined) !== (ownControl === undefined)) {
    throw new Error("A new instance needs both --pages-host and --control-host, or neither.");
  }
  if (subdomain !== undefined && !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(subdomain)) {
    throw new Error("Subdomain must be one lowercase DNS label, 1-63 letters/digits/hyphens, with no leading or trailing hyphen.");
  }
  const freePages = `waymark-content.${subdomain}.workers.dev`;
  const freeControl = `waymark-control.${subdomain}.workers.dev`;
  const pagesHost = ownPages ?? freePages;
  const controlHost = ownControl ?? freeControl;
  checkDistinct(pagesHost, controlHost);
  for (const [host, free] of [[pagesHost, freePages], [controlHost, freeControl]]) {
    if (isWorkersDev(host) && host !== free) throw new Error(`The free address for this Worker is ${free}.`);
  }
  return { pagesHost, controlHost };
}

/** Fills in both templates. An existing config is an error, unless force
 * replaces it or keep leaves it exactly as it is. */
export async function planFiles({ databaseId, accountId, pagesHost, controlHost }, outputDir, { force = false, keep = false } = {}) {
  return Promise.all(roles.map(async (role) => {
    const path = resolve(outputDir, `wrangler.${role}.toml`);
    const state = await fileState(path);
    if (state && keep) {
      const before = await readFile(path, "utf8");
      return { role, path, before, after: before };
    }
    if (state && (!force || !state.isFile())) {
      throw new Error(`Refusing to overwrite ${path}. To change only its addresses, pass --pages-host and --control-host without --subdomain or --database-id. Use --force only to replace regular files intentionally.`);
    }
    const template = await readFile(resolve(workersDir, `wrangler.${role}.example.toml`), "utf8");
    const host = role === "content" ? pagesHost : controlHost;
    let text = template.replaceAll("__D1_DATABASE_ID__", databaseId);
    text = replaceSetting(text, "PUBLIC_BASE_URL", `https://${pagesHost}`);
    text = replaceSetting(text, "CONTROL_BASE_URL", `https://${controlHost}`);
    if (/__[A-Z0-9_]+__/.test(text)) throw new Error(`Unresolved placeholder in ${role} template.`);
    if (accountId) text = text.replace(/^name[ \t]*=.*$/m, (line) => `${line}\naccount_id = "${accountId}"`);
    if (!isWorkersDev(host)) text = `${text.trimEnd()}\n${routeBlock(host)}`;
    return { role, path, before: state ? await readFile(path, "utf8") : undefined, after: text };
  }));
}

async function planNew(values, outputDir) {
  let { subdomain } = values;
  let databaseId = values["database-id"];
  if (subdomain === undefined || databaseId === undefined) {
    if (values.json || !stdin.isTTY || !stdout.isTTY) {
      throw new Error("Non-interactive setup requires --subdomain and --database-id.");
    }
    const prompt = createInterface({ input: stdin, output: stdout });
    try {
      subdomain ??= await prompt.question("Account workers.dev subdomain label: ");
      databaseId ??= await prompt.question("D1 database ID: ");
    } finally {
      prompt.close();
    }
  }
  const { pagesHost, controlHost } = newHosts({ ...values, subdomain });
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(databaseId)) {
    throw new Error("Database ID must be a UUID, not a database name.");
  }
  const accountId = values["account-id"];
  if (accountId !== undefined && !/^[0-9a-f]{32}$/.test(accountId)) {
    throw new Error("Account ID must be 32 lowercase letters and digits. npx wrangler whoami lists yours.");
  }
  const files = await planFiles({ databaseId, accountId, pagesHost, controlHost }, outputDir, { force: values.force });
  return { mode: "create", pagesHost, controlHost, redirects: [], files };
}

async function planChange(values, outputDir) {
  if (values.force) throw new Error("--force is only for replacing configs with --subdomain and --database-id.");
  const files = await Promise.all(roles.map(async (role) => {
    const path = resolve(outputDir, `wrangler.${role}.toml`);
    const state = await fileState(path);
    if (!state) throw new Error(`${path} does not exist. For a new instance, also pass --subdomain and --database-id.`);
    if (!state.isFile()) throw new Error(`Refusing to change ${path} because it is not a regular file.`);
    const before = await readFile(path, "utf8");
    return { role, path, before, current: readExisting(before, path) };
  }));
  const [control, content] = files.map((file) => file.current);
  checkMatching(control, content);
  const pagesHost = values["pages-host"] ?? control.pagesHost;
  const controlHost = values["control-host"] ?? control.controlHost;
  checkDistinct(pagesHost, controlHost);
  for (const [host, own, other] of [[pagesHost, content, control], [controlHost, control, content]]) {
    const otherHost = other === control ? control.controlHost : content.pagesHost;
    if ([otherHost, ...other.legacy, ...other.routes].includes(host)) {
      throw new Error(`${host} already belongs to the other Worker. Choose a hostname that has not been used for it.`);
    }
    const label = host.slice(0, -".workers.dev".length).split(".");
    if (isWorkersDev(host) && (label.length !== 2 || label[0] !== own.name)) {
      throw new Error(`A free address for this Worker starts with ${own.name}. and ends with your account's workers.dev subdomain.`);
    }
  }

  const redirects = [];
  for (const file of files) {
    const hostUnchanged = pagesHost === control.pagesHost && controlHost === control.controlHost;
    if (hostUnchanged) {
      file.after = file.before;
      continue;
    }
    const changed = changeAddresses(file.before, file.current, file.role, pagesHost, controlHost);
    file.after = changed.text;
    redirects.push(...changed.redirects);
  }
  return { mode: "change", pagesHost, controlHost, redirects, files };
}

export async function writeFiles(files, outputDir) {
  await mkdir(outputDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const suffix = `${stamp}-${randomUUID().slice(0, 8)}`;
  const changed = files.filter((file) => file.before !== file.after);
  for (const file of changed) {
    if (file.before === undefined) continue;
    file.backup = `${file.path}.backup-${suffix}`;
    await writeFile(file.backup, file.before, { flag: "wx", mode: 0o600 });
  }
  for (const file of changed) {
    if (file.before === undefined) {
      await writeFile(file.path, file.after, { flag: "wx" });
      continue;
    }
    const staged = `${file.path}.${randomUUID()}.tmp`;
    try {
      await writeFile(staged, file.after, { flag: "wx" });
      await rename(staged, file.path);
    } finally {
      await unlink(staged).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
  }
}

function report(plan, dryRun) {
  const files = plan.files.map((file) => ({
    role: file.role,
    path: file.path,
    changed: file.before !== file.after,
    backup: file.backup ?? null,
    ...lineChanges(file.before ?? "", file.after),
  }));
  const changed = files.some((file) => file.changed);
  const loginAgain = plan.mode === "change" && plan.files[0].current.controlHost !== plan.controlHost;
  const ownerSteps = loginAgain ? ["npm run owner-link"] : [];
  return {
    ok: true,
    mode: plan.mode,
    dry_run: dryRun,
    changed,
    pages_url: `https://${plan.pagesHost}`,
    control_url: `https://${plan.controlHost}`,
    redirects: plan.redirects,
    warnings: loginAgain
      ? [`Passkeys stop working when the control address changes. After you deploy, run npm run owner-link to sign in, then add a new passkey at https://${plan.controlHost}/admin/passkeys.`]
      : [],
    files,
    next: changed
      ? [...nextCommands[plan.mode], ...ownerSteps, ...(plan.mode === "create" || loginAgain ? [`waymark login --server https://${plan.pagesHost}`] : [])]
      : [],
  };
}

function printReport(result) {
  const line = (text = "") => stdout.write(`${text}\n`);
  if (!result.changed) {
    line("Nothing to change. The configs already use these addresses.");
  }
  for (const file of result.files.filter((entry) => entry.changed)) {
    line(`${result.dry_run ? "Would write" : "Wrote"} ${file.path}`);
    if (file.backup) line(`  Backup: ${file.backup}`);
    if (result.dry_run || result.mode === "change") {
      for (const text of file.removed) line(`  - ${text}`);
      for (const text of file.added) line(`  + ${text}`);
    }
  }
  line(`Pages:   ${result.pages_url}`);
  line(`Control: ${result.control_url}`);
  for (const { from, to } of result.redirects) line(`Redirect: ${from} -> ${to}`);
  for (const warning of result.warnings) line(`Warning: ${warning}`);
  if (result.next.length > 0) {
    line(result.dry_run ? "Nothing was written. After running this for real, the next steps are:" : "Review both configs, then run:");
    result.next.forEach((command, index) => line(`  ${index + 1}. ${command}`));
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      subdomain: { type: "string" },
      "database-id": { type: "string" },
      "pages-host": { type: "string" },
      "control-host": { type: "string" },
      "account-id": { type: "string" },
      "output-dir": { type: "string" },
      force: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
    allowPositionals: false,
  });
  if (values.help) {
    stdout.write(usage);
    return;
  }
  if (values["output-dir"] !== undefined && !values["output-dir"].trim()) {
    throw new Error("Output directory must not be empty.");
  }
  for (const flag of ["pages-host", "control-host"]) {
    if (values[flag] !== undefined) checkHost(`--${flag}`, values[flag]);
  }
  const outputDir = values["output-dir"] === undefined ? workersDir : resolve(values["output-dir"]);
  const isChange = (values["pages-host"] !== undefined || values["control-host"] !== undefined) &&
    values.subdomain === undefined && values["database-id"] === undefined;
  const plan = isChange ? await planChange(values, outputDir) : await planNew(values, outputDir);
  if (!values["dry-run"]) await writeFiles(plan.files, outputDir);
  const result = report(plan, values["dry-run"]);
  if (values.json) stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else printReport(result);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    if (process.argv.includes("--json")) {
      stdout.write(`${JSON.stringify({ ok: false, error: error.message }, null, 2)}\n`);
    } else {
      console.error(`Configure failed: ${error.message}`);
    }
    process.exitCode = 1;
  });
}
