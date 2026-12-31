// Loaded into every process setup.test.ts starts. It answers HTTP requests from
// cloud.json, so nothing reaches the network, and can pretend a terminal exists.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.env.SETUP_TEST_ROOT;

if (process.env.SETUP_TEST_TERMINAL) {
  for (const stream of [process.stdin, process.stdout]) stream.isTTY = true;
}

globalThis.fetch = async (input) => {
  const { hostname, pathname } = new URL(input);
  const cloud = JSON.parse(readFileSync(join(root, "cloud.json"), "utf8"));
  const workers = Object.values(cloud.in).flatMap((home) => Object.values(home.workers));
  const serves = (key) => workers.some((worker) => worker.bindings.some((entry) => entry.name === key && entry.text === `https://${hostname}`));
  const control = hostname.includes("control");
  if (cloud.offline || !serves(control ? "CONTROL_BASE_URL" : "PUBLIC_BASE_URL")) {
    throw new TypeError("fetch failed", { cause: Object.assign(new Error("no such host"), { code: "ENOTFOUND" }) });
  }
  if (pathname === "/healthz") return new Response("ok");
  return new Response("misdirected request", { status: cloud.leaky ? 200 : 421 });
};

// Setup polls every two seconds for up to three minutes. Skip that wait.
const { setTimeout: realTimeout } = globalThis;
const realNow = Date.now;
let skipped = 0;
Date.now = () => realNow() + skipped;
globalThis.setTimeout = (callback, delay, ...rest) => {
  if (delay !== 2000) return realTimeout(callback, delay, ...rest);
  skipped += delay;
  return realTimeout(callback, 0, ...rest);
};
