// Makes a one-time link that signs a browser in as the owner. Wrangler writes
// the link's hash to D1, so only someone with the owner's Cloudflare sign-in
// can make one. The secret itself never leaves this process and the browser.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as util from "node:util"; // Old Node versions have no parseEnv.

const workersDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const usage = `Usage: npm run owner-link -- [options]

Opens a one-time owner link in your browser. It works for 10 minutes.

  --print              Print the link instead of opening a browser
  --config <path>      Control Worker config; default: wrangler.control.toml
  --local              Use the local test database of wrangler dev
  --persist-to <path>  With --local, the folder that holds that database
  --help               Show this help
`;

function controlUrl(configPath) {
  let text;
  try {
    text = readFileSync(configPath, "utf8");
  } catch {
    throw new Error(`could not read ${configPath}. Run this in the workers folder you deploy from.`);
  }
  const value = text.match(/^[ \t]*CONTROL_BASE_URL[ \t]*=[ \t]*"([^"]+)"/m)?.[1];
  if (!value) throw new Error(`${configPath} doesn't set CONTROL_BASE_URL.`);
  return new URL(value).origin;
}

/** The installed Wrangler's own script. Throws when npm ci hasn't run. */
export function wranglerPath() {
  const manifest = createRequire(import.meta.url).resolve("wrangler/package.json");
  return resolve(dirname(manifest), JSON.parse(readFileSync(manifest, "utf8")).bin.wrangler);
}

// Settings that send Wrangler's calls, or the Cloudflare sign-in, to another
// address. Each has the value that changes nothing, if there is one.
const redirects = {
  CLOUDFLARE_API_BASE_URL: undefined,
  CF_API_BASE_URL: undefined,
  WRANGLER_API_ENVIRONMENT: "production",
  CLOUDFLARE_COMPLIANCE_REGION: "public",
  WRANGLER_AUTH_DOMAIN: undefined,
  WRANGLER_AUTH_URL: undefined,
  WRANGLER_TOKEN_URL: undefined,
  WRANGLER_REVOKE_URL: undefined,
};

/** Every value a .env file gives a setting, read the way Wrangler does. The
 * pattern is the one in dotenv 16.3.1, which Wrangler bundles. It accepts forms
 * that Node's own reader doesn't, such as NAME: value. */
