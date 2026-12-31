// Drives owner sign-in in a real headless Chrome with a virtual passkey.
// Usage: node login-browser.mjs <control URL> <screenshot folder> <waymark CLI>
//   <pages URL> <passcode file> -- <command that prints a new owner link>
// Needs Node 24 and Chrome (set CHROME to its path if it isn't found).
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const split = process.argv.indexOf("--");
const [control, shots, cli, pages, passcodeFile] = process.argv.slice(2, split);
const linkCommand = process.argv.slice(split + 1);
const chromePath = process.env.CHROME ??
  (process.platform === "darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "google-chrome");
mkdirSync(shots, { recursive: true });
const profile = mkdtempSync(join(tmpdir(), "waymark-chrome-"));

const chrome = spawn(chromePath, [
  "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--window-size=1000,800",
], { stdio: ["ignore", "ignore", "pipe"] });
const children = [chrome];
let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : ` ${detail}`}`);
};

try {
  const endpoint = await new Promise((done, fail) => {
    let output = "";
    chrome.stderr.on("data", (chunk) => {
      output += chunk;
      const match = output.match(/ws:\/\/\S+/);
      if (match) done(match[0]);
    });
    chrome.on("exit", () => fail(new Error(`Chrome stopped: ${output}`)));
  });
  const socket = new WebSocket(endpoint);
  await new Promise((done) => socket.addEventListener("open", done));
  const pending = new Map();
  const blocked = [];
  let nextId = 0;
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(data);
    if (message.method === "Log.entryAdded" && message.params.entry.source === "security") blocked.push(message.params.entry.text);
    if (!pending.has(message.id)) return;
    const { done, fail } = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) fail(new Error(message.error.message));
    else done(message.result);
  });
  let sessionId;
  const send = (method, params = {}) => new Promise((done, fail) => {
    const id = ++nextId;
    pending.set(id, { done, fail });
    socket.send(JSON.stringify({ id, method, params, sessionId }));
  });
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  ({ sessionId } = await send("Target.attachToTarget", { targetId, flatten: true }));
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Log.enable");
  await send("WebAuthn.enable");
  const addAuthenticator = async () => (await send("WebAuthn.addVirtualAuthenticator", { options: {
    protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true,
    automaticPresenceSimulation: true,
  } })).authenticatorId;

  const evaluate = async (expression) => (await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result.value;
  const until = async (name, expression) => {
    for (let i = 0; i < 100; i++) {
      if (await evaluate(`document.readyState === "complete" && Boolean(${expression})`).catch(() => false)) return true;
      await sleep(100);
    }
    check(name, false, `at ${await evaluate("location.pathname")}: ${await evaluate("document.body.innerText")}`);
    throw new Error("stopping: the next steps depend on this one");
  };
  const open = async (url) => {
    await send("Page.navigate", { url: "about:blank" });
    await until("blank page", `location.href === "about:blank"`);
    await send("Page.navigate", { url });
    await until(`open ${url.split("#")[0]}`, `location.href.startsWith(${JSON.stringify(control)})`);
  };
  const step = async (name, expression) => { await until(name, expression); check(name, true); };
  const text = (value) => `document.body.innerText.includes(${JSON.stringify(value)})`;
  const at = (path) => `location.pathname === ${JSON.stringify(path)}`;
  const press = (selector) => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const key = async (name, code) => {
    const event = { key: name, code: name, windowsVirtualKeyCode: code, ...(name === "Enter" ? { text: "\r" } : {}) };
    await send("Input.dispatchKeyEvent", { type: "keyDown", ...event });
    await send("Input.dispatchKeyEvent", { type: "keyUp", ...event });
  };
  const screenshot = async (name) => {
    for (const [mode, width] of [["light", 1000], ["dark", 1000], ["phone", 390]]) {
      await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: mode === "dark" ? "dark" : "light" }] });
      await send("Emulation.setDeviceMetricsOverride", { width, height: 800, deviceScaleFactor: 1, mobile: width < 500 });
      const wide = await evaluate("document.documentElement.scrollWidth > innerWidth");
      if (wide) check(`${name} fits ${width}px`, false);
      const { data } = await send("Page.captureScreenshot", { format: "png" });
      writeFileSync(join(shots, `${name}-${mode}.png`), Buffer.from(data, "base64"));
    }
    await send("Emulation.clearDeviceMetricsOverride");
  };
  const newLink = () => execFileSync(linkCommand[0], linkCommand.slice(1), { encoding: "utf8", env: { ...process.env, SSH_CONNECTION: "e2e" } })
    .match(/^http\S+#\S+$/m)[0];
  const passkeyForm = `form[data-passkey=get] button`;

  // First setup with an owner link.
  let authenticator = await addAuthenticator();
  await open(`${control}/admin/login`);
  await screenshot("1-sign-in-passcode");
  await open(`${control}/admin/owner-link`);
  await step("a link without its secret is explained", text("This link is incomplete"));
  await screenshot("2-owner-link-incomplete");
  const first = newLink();
  await open(first);
  await step("opening an owner link waits for the button", `${at("/admin/owner-link")} && !document.querySelector("form button").disabled`);
  await screenshot("3-owner-link");
  await press("form[data-owner-link] button");
  await step("the owner link signs in", `${at("/admin/passkeys")} && ${text("You have no passkeys yet")}`);
  await screenshot("4-passkeys-empty");

  // Add a passkey, using only the keyboard.
  await evaluate(`document.querySelector("#label").focus()`);
  await send("Input.insertText", { text: "Test laptop" });
  await key("Enter", 13);
  await step("a passkey is added", text("Test laptop"));
  check("the only passkey has no Remove button", await evaluate(`!document.querySelector("form[action$='/remove']")`));
  await screenshot("5-passkeys-one");
  await press("form[data-passkey=create] button");
  await evaluate(`document.querySelector("#label").value = "Again"; document.querySelector("form[data-passkey=create]").requestSubmit()`);
  await step("the same device can't be added twice", text("This device already has a passkey"));
  await screenshot("6-passkey-error");

  // Sign out, then in with the passkey, and approve a device.
  await press("form[action='/admin/logout'] button");
  await step("signing out shows the passkey button", `${at("/admin/login")} && document.querySelector("${passkeyForm}")`);
  await screenshot("7-sign-in-passkey");
  const config = mkdtempSync(join(tmpdir(), "waymark-cli-"));
  const login = spawn(cli, ["login", "--no-browser", "--device-name", "browser-test", pages], { env: { ...process.env, WAYMARK_CONFIG_DIR: config } });
  children.push(login);
  const finished = new Promise((done) => login.on("exit", done));
  const activation = await new Promise((done) => {
    let output = "";
    for (const stream of [login.stdout, login.stderr]) {
      stream.on("data", (chunk) => {
        output += chunk;
        const match = output.match(/http\S+\/activate\?code=\S+/);
        if (match) done(match[0]);
      });
    }
  });
  await open(activation);
  await step("approval asks for sign-in first", `document.querySelector("${passkeyForm}") === document.activeElement`);
  await key("Enter", 13);
  await step("the passkey returns to the approval", `${at("/activate")} && ${text("browser-test")}`);
  await screenshot("8-approve-device");
  await press("button[value=approved]");
  await step("the device is approved", text("Device approved"));
  check("the CLI finishes signing in", (await finished) === 0);
  rmSync(config, { recursive: true, force: true });

  // The passcode no longer signs in, on the server and not only on the page.
  await open(`${control}/admin/passkeys`);
  await press("form[action='/admin/logout'] button");
  await until("signed out", at("/admin/login"));
  await evaluate(`(() => { const form = document.querySelector("form[data-passkey]"); const copy = form.cloneNode(true);
    copy.action = "/admin/login"; copy.elements.credential.name = "passcode"; copy.elements.passcode.value = ${JSON.stringify(readFileSync(passcodeFile, "utf8").trim())};
    document.body.append(copy); copy.submit(); })()`);
  await step("the right passcode is refused", text("The passcode no longer signs you in"));
  await screenshot("9-passcode-refused");

  // Lose the passkey, then recover with a new link.
  await send("WebAuthn.removeVirtualAuthenticator", { authenticatorId: authenticator });
  authenticator = await addAuthenticator();
  await open(`${control}/admin/login`);
  await press(passkeyForm);
  await step("a missing passkey gives a clear error", text("No passkey was used"));
  await screenshot("10-no-passkey");
  await open(first);
  await press("form[data-owner-link] button");
  await step("the used link is refused", text("already used or has expired"));
  await screenshot("11-owner-link-used");
  await open(newLink());
  await press("form[data-owner-link] button");
  await step("a new link recovers access", `${at("/admin/passkeys")} && ${text("Test laptop")}`);
  await evaluate(`document.querySelector("#label").value = "Replacement"; document.querySelector("form[data-passkey=create]").requestSubmit()`);
  await step("a replacement passkey is added", text("Replacement"));
  await screenshot("12-passkeys-two");
  await press("button[aria-label='Remove Test laptop']");
  await step("the lost passkey is removed", `!${text("Test laptop")}`);
  await open(`${control}/admin/tokens`);
  await screenshot("13-device-tokens");
  await press("form[action='/admin/logout'] button");
  await until("signed out", at("/admin/login"));
  await press(passkeyForm);
  await step("the replacement passkey signs in", at("/activate"));

  await evaluate(`(() => { const s = document.createElement("script"); s.textContent = "window.injected = true"; document.body.append(s); })()`);
  check("inline script is blocked", (await evaluate("window.injected")) === undefined);
  // The control pages' policy has never allowed images, so it blocks their own favicon.
  const unexpected = blocked.filter((entry) => !entry.includes("inline script") && !entry.includes("/favicon.svg"));
  check("the pages trip no security errors of their own", unexpected.length === 0, unexpected[0]);
} catch (error) {
  check("run finished", false, error.message);
} finally {
  for (const child of children) if (child.exitCode === null) child.kill();
  if (chrome.exitCode === null) await new Promise((done) => chrome.on("exit", done));
  rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
}
console.log(failures === 0 ? "login-browser: all passed" : `login-browser: ${failures} failed`);
process.exitCode = failures === 0 ? 0 : 1;
