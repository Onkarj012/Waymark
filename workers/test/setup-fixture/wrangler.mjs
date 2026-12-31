// Stands in for Wrangler in setup.test.ts. It keeps a pretend Cloudflare in
// cloud.json, records every call, and never uses the network. Its output copies
// the parts of Wrangler 4.177 that setup reads.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";

const root = process.env.SETUP_TEST_ROOT;
const file = join(root, "cloud.json");
const cloud = JSON.parse(readFileSync(file, "utf8"));
const save = () => writeFileSync(file, JSON.stringify(cloud, null, 2));
const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const print = (value) => console.log(typeof value === "string" ? value : JSON.stringify(value, null, 2));
const fail = (message) => {
  console.error(`\n\u001b[31m✘ \u001b[41;31m[\u001b[41;97mERROR\u001b[41;31m]\u001b[0m \u001b[1m${message}\u001b[0m\n`);
  process.exit(1);
};

// Wrangler loads these from the current folder. A value that is already set wins,
// but an empty one doesn't.
for (const entry of [".env", ".env.local"]) {
  if (!existsSync(entry)) continue;
  for (const [key, value] of Object.entries(parseEnv(readFileSync(entry, "utf8")))) process.env[key] ||= value;
}
const flagEnvironment = args.find((arg) => arg.startsWith("--env="))?.slice(6);
const environment = flagEnvironment ?? process.env.CLOUDFLARE_ENV;

const configPath = option("-c");
const config = configPath ? readFileSync(configPath, "utf8") : "";
const setting = (key) => config.match(new RegExp(`^${key} = "([^"]*)"`, "m"))?.[1];
const account = setting("account_id") ?? process.env.CLOUDFLARE_ACCOUNT_ID;

const words = args.slice(0, args.findIndex((arg) => arg.startsWith("-")) >>> 0);
const configName = environment ? `${setting("name")}-${environment}` : setting("name");
const deployName = process.env.WRANGLER_CI_OVERRIDE_NAME ?? configName;
const step = words[0] === "deploy" ? `deploy ${deployName}`
  : words[0] === "d1" ? words.slice(0, words[1] === "migrations" ? 3 : 2).join(" ")
  : words.slice(0, 2).join(" ");
appendFileSync(join(root, "calls.ndjson"), `${JSON.stringify({ step, args, account, ci: process.env.CI })}\n`);
const elsewhere = ["CLOUDFLARE_API_BASE_URL", "CF_API_BASE_URL", "WRANGLER_API_ENVIRONMENT", "CLOUDFLARE_COMPLIANCE_REGION",
  "WRANGLER_AUTH_DOMAIN", "WRANGLER_AUTH_URL", "WRANGLER_TOKEN_URL", "WRANGLER_REVOKE_URL"]
  .filter((key) => process.env[key] && !["production", "public"].includes(process.env[key]));
if (elsewhere.length > 0) appendFileSync(join(root, "elsewhere.txt"), `${step} ${elsewhere}\n`);

const failing = cloud.fail === step;
if (failing && !cloud.failAfter) fail(`${step} failed [code: 9999]`);
if (cloud.hang === step) {
  writeFileSync(join(root, "hanging"), "");
  await new Promise((done) => setTimeout(done, 60_000));
}

if (step === "login") {
  cloud.loggedIn = true;
  save();
  print("Successfully logged in.");
  process.exit(0);
}
if (!cloud.loggedIn) {
  if (step === "whoami") print({ loggedIn: false });
  process.exit(1);
}
if (step === "whoami") {
  print({ loggedIn: true, authType: "OAuth Token", email: "owner@example.com", accounts: cloud.accounts });
  process.exit(0);
}

const home = cloud.in[account];
if (!home) fail(`More than one account available but unable to select one (${account})`);
// Something else that changes the account or a config while setup runs.
if (cloud.meanwhile?.step === step) {
  if (cloud.meanwhile.worker) home.workers["waymark-control"] = cloud.meanwhile.worker;
  for (const role of cloud.meanwhile.account ? ["control", "content"] : []) {
    const path = join(root, `workers/wrangler.${role}.toml`);
    writeFileSync(path, readFileSync(path, "utf8").replace(/^account_id = .*$/m, `account_id = "${cloud.meanwhile.account}"`));
  }
  if (cloud.meanwhile.append) appendFileSync(join(root, "workers/wrangler.control.toml"), cloud.meanwhile.append);
  save();
}
// Database bindings belong to one environment. Names get its suffix.
const database = environment ? undefined : home.databases.find((entry) => entry.uuid === setting("database_id"));
const name = words[0] === "deploy" ? deployName
  : option("--name") ? (flagEnvironment ? `${option("--name")}-${flagEnvironment}` : option("--name")) : configName;