function dotenvValues(text, name) {
  const line = /^\s*(?:export\s+)?([\w.-]+)(?:\s*=\s*?|:\s+?)(\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^#\r\n]+)?\s*(?:#.*)?$/gm;
  return [...text.replace(/\r\n?/g, "\n").matchAll(line)]
    .filter(([, key]) => key.toUpperCase() === name)
    .map(([, , value = ""]) => value.trim().replace(/^(['"`])([\s\S]*)\1$/, "$2"));
}

function checkRedirects() {
  const refuse = (name, where) => {
    throw new Error(`${name} is set in ${where}. It can send Wrangler or your Cloudflare sign-in to another address, which Waymark's setup doesn't support. Remove it, then run this again.`);
  };
  for (const [name, harmless] of Object.entries(redirects)) {
    if (process.env[name] !== undefined && process.env[name] !== harmless) refuse(name, "the environment");
  }
  // Wrangler also reads these. The last two are what --env= adds.
  for (const file of [".env", ".env.local", ".env.", ".env..local"]) {
    let text;
    try {
      text = readFileSync(join(workersDir, file), "utf8");
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    const nodeValues = Object.entries(util.parseEnv(text));
    for (const [name, harmless] of Object.entries(redirects)) {
      const wranglerSees = dotenvValues(text, name);
      const nodeSees = nodeValues.filter(([key]) => key.toUpperCase() === name).map(([, value]) => value);
      // If the two readers disagree, one of them missed something.
      const disagree = (wranglerSees.length > 0) !== (nodeSees.length > 0);
      if (disagree || [...wranglerSees, ...nodeSees].some((value) => value !== harmless)) refuse(name, join(workersDir, file));
    }
  }
}

/** One Wrangler command, aimed at the instance in the config. Wrangler reads
 * settings from the environment and from .env files, and an empty variable
 * doesn't hide one in a file. --env= picks the top-level environment whatever
 * CLOUDFLARE_ENV says. */
export function wranglerCommand(args, env = {}) {
  checkRedirects();
  // WRANGLER_LOG_SANITIZE keeps request bodies, and so the signing key, out of
  // Wrangler's log files even if the owner has turned that off.
  return { args: [wranglerPath(), ...args, "--env="], cwd: workersDir, env: { ...process.env, WRANGLER_LOG_SANITIZE: "true", ...env } };
}

function saveHash(hash, configPath, values) {
  // D1's own clock sets the times, so a wrong clock here can't stretch the link.
  const time = "%Y-%m-%dT%H:%M:%fZ";
  const sql =
    `INSERT INTO owner_links (secret_hash, created_at, expires_at) ` +
    `VALUES ('${hash}', strftime('${time}', 'now'), strftime('${time}', 'now', '+10 minutes'))`;
  const target = values.local ? ["--local", ...(values["persist-to"] ? ["--persist-to", resolve(values["persist-to"])] : [])] : ["--remote"];
  const { args, ...options } = wranglerCommand(["d1", "execute", "DB", ...target, "--yes", "-c", configPath, "--command", sql]);
  const result = spawnSync(process.execPath, args, { ...options, encoding: "utf8", stdio: ["inherit", "pipe", "pipe"] });
  if (result.status === 0) return;
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  if (output.includes("no such table")) {
    throw new Error(`the database needs an update first. Run npm run d1:migrate:${values.local ? "local" : "remote"}, then try again.`);
  }
  throw new Error(`Wrangler could not write to the database. If you aren't signed in, run npx wrangler login.\n\n${output.trim()}`);
}

/** Makes a one-time owner link. Whoever sees it can become the owner. */
export function createOwnerLink(configPath, values = {}) {
  const secret = randomBytes(32).toString("base64url");
  const link = `${controlUrl(configPath)}/admin/owner-link#${secret}`;
  saveHash(createHash("sha256").update(secret).digest("hex"), configPath, values);
  return link;
}

/** False when there is no local screen to open a link on. */
export function hasScreen() {
  const { SSH_CONNECTION, DISPLAY, WAYLAND_DISPLAY } = process.env;
  if (SSH_CONNECTION) return false;
  return ["darwin", "win32"].includes(process.platform) || Boolean(DISPLAY || WAYLAND_DISPLAY);
}

/** Resolves to false when the link could not be opened. */
export function openBrowser(link) {
  if (!hasScreen()) return Promise.resolve(false);
  let command = ["xdg-open", link];
  if (process.platform === "darwin") command = ["open", link];
  else if (process.platform === "win32") command = ["rundll32", "url.dll,FileProtocolHandler", link];
  return new Promise((done) => {
    const child = spawn(command[0], command.slice(1), { stdio: "ignore", detached: true });
    child.on("error", () => done(false));
    child.on("exit", (code) => done(code === 0));
    // Some openers stay running as long as the browser does.
    setTimeout(() => { child.unref(); done(true); }, 3000).unref();
  });
}

async function main() {
  const { values } = util.parseArgs({
    options: {
      print: { type: "boolean", default: false },
      config: { type: "string" },
      local: { type: "boolean", default: false },
      "persist-to": { type: "string" },
      help: { type: "boolean", default: false },
    },
    allowPositionals: false,
  });
  if (values.help) {
    process.stdout.write(usage);
    return;
  }
  if (values["persist-to"] && !values.local) throw new Error("--persist-to only works with --local.");
  const configPath = resolve(values.config ?? resolve(workersDir, "wrangler.control.toml"));
  const link = createOwnerLink(configPath, values);

  if (!values.print && (await openBrowser(link))) {
    console.log("Opened an owner link in your browser. Press the button there within 10 minutes.");
    console.log("If no page appeared, run this again with: npm run owner-link -- --print");
    return;
  }
  console.log("Open this link within 10 minutes. It works once.");
  console.log("Don't share it: whoever uses it becomes the owner.\n");
  console.log(link);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`Owner link failed: ${error.message}`);
    process.exitCode = 1;
  });
}
