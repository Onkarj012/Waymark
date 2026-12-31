// Takes a Cloudflare account to a working, signed-in Waymark. Every run looks at
// what is really there and does only what is missing, so a failed run is
// continued by running it again. Nothing here reads Wrangler's credentials:
// Wrangler makes every Cloudflare call.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants, realpathSync } from "node:fs";
import { access, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { stderr, stdin, stdout } from "node:process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs, stripVTControlCharacters } from "node:util";
import { checkHost, checkMatching, customDomains, isWorkersDev, newHosts, planFiles, readExisting, writeFiles } from "./configure.mjs";
import { createOwnerLink, hasScreen, openBrowser, wranglerCommand, wranglerPath } from "./owner-link.mjs";

const workersDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const configPath = (role) => join(workersDir, `wrangler.${role}.toml`);
// Commands about the account still name a config, so that Wrangler doesn't pick
// up an unrelated one, and its account, from a parent folder.
const template = join(workersDir, "wrangler.control.example.toml");
const roles = ["control", "content"];
const databaseName = "waymark";
const keyName = "WAYMARK_ADMIN_PASSCODE";
const usage = `Usage: npm run setup -- [options]

Creates a Waymark instance on Cloudflare, or continues one that is unfinished.
It shows what it will do and asks once.

  --subdomain <label>    Your account's workers.dev label
  --pages-host <host>    Your own hostname for public pages
  --control-host <host>  Your own hostname for the API and sign-in
  --account <id>         The Cloudflare account to use, if you have several
  --yes                  Don't ask before creating things
  --use-existing         Use a database, Worker or hostname that already exists.
                         Setup names each one first. --yes doesn't cover this
  --no-login             Don't connect this computer at the end
  --dry-run              Show the plan and change nothing
  --json                 Print one JSON object and never ask
  --help                 Show this help
`;

/** A failure the owner can act on: what happened, and the one command to run next. */
class SetupError extends Error {
  constructor(message, next) {
    super(message);
    this.next = next;
  }
}

class Stopped extends SetupError {
  constructor() {
    super("Stopped. What was finished is kept.", again());
  }
}

let values = {};
let interactive = false;
const children = new Set();
let stopping = false;
// What the final report says, whether setup worked or not.
const result = { changed: false, plan: [], exists: [] };

const say = (text = "") => (values.json ? stderr : stdout).write(`${text}\n`);

/** This command again, with the same choices. */
function again(change = {}) {
  const flags = Object.entries({ ...values, json: false, "dry-run": false, ...change })
    .filter(([, value]) => value)
    .map(([name, value]) => (value === true ? `--${name}` : `--${name} ${value}`));
  return ["npm run setup", ...flags.length > 0 ? ["--", ...flags] : []].join(" ");
}

/** The same, but showing the new plan and asking about it again. */
const freshStart = () => again({ yes: undefined, "use-existing": undefined });

function run(command, args, { input, inherit = false, env = {}, shell = false } = {}) {
  if (stopping) throw new Stopped();
  return new Promise((done, fail) => {
    const child = spawn(command, args, {
      cwd: workersDir,
      env: { ...process.env, ...env },
      shell,
      stdio: inherit ? "inherit" : [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    children.add(child);
    let out = "";
    let all = "";
    child.stdout?.setEncoding("utf8").on("data", (data) => { out += data; all += data; });
    child.stderr?.setEncoding("utf8").on("data", (data) => { all += data; });
    child.stdin?.on("error", () => {}); // The child's exit code reports this.
    child.stdin?.end(input);
    child.on("error", (error) => { children.delete(child); fail(error); });
    child.on("close", (code) => {
      children.delete(child);
      if (stopping) return fail(new Stopped());
      const text = stripVTControlCharacters(all).split("\n")
        .filter((line) => line.trim() && !line.includes("Logs were written to")).join("\n").trim();
      done({ ok: code === 0, out, text });
    });
  });
}

function wrangler(args, { env, ...options } = {}) {
  const command = wranglerCommand(args, env);
  return run(process.execPath, command.args, { ...options, env: command.env });
}

function failure(what, text) {
  return new SetupError(text ? `Could not ${what}.\n\n${text}` : `Could not ${what}.`, again());
}

async function must(what, args, options) {
  const outcome = await wrangler(args, options);
  if (!outcome.ok) throw failure(what, outcome.text);
  return outcome;
}

function parseJson(what, { out, text }) {
  try {
    return JSON.parse(out);
  } catch {
    throw failure(what, `Wrangler's answer was not JSON:\n${text}`);
  }
}

function ask(question) {
  const prompt = createInterface({ input: stdin, output: stdout });
  return new Promise((done, fail) => {
    prompt.on("SIGINT", () => fail(new Stopped()));
    prompt.on("close", () => fail(new Stopped()));
    prompt.question(question, (answer) => done(answer.trim()));
  }).finally(() => prompt.close());
}

function checkNode() {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 19)) {
    throw new SetupError(`Waymark needs Node.js 22.19 or newer. This is ${process.versions.node}. Install Node.js 24 from https://nodejs.org, then run this again.`, again());
  }
}

async function installDependencies() {
  try {
    wranglerPath();
    return;
  } catch { /* not installed yet */ }
  if (values["dry-run"]) throw new SetupError("The dependencies aren't installed yet.", "npm ci");
  say("Installing dependencies...");
  const outcome = await run("npm", ["ci"], { shell: process.platform === "win32" });
  if (!outcome.ok) throw new SetupError(`Could not install the dependencies.\n\n${outcome.text}`, "npm ci");
}

/** The accounts this computer is signed in to, after signing in if needed. */
async function signIn() {
  const what = "check the Cloudflare sign-in";
  for (let tried = false; ; tried = true) {
    const outcome = await wrangler(["whoami", "--json", "-c", template]);
    if (outcome.ok) return parseJson(what, outcome).accounts;
    if (!/"loggedIn":\s*false|Not logged in/.test(outcome.text)) throw failure(what, outcome.text);
    if (tried || !interactive || values["dry-run"]) {
      throw new SetupError("This computer isn't signed in to Cloudflare. The owner signs in, in a browser.", "npx wrangler login");
    }
    say("Sign in to Cloudflare in the browser window that opens.");
    await wrangler(["login", "-c", template], { inherit: true });
  }
}

async function chooseAccount(accounts, configured) {
  const wanted = values.account ?? configured ?? process.env.CLOUDFLARE_ACCOUNT_ID;
  if (configured && wanted !== configured) {
    throw new SetupError(`The configs in ${workersDir} belong to account ${configured}, not ${wanted}.`, again({ account: configured }));
  }
  if (wanted) {
    const account = accounts.find(({ id }) => id === wanted);
    if (!account) throw new SetupError(`This Cloudflare sign-in can't use account ${wanted}.`, "npx wrangler login");
    return account;
  }
  if (accounts.length === 0) throw new SetupError("This Cloudflare sign-in has no accounts.", "npx wrangler login");
  if (accounts.length === 1) return accounts[0];
  if (!interactive) {
    const list = accounts.map(({ id, name }) => `  ${id}  ${name}`).join("\n");
    throw new SetupError(`There are several accounts, so --account is missing. Ask the owner which one:\n${list}`, again({ account: "<id>" }));
  }
  accounts.forEach(({ id, name }, index) => say(`  ${index + 1}. ${name} (${id})`));
  const account = accounts[Number(await ask("Which account? Type its number: ")) - 1];
  if (!account) throw new SetupError("That number isn't in the list. Nothing was changed.", again());
  return account;
}

async function readConfigs() {
  const configs = {};
  for (const role of roles) {
    try {
      const text = await readFile(configPath(role), "utf8");
      configs[role] = { ...readExisting(text, configPath(role)), text };
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  if (configs.control && configs.content) checkMatching(configs.control, configs.content);
  return configs;
}

async function listDatabases() {
  const what = "list the databases";
  return parseJson(what, await must(what, ["d1", "list", "--json", "-c", template]));
}

/** Whether a Worker exists, and has a signing key. */
async function findWorker(name) {
  const what = `check for a Worker named ${name}`;
  const secrets = await wrangler(["secret", "list", "--name", name, "-c", template]);
  if (secrets.ok) return { name, exists: true, hasKey: parseJson(what, secrets).some((secret) => secret.name === keyName) };
  if (secrets.text.includes(`Worker "${name}" not found`)) return { name, exists: false, hasKey: false };
  throw failure(what, secrets.text);
}

/** What a Worker is, judged by what its live version is connected to. */
async function inspectWorker(name) {
  const what = `check for a Worker named ${name}`;
  const target = ["--name", name, "-c", template];
  const found = await findWorker(name);
  if (!found.exists) return found;
  const status = await wrangler(["deployments", "status", "--json", ...target]);
  let bindings = [];
  let version;
  if (status.ok) {
    version = parseJson(what, status).versions[0].version_id;
    bindings = parseJson(what, await must(what, ["versions", "view", version, "--json", ...target])).resources.bindings;
  } else if (!status.text.includes("has no deployments")) {
    throw failure(what, status.text);
  }
  const text = (key) => bindings.find((binding) => binding.type === "plain_text" && binding.name === key)?.text;
  const database = bindings.find((binding) => binding.type === "d1" && binding.name === "DB");
  return {
    ...found,
    version,
    databaseId: database?.id ?? database?.database_id,
    publicUrl: text("PUBLIC_BASE_URL"),
    controlUrl: text("CONTROL_BASE_URL"),
    // Storing the key creates an empty Worker, which stays if the deploy fails.
    onlyKey: found.hasKey && bindings.every((binding) => binding.name === keyName),
  };
}

async function query(sql, role) {
  const what = "read the database";
  const args = ["d1", "execute", "DB", "--remote", "--yes", "--json", "-c", configPath(role), "--command", sql];
  return parseJson(what, await must(what, args))[0].results;
}

async function countRows(role) {
  const tables = new Set((await query("SELECT name FROM sqlite_master WHERE type = 'table'", role)).map((row) => row.name));
  const count = (table) => (tables.has(table) ? `(SELECT COUNT(*) FROM ${table})` : "0");
  const [rows] = await query(`SELECT ${count("d1_migrations")} AS migrations, ${count("api_tokens")} AS computers, ${count("passkeys")} AS passkeys, ${count("pages")} AS pages, ${count("assets")} AS assets`, role);
  return rows;
}

/** Says what is wrong with the two addresses, or nothing if they work. */
async function addressProblem({ pagesHost, controlHost }) {
  for (const [host, path, status] of [[controlHost, "/healthz", 200], [pagesHost, "/healthz", 200], [pagesHost, "/api/pages", 421]]) {
    const url = `https://${host}${path}`;
    try {
      const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
      const body = await response.text();
      if (response.status !== status) return `${url} answered ${response.status} instead of ${status}.`;
      if (status === 200 && body !== "ok") return `${url} isn't answering as Waymark.`;
    } catch (error) {
      return `${url} isn't answering (${error.cause?.code ?? error.name}).`;
    }
  }
}

async function waitForAddresses(hosts) {
  say("Waiting for both addresses to answer. This can take a few minutes...");
  const deadline = Date.now() + 180_000;
  for (;;) {
    const problem = await addressProblem(hosts);
    if (stopping) throw new Stopped();
    if (!problem) return;
    if (Date.now() > deadline) {
      throw new SetupError(`Both Workers are deployed, but ${problem} New addresses can take a few minutes. Wait, then run setup again.`, again());
    }
    await new Promise((done) => setTimeout(done, 2000));
  }
}

async function chooseHosts(configs, account) {
  const current = configs.control ?? configs.content;
  const { subdomain } = values;
  if (current) {
    const free = (role) => (subdomain ? `waymark-${role}.${subdomain}.workers.dev` : undefined);
    const pagesHost = values["pages-host"] ?? free("content") ?? current.pagesHost;
    const controlHost = values["control-host"] ?? free("control") ?? current.controlHost;
    if (pagesHost !== current.pagesHost || controlHost !== current.controlHost) {
      throw new SetupError(
        `The configs already use https://${current.pagesHost} and https://${current.controlHost}. Setup doesn't change them. To move the instance, see docs/domains.md.`,
        `npm run configure -- --pages-host ${pagesHost} --control-host ${controlHost} --dry-run`,
      );
    }
    return { pagesHost, controlHost };
  }
  if (subdomain === undefined && values["pages-host"] === undefined && values["control-host"] === undefined) {
    const where = `https://dash.cloudflare.com/${account.id}/workers/subdomain`;
    if (!interactive) {
      throw new SetupError(`--subdomain is missing. Ask the owner for the account's workers.dev subdomain. It is shown at ${where}`, again({ subdomain: "<label>" }));
    }
    say(`\nWaymark's free addresses end in your account's workers.dev subdomain.\nFind it, or choose one, at ${where}`);
    values.subdomain = (await ask("Your subdomain, such as my-account.workers.dev: ")).replace(/\.workers\.dev$/, "");
  }
  return newHosts(values);
}

/** Everything the plan is based on, read fresh. Two equal looks mean one plan. */
async function look() {
  const configs = await readConfigs();
  const config = configs.control ?? configs.content;
  const names = Object.fromEntries(roles.map((role) => [role, configs[role]?.name ?? `waymark-${role}`]));
  const databases = await listDatabases();
  const [control, content] = await Promise.all(roles.map((role) => inspectWorker(names[role])));
  const found = databases.find((entry) => (config ? entry.uuid === config.databaseId : entry.name === databaseName));
  const database = found && { uuid: found.uuid, name: found.name, created_at: found.created_at };
  const rows = database && config ? await countRows(configs.control ? "control" : "content") : { migrations: 0 };
  return { configs, names, database, control, content, rows };
}

/** Works out what is missing, and which existing things need the owner's yes. */
async function makePlan(account) {
  const state = await look();
  const { configs, names, database, control, content, rows } = state;
  const config = configs.control ?? configs.content;
  const live = [content, control].find((worker) => worker.publicUrl && (!config || worker.databaseId !== config.databaseId));
  if (live) {
    throw new SetupError(
      `This account already runs Waymark at ${live.publicUrl}, and ${config ? `the configs in ${workersDir} are for another instance` : `its config files aren't in ${workersDir}`}. Nothing was changed. To connect this computer to it, run the command below. To manage it from here, copy wrangler.control.toml and wrangler.content.toml from the folder it was deployed from.`,
      `waymark login ${new URL(live.publicUrl).host}`,
    );
  }
  if (config && !database) {
    throw new SetupError(`The configs in ${workersDir} use database ${config.databaseId}, which isn't in ${account.name}. Nothing was changed. If the instance is in another account, sign in to that one.`, "npx wrangler login");
  }

  const hosts = await chooseHosts(configs, account);
  const ours = (worker) => worker.exists && config !== undefined && worker.databaseId === config.databaseId;
  // Ours, but deployed before its config got the addresses it has now.
  const moved = (worker) => ours(worker) &&
    (worker.publicUrl !== `https://${hosts.pagesHost}` || worker.controlUrl !== `https://${hosts.controlHost}`);
  const files = (await readdir(join(workersDir, "migrations"))).filter((name) => name.endsWith(".sql"));
  const updated = rows.migrations >= files.length;
  // Before anyone uses the instance, a rerun deploys both Workers again. A failed
  // deploy can leave live code without its schedule or address, and nothing
  // Wrangler shows would tell.
  const inUse = Boolean(rows.computers || rows.passkeys || rows.pages || rows.assets);
  const needsDeploy = (worker) => !inUse || !ours(worker) || moved(worker);
  const plan = {
    state, hosts, names, config, database,
    missingConfigs: roles.filter((role) => !configs[role]),
    migrate: !updated, key: !control.hasKey, control: needsDeploy(control), content: needsDeploy(content),
  };

  if (database) result.exists.push(`database ${database.name} (${database.uuid})`);
  for (const role of roles) if (configs[role]) result.exists.push(configPath(role));
  for (const worker of [control, content]) if (worker.exists) result.exists.push(`Worker ${worker.name}`);
  if (control.hasKey) result.exists.push("the signing key");

  if ((moved(control) || moved(content)) && inUse) {
    throw new SetupError("This instance is already set up, but its configs have addresses that aren't deployed yet. Setup changed nothing. docs/domains.md explains moving an instance.", "npm run deploy:control && npm run deploy:content");
  }
  if (config && plan.missingConfigs.length + plan.key + plan.control + plan.content === 0) {
    const problem = await addressProblem(hosts);
    if (problem) {
      throw new SetupError(`This instance is already set up, but ${problem} Setup changed nothing. See docs/troubleshooting.md. If you need to deploy again, run npm run deploy:control and npm run deploy:content.`, "waymark doctor");
    }
    plan.done = updated ? "" : " This folder has database updates that it doesn't have yet. To upgrade it, follow docs/operations.md#upgrade.";
    return plan;
  }

  const steps = result.plan;
  if (!database) steps.push(`Create a D1 database named ${databaseName}`);
  if (plan.missingConfigs.length > 0) steps.push(`Write ${plan.missingConfigs.map((role) => `wrangler.${role}.toml`).join(" and ")} in ${workersDir}`);
  if (plan.migrate) steps.push("Create or update Waymark's tables in the database");
  if (plan.key) steps.push(`Create a random signing key and store it in ${names.control}`);
  if (plan.control) steps.push(`Deploy the Worker ${names.control} to https://${hosts.controlHost}`);
  if (plan.content) steps.push(`Deploy the Worker ${names.content} to https://${hosts.pagesHost}`);
  // A config can hold more than its own address, such as redirects from old ones.
  const domainsOf = (role, host) => {
    if (!plan[role]) return [];
    return configs[role] ? customDomains(configs[role].text, configPath(role)) : [host].filter((name) => !isWorkersDev(name));
  };
  plan.domains = { control: domainsOf("control", hosts.controlHost), content: domainsOf("content", hosts.pagesHost) };
  const claimed = [...plan.domains.control, ...plan.domains.content];
  if (claimed.length > 0) steps.push(`Point these hostnames at the Workers, with DNS records and certificates: ${claimed.join(", ")}`);

  const needsYes = [];
  if (database && !config) {
    needsYes.push(`A database named ${databaseName} exists (${database.uuid}, created ${database.created_at ?? "at an unknown time"}). Setup would add Waymark's tables to it and use it.`);
  }
  for (const worker of [control, content]) {
    if (worker.exists && !ours(worker) && !(config && worker.onlyKey)) {
      needsYes.push(`A Worker named ${worker.name} exists and isn't connected to this instance's database. Setup would replace its code.`);
    }
  }
  // Without a terminal, Wrangler takes over a hostname that is in use. With
  // one, it names the current user of the hostname and asks.
  plan.wranglerAsks = claimed.length > 0 && interactive;
  if (claimed.length > 0 && !interactive) {
    needsYes.push(`Without a terminal, Cloudflare replaces any DNS record or Worker already on these hostnames, and setup can't check for one: ${claimed.join(", ")}. Make sure nothing else uses them.`);
  }
  plan.needsYes = needsYes;
  return plan;
}

function showPlan(plan, account) {
  say(`\nCloudflare account: ${account.name} (${account.id})`);
  say(`Pages address:      https://${plan.hosts.pagesHost}`);
  say(`Control address:    https://${plan.hosts.controlHost}`);
  if (result.exists.length > 0) say(`\nAlready there:\n${result.exists.map((item) => `  - ${item}`).join("\n")}`);
  if (result.plan.length > 0) say(`\nSetup will:\n${result.plan.map((step, index) => `  ${index + 1}. ${step}`).join("\n")}`);
  if (plan.needsYes.length > 0) say(`\nThis needs a clear yes:\n${plan.needsYes.map((item) => `  - ${item}`).join("\n")}`);
  say();
}

async function getPermission(plan) {
  const missing = {};
  if (plan.needsYes.length > 0 && !values["use-existing"]) missing["use-existing"] = true;
  if (result.plan.length > 0 && !values.yes) missing.yes = true;
  if (Object.keys(missing).length === 0) return;
  if (!interactive) {
    const flags = Object.keys(missing).map((flag) => `--${flag}`).join(" and ");
    const why = missing["use-existing"] ? ` The owner has to agree to this first:\n${plan.needsYes.map((item) => `  - ${item}`).join("\n")}` : " Show the owner the plan first.";
    throw new SetupError(`Nothing was changed, because ${flags} is missing.${why}`, again(missing));
  }
  const agreed = missing["use-existing"]
    ? (await ask("Type yes to use what already exists and continue: ")) === "yes"
    : /^(y|yes)?$/i.test(await ask("Continue? [Y/n] "));
  if (!agreed) throw new SetupError("Nothing was changed.", again());
}

/** Stops if a config no longer describes the instance this run is about. */
async function checkConfigs(plan) {
  const { names, database, hosts } = plan;
  const configs = await readConfigs().catch(() => ({})); // Unreadable counts as changed.
  for (const role of roles) {
    const { name, accountId = result.account.id, databaseId, pagesHost, controlHost } = configs[role] ?? {};
    if (name !== names[role] || accountId !== result.account.id || databaseId !== database.uuid ||
      pagesHost !== hosts.pagesHost || controlHost !== hosts.controlHost ||
      (plan[role] && String(customDomains(configs[role].text, configPath(role))) !== String(plan.domains[role]))) {
      throw new SetupError(`The configs in ${workersDir} changed while setup ran, and at least one now describes another account, database, Worker or address. Setup stopped before using them. Check both files, then run setup again.`, freshStart());
    }
  }
}

async function deploy(role, plan) {
  await checkConfigs(plan);
  const name = plan.names[role];
  const directory = await mkdtemp(join(tmpdir(), "waymark-setup-"));
  try {
    const report = join(directory, "deploy.ndjson");
    say(`Deploying ${name}...`);
    await must(`deploy ${name}`, ["deploy", "-c", configPath(role)], {
      inherit: plan.wranglerAsks,
      env: {
        WRANGLER_OUTPUT_FILE_PATH: report,
        WRANGLER_CI_OVERRIDE_NAME: name, // It would replace the name in the config.
        ...plan.wranglerAsks && { CI: "false" }, // Any CI setting makes Wrangler answer its own question.
      },
    });
    const targets = (await readFile(report, "utf8").catch(() => "")).split("\n").filter(Boolean)
      .flatMap((line) => JSON.parse(line).targets ?? []);
    const host = role === "control" ? plan.hosts.controlHost : plan.hosts.pagesHost;
    const actual = targets.map((target) => target.match(/^https:\/\/([^/]+\.workers\.dev)$/)?.[1]).find(Boolean);
    if (isWorkersDev(host) && actual && actual !== host) {
      const subdomain = actual.split(".").at(-3);
      const fix = `npm run configure -- --subdomain ${subdomain} --database-id ${plan.database.uuid} --account-id ${result.account.id} --force`;
      throw new SetupError(`This account's subdomain is ${subdomain}.workers.dev, but the configs use https://${host}. The command below writes them again, keeps a backup, and continues.`, `${fix} && ${again({ subdomain: undefined })}`);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  result.exists.push(`Worker ${name}`);
}

async function build(plan) {
  if (!plan.database) {
    // Fail before creating a database that no config would point to.
    await access(workersDir, constants.W_OK).catch(() => { throw failure(`write to ${workersDir}`); });
    say("Creating the database...");
    result.changed = true;
    await must("create the database", ["d1", "create", databaseName, "-c", template]);
    plan.database = (await listDatabases()).find((entry) => entry.name === databaseName);
    if (!plan.database) throw failure("find the new database");
    result.exists.push(`database ${databaseName} (${plan.database.uuid})`);
  }
  result.changed = true;
  if (plan.missingConfigs.length > 0) {
    try {
      const files = await planFiles({ databaseId: plan.database.uuid, accountId: plan.config ? plan.config.accountId : result.account.id, ...plan.hosts }, workersDir, { keep: true });
      await writeFiles(files, workersDir);
    } catch (error) {
      throw new SetupError(`Could not write the configs. ${error.message}`, again({ "use-existing": !plan.config }));
    }
    for (const role of plan.missingConfigs) result.exists.push(configPath(role));
  }
  if (plan.migrate) {
    await checkConfigs(plan);
    say("Creating the tables...");
    await must("create the tables", ["d1", "migrations", "apply", "DB", "--remote", "-c", configPath("control")]);
  }
  if (plan.key) {
    await checkConfigs(plan);
    say("Storing a new signing key...");
    // Wrangler can't store a key only if there is none. One that appears in the
    // second or two between this look and the write would still be replaced.
    const now = await findWorker(plan.names.control);
    if (now.hasKey || now.exists !== plan.state.control.exists) {
      throw new SetupError(`The Worker ${now.name} or its signing key appeared or went away while setup ran. Setup didn't store a key.`, freshStart());
    }
    const key = randomBytes(48).toString("base64");
    const outcome = await wrangler(["secret", "put", keyName, "-c", configPath("control")], { input: key });
    if (!outcome.ok) throw failure("store the signing key", outcome.text.replaceAll(key, "[hidden]"));
    result.exists.push("the signing key");
  }
  if (plan.control || plan.content) {
    const embedded = await run(process.execPath, [join(workersDir, "scripts/embed-theme.mjs")]);
    if (!embedded.ok) throw failure("prepare the Workers", embedded.text);
  }
  if (plan.control) await deploy("control", plan);
  if (plan.content) await deploy("content", plan);
}

/** Connects this computer with the CLI, when it is installed. */
async function connect(login) {
  const later = (why) => say(`${why}\n  waymark ${login.join(" ")}`);
  if (values["no-login"]) return later("To connect this computer, run:");
  let status;
  try {
    status = await run("waymark", ["status"]);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return later("To publish from this computer, install the CLI as docs/join.md explains, then run:");
  }
  await ask("Press Enter when you have added the passkey, to connect this computer: ");
  const server = status.text.match(/^Server:\s+(https?:\S+)/m)?.[1];
  if (server && /^Credential:\s+device token/m.test(status.text) && server !== result.control_url) {
    const answer = await ask(`This computer is connected to ${server}. Move it to the new instance? [y/N] `);
    if (!/^y(es)?$/i.test(answer)) return later("Left as it is. To move it later, run:");
  }
  const outcome = await run("waymark", login, { inherit: true });
  if (!outcome.ok) later("This computer isn't connected yet. Try again with:");
}

async function finish(plan) {
  const login = ["login", plan.hosts.pagesHost];
  await checkConfigs(plan);
  const { passkeys } = await countRows("control");
  result.owner_steps = [...passkeys === 0 ? ["npm run owner-link"] : [], `waymark ${login.join(" ")}`];
  result.message = "Waymark is running.";
  say(`\nWaymark is running.\n  Pages:   ${result.pages_url}\n  Control: ${result.control_url}\n`);
  say(`Keep a copy of both wrangler.*.toml files. You need them to upgrade.\n`);
  if (!interactive) {
    say(`The owner finishes by running these in a terminal, from ${workersDir}:`);
    result.owner_steps.forEach((step, index) => say(`  ${index + 1}. ${step}`));
    return;
  }
  if (passkeys === 0) {
    const byHand = "npm run owner-link -- --print";
    if (!hasScreen()) {
      say(`Sign in with a one-time owner link and add a passkey. To print the link here, run:\n  ${byHand}\n`);
      return say(`Then connect a computer:\n  waymark ${login.join(" ")}`);
    }
    let link;
    try {
      link = createOwnerLink(configPath("control"));
    } catch (error) {
      await new Promise(setImmediate); // Lets a Ctrl-C that caused this be reported instead.
      throw new SetupError(`Waymark is running, but the owner link could not be made. ${error.message}`, "npm run owner-link");
    }
    if (!(await openBrowser(link))) {
      say(`The browser didn't open. To print a new owner link, run:\n  ${byHand}\n`);
      return say(`Then connect this computer:\n  waymark ${login.join(" ")}`);
    }
    say("Opened a one-time owner link in your browser. Press the button there within 10 minutes, then add a passkey.");
    say("If no page appeared, stop here with Ctrl-C and run: npm run owner-link\n");
  }
  await connect(login);
}

async function main() {
  ({ values } = parseArgs({
    options: {
      subdomain: { type: "string" },
      "pages-host": { type: "string" },
      "control-host": { type: "string" },
      account: { type: "string" },
      yes: { type: "boolean" },
      "use-existing": { type: "boolean" },
      "no-login": { type: "boolean" },
      "dry-run": { type: "boolean" },
      json: { type: "boolean" },
      help: { type: "boolean" },
    },
    allowPositionals: false,
  }));
  if (values.help) return void stdout.write(usage);
  // Wrangler answers its own questions with yes when CI is set, even in a terminal.
  interactive = Boolean(stdin.isTTY && stdout.isTTY && !values.json && !process.env.CI);
  checkNode();
  for (const flag of ["pages-host", "control-host"]) {
    if (values[flag] !== undefined) checkHost(`--${flag}`, values[flag]);
  }
  await installDependencies();
  const accounts = await signIn();
  const { control, content } = await readConfigs();
  const account = await chooseAccount(accounts, (control ?? content)?.accountId);
  result.account = { id: account.id, name: account.name };
  process.env.CLOUDFLARE_ACCOUNT_ID = account.id; // For every command started from here on.

  say(`Looking at what is already in ${account.name}...`);
  const plan = await makePlan(account);
  result.pages_url = `https://${plan.hosts.pagesHost}`;
  result.control_url = `https://${plan.hosts.controlHost}`;
  if (plan.done !== undefined) {
    result.message = `Waymark is already set up and working at ${result.pages_url}. Nothing was changed.${plan.done}`;
    result.owner_steps = [];
    return say(`${result.message}\nTo connect a computer, run:\n  waymark login ${plan.hosts.pagesHost}`);
  }
  if (plan.needsYes.length > 0) result.needs_yes = plan.needsYes;
  showPlan(plan, account);
  if (values["dry-run"]) {
    result.message = "This was a dry run. Nothing was changed.";
    return say(result.message);
  }
  await getPermission(plan);
  if (JSON.stringify(await look()) !== JSON.stringify(plan.state)) {
    throw new SetupError("The account or the configs changed while setup waited. Setup changed nothing. Run it again to see the new plan.", freshStart());
  }
  if (result.plan.length > 0) await build(plan);
  await waitForAddresses(plan.hosts);
  await finish(plan);
}

function printJson(more) {
  stdout.write(`${JSON.stringify({ ...more, dry_run: Boolean(values["dry-run"]), ...result }, null, 2)}\n`);
}

function reportFailure(error) {
  const next = error.next ?? again();
  process.exitCode = error instanceof Stopped ? 130 : 1;
  if (values.json || process.argv.includes("--json")) return printJson({ ok: false, error: error.message, next });
  console.error(`\n${error instanceof Stopped ? "" : "Setup failed: "}${error.message}`);
  if (result.changed && result.exists.length > 0) console.error(`\nAlready there:\n${result.exists.map((item) => `  - ${item}`).join("\n")}`);
  console.error(`\nNext, run:\n  ${next}`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      stopping = true;
      // A running command is told to stop, and its end stops setup.
      for (const child of children) child.kill(signal);
      if (children.size > 0) return;
      reportFailure(new Stopped());
      process.exit();
    });
  }
  main().then(() => { if (values.json && !values.help) printJson({ ok: true, next: result.owner_steps?.[0] ?? null }); }, reportFailure);
}