const worker = home.workers[name];

switch (step) {
  case "d1 list":
    print(home.databases.map(({ uuid, name, created_at }) => ({ uuid, name, created_at })));
    break;
  case "d1 create":
    if (home.databases.some((entry) => entry.name === words[2])) fail("A database with that name already exists");
    home.databases.push({ uuid: cloud.nextId, name: words[2], created_at: "2026-12-31T00:00:00Z", migrations: 0, passkeys: 0, computers: 0, links: [] });
    save();
    print(`✅ Successfully created DB '${words[2]}'`);
    if (cloud.blockConfig) mkdirSync(join(root, cloud.blockConfig));
    break;
  case "d1 migrations apply":
    if (!args.includes("--remote")) fail("expected --remote");
    if (!database) fail("Couldn't find a D1 DB");
    database.migrations = readdirSync("migrations").filter((name) => name.endsWith(".sql")).length;
    save();
    break;
  case "d1 execute": {
    if (!args.includes("--remote")) fail("expected --remote");
    if (!database) fail("Couldn't find a D1 DB");
    const sql = option("--command");
    const tables = database.migrations === 0 ? [] : ["d1_migrations", "pages", "api_tokens"];
    if (database.migrations >= 2) tables.push("assets");
    if (database.migrations >= 3) tables.push("passkeys");
    const missing = [...sql.matchAll(/ FROM (\w+)\)/g)].find(([, table]) => !tables.includes(table));
    if (missing) fail(`no such table: ${missing[1]}: SQLITE_ERROR [code: 7500]`);
    if (sql.startsWith("INSERT INTO owner_links")) {
      database.links.push(sql.match(/VALUES \('([0-9a-f]{64})'/)[1]);
      save();
    } else if (sql.includes("sqlite_master")) {
      print([{ results: tables.map((table) => ({ name: table })), success: true }]);
    } else {
      const { migrations, computers, passkeys, pages = 0, assets = 0 } = database;
      print([{ results: [{ migrations, computers, passkeys: sql.includes("FROM passkeys") ? passkeys : 0, pages, assets }], success: true }]);
    }
    break;
  }
  case "secret list":
    if (!worker) fail(`Worker "${name}" not found.\n\nIf this is a new Worker, run \`wrangler deploy\` first to create it.`);
    print(worker.secrets.map((secret) => ({ name: secret, type: "secret_text" })));
    break;
  case "secret put": {
    const value = readFileSync(0, "utf8").trim();
    if (!value) fail("empty secret");
    const target = (home.workers[name] ??= { secrets: [], bindings: [] });
    if (!target.secrets.includes(words[2])) target.secrets.push(words[2]);
    save();
    appendFileSync(join(root, "keys.txt"), `${value}\n`);
    // A careless tool that repeats its input. Setup must still not print it.
    print(`Uploaded ${value}`);
    if (failing) console.error(value);
    break;
  }
  case "deployments status":
    if (!worker) fail("This Worker does not exist on your account. [code: 10007]");
    print({ id: "d", versions: [{ version_id: "v1", percentage: 100 }] });
    break;
  case "versions view":
    print({ id: "v1", resources: { bindings: [...worker.bindings, ...worker.secrets.map((secret) => ({ name: secret, type: "secret_text" }))] } });
    break;
  default: {
    if (!step.startsWith("deploy ")) fail(`Unknown command: ${args.join(" ")}`);
    if (!database) fail("binding DB of type d1 must have a valid `id` specified [code: 10021]");
    home.workers[name] = {
      secrets: worker?.secrets ?? [],
      bindings: [
        { type: "d1", name: "DB", id: database.uuid },
        ...["PUBLIC_BASE_URL", "CONTROL_BASE_URL"].map((key) => ({ type: "plain_text", name: key, text: setting(key) })),
      ],
      crons: worker?.crons ?? [],
    };
    save();
    if (config.includes("crons = ")) {
      // The code is live by now. Wrangler registers the schedule afterwards.
      if (cloud.cronFails) fail(`Trigger configuration for "${name}" was only partially updated`);
      home.workers[name].crons = ["0 * * * *"];
      save();
    }
    const targets = [...config.matchAll(/^pattern = "([^"]*)"/gm)].map(([, host]) => `${host} (custom domain)`);
    targets.unshift(`https://${name}.${home.subdomain}.workers.dev`);
    if (process.env.WRANGLER_OUTPUT_FILE_PATH) {
      appendFileSync(process.env.WRANGLER_OUTPUT_FILE_PATH, `${JSON.stringify({ type: "deploy", targets })}\n`);
    }
    print(`Deployed ${name}\n  ${targets.join("\n  ")}`);
  }
}
if (failing) fail(`${step} failed [code: 9999]`);
