// Stands in for Wrangler in setup.test.ts. It keeps a pretend Cloudflare in
// cloud.json, records every call, and never uses the network. Its output copies
// the parts of Wrangler 4.177 that setup reads.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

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

const configPath = option("-c");
const config = configPath ? readFileSync(configPath, "utf8") : "";
const setting = (key) => config.match(new RegExp(`^${key} = "([^"]*)"`, "m"))?.[1];
const account = setting("account_id") ?? process.env.CLOUDFLARE_ACCOUNT_ID;

const words = args.slice(0, args.findIndex((arg) => arg.startsWith("-")) >>> 0);
const step = words[0] === "deploy" ? `deploy ${setting("name")}`
  : words[0] === "d1" ? words.slice(0, words[1] === "migrations" ? 3 : 2).join(" ")
  : words.slice(0, 2).join(" ");
appendFileSync(join(root, "calls.ndjson"), `${JSON.stringify({ step, args, account })}\n`);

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
const database = home.databases.find((entry) => entry.uuid === setting("database_id"));
const name = option("--name") ?? setting("name");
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
    database.migrations = 3;
    save();
    break;
  case "d1 execute": {
    if (!args.includes("--remote")) fail("expected --remote");
    if (!database) fail("Couldn't find a D1 DB");
    const sql = option("--command");
    if (sql.startsWith("INSERT INTO owner_links")) {
      database.links.push(sql.match(/VALUES \('([0-9a-f]{64})'/)[1]);
      save();
    } else if (sql.includes("sqlite_master")) {
      const tables = database.migrations === 0 ? [] : ["d1_migrations", "pages", "api_tokens"];
      if (database.migrations >= 3) tables.push("passkeys");
      print([{ results: tables.map((table) => ({ name: table })), success: true }]);
    } else {
      const { migrations, computers, passkeys } = database;
      print([{ results: [{ migrations, computers, passkeys: sql.includes("FROM passkeys") ? passkeys : 0 }], success: true }]);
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
    };
    save();
    const targets = [...config.matchAll(/^pattern = "([^"]*)"/gm)].map(([, host]) => `${host} (custom domain)`);
    targets.unshift(`https://${name}.${home.subdomain}.workers.dev`);
    if (process.env.WRANGLER_OUTPUT_FILE_PATH) {
      appendFileSync(process.env.WRANGLER_OUTPUT_FILE_PATH, `${JSON.stringify({ type: "deploy", targets })}\n`);
    }
    print(`Deployed ${name}\n  ${targets.join("\n  ")}`);
  }
}
if (failing) fail(`${step} failed [code: 9999]`);
