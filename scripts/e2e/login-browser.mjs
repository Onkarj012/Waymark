// Drives the owner pages in a real headless Chrome with a virtual passkey:
// sign-in, passkeys, approving and removing computers, and invites.
// Usage: node login-browser.mjs <control URL> <screenshot folder> <waymark CLI>
//   <pages URL> <passcode file> -- <command that prints a new owner link>
// Needs Node 24 and Chrome (set CHROME to its path if it isn't found).
import { execFileSync, spawn, spawnSync } from "node:child_process";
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
  "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--window-size=1280,800",
  "--use-mock-keychain", // or macOS may ask for the real one, and wait
], { stdio: ["ignore", "ignore", "pipe"] });
const children = [chrome];
const configs = [];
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
  const sent = []; // every request's address and body
  let nextId = 0;
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(data);
    if (message.method === "Log.entryAdded" && message.params.entry.source === "security") blocked.push(message.params.entry.text);
    if (message.method === "Network.requestWillBeSent") sent.push(`${message.params.request.url} ${message.params.request.postData ?? ""}`);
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
    setTimeout(() => fail(new Error(`Chrome didn't answer ${method}`)), 15_000).unref();
    socket.send(JSON.stringify({ id, method, params, sessionId }));
  });
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  ({ sessionId } = await send("Target.attachToTarget", { targetId, flatten: true }));
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Log.enable");
  await send("Network.enable");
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
  const small = `[...document.querySelectorAll("button, summary, .home, nav a, .jump, .field input, .pick label")]
    .map((e) => [e, e.getBoundingClientRect()]).filter(([, r]) => r.width > 0 && (r.width < 43.5 || r.height < 43.5))
    .map(([e, r]) => e.textContent.trim() + " " + Math.round(r.width) + "x" + Math.round(r.height)).join(", ")`;
  const screenshot = async (name) => {
    const scale = async (width, mode) => {
      await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: mode }] });
      await send("Emulation.setDeviceMetricsOverride", { width, height: width < 500 ? 844 : 800, deviceScaleFactor: 1, mobile: width < 500 });
      // Not innerWidth: a phone viewport grows to fit content that is too wide.
      const wide = await evaluate(`document.documentElement.scrollWidth - ${width}`);
      if (wide > 0) check(`${name} fits ${width}px`, false, `it is ${wide}px too wide`);
    };
    for (const width of [1280, 390]) {
      for (const mode of ["light", "dark"]) {
        await scale(width, mode);
        await evaluate("document.fonts.ready.then(() => Promise.all(document.getAnimations().map((a) => a.finished)))");
        const { cssContentSize } = await send("Page.getLayoutMetrics");
        const { data } = await send("Page.captureScreenshot", {
          format: "png", captureBeyondViewport: true, clip: { x: 0, y: 0, width, height: cssContentSize.height, scale: 1 },
        });
        writeFileSync(join(shots, `${name}-${width}-${mode}.png`), Buffer.from(data, "base64"));
      }
    }
    const tooSmall = await evaluate(small);
    if (tooSmall) check(`${name} has 44px targets on a phone`, false, tooSmall);
    await scale(320, "light");
    await send("Emulation.clearDeviceMetricsOverride");
  };
  const newLink = () => execFileSync(linkCommand[0], linkCommand.slice(1), { encoding: "utf8", env: { ...process.env, SSH_CONNECTION: "e2e" } })
    .match(/^http\S+#\S+$/m)[0];
  const passkeyForm = `form[data-passkey=get] button`;
  /** Presses a button in the list row with this name. */
  const inRow = (name, selector) => evaluate(`[...document.querySelectorAll(".rows > li")]
    .find((li) => li.querySelector("h2, h3").textContent === ${JSON.stringify(name)}).querySelector(${JSON.stringify(selector)}).click()`);
  const remove = async (name) => {
    await inRow(name, "summary");
    await inRow(name, ".button-stop");
  };
  const newConfig = () => {
    configs.push(mkdtempSync(join(tmpdir(), "waymark-cli-")));
    return { ...process.env, WAYMARK_CONFIG_DIR: configs.at(-1), WAYMARK_TOKEN: "", WAYMARK_URL: "" };
  };
  const run = (command, env) => {
    const { status, stdout, stderr } = spawnSync("sh", ["-c", command.replace(/^waymark /, '"$0" '), cli], { env, encoding: "utf8", input: "" });
    return { ok: status === 0, output: `${stdout}${stderr}` };
  };
  const startLogin = async (...options) => {
    const login = spawn(cli, ["login", "--no-browser", ...options, pages], { env: newConfig() });
    children.push(login);
    const finished = new Promise((done) => login.on("exit", done));
    const link = await new Promise((done) => {
      let output = "";
      for (const stream of [login.stdout, login.stderr]) {
        stream.on("data", (chunk) => {
          output += chunk;
          const match = output.match(/http\S+\/activate\?code=\S+/);
          if (match) done(match[0]);
        });
      }
    });
    return { link, finished };
  };

  // First setup with an owner link.
  let authenticator = await addAuthenticator();
  await open(`${control}/admin/login`);
  await screenshot("1-sign-in-passcode");
  await open(`${control}/admin/owner-link`);
  await step("a link without its secret is explained", text("This link is incomplete"));
  await screenshot("2-owner-link-incomplete");
  const first = newLink();
  await open(first);
  await step("opening an owner link waits for the button", `${at("/admin/owner-link")} && ${text("Your owner link is ready")} && !document.querySelector("form button").disabled`);
  await screenshot("3-owner-link");
  await press("form[data-owner-link] button");
  await step("the owner link signs in", `${at("/admin/passkeys")} && ${text("Add your first passkey")}`);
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
  const approved = await startLogin("--device-name", "browser-test");
  await open(approved.link);
  await step("approval asks for sign-in first", `document.querySelector("${passkeyForm}")`);
  await key("Tab", 9);
  check("the first Tab reaches the passkey button", await evaluate(`document.activeElement === document.querySelector("${passkeyForm}")`));
  await key("Enter", 13);
  await step("the passkey returns to the approval", `${at("/activate")} && ${text("Approve browser-test?")} && ${text("change or delete every page")}`);
  await screenshot("8-approve");
  await press("button[value=approved]");
  await step("the device is approved", text("browser-test is approved"));
  check("the CLI finishes signing in", (await approved.finished) === 0);
  await screenshot("8-approved");

  // The rest of an owner's work needs no JavaScript.
  const readOnly = await startLogin("--read-only", "--device-name", "no-script");
  await send("Emulation.setScriptExecutionDisabled", { value: true });
  await open(readOnly.link);
  await step("read-only access is explained", `${text("open and list every page, but not change them")}`);
  await screenshot("8-approve-read-only");
  await press("button[value=approved]");
  await step("approving works without JavaScript", text("no-script is approved"));
  check("the read-only CLI finishes signing in", (await readOnly.finished) === 0);
  const denied = await startLogin("--device-name", "stranger");
  await open(denied.link);
  await press("button[value=denied]");
  await step("a computer can be denied", text("stranger was denied"));
  check("the denied CLI stops", (await denied.finished) !== 0);
  await screenshot("8-denied");
  await open(denied.link);
  await step("a used code is refused", text("That code is invalid or expired."));
  await screenshot("8-code-refused");
  await open(`${control}/admin/tokens`);
  await step("both computers are listed", `${text("These two computers")} && !document.querySelector(".rows .button-stop").checkVisibility()`);
  await screenshot("8-devices");
  await inRow("no-script", "summary");
  await step("Remove asks once more", `[...document.querySelectorAll(".rows .button-stop")].filter((b) => b.checkVisibility()).length === 1`);
  await screenshot("8-devices-remove");
  await inRow("no-script", ".button-stop");
  await step("removing works without JavaScript", `${text("This computer can use your Waymark.")} && !${text("no-script")}`);
  await send("Emulation.setScriptExecutionDisabled", { value: false });
  await open(`${control}/admin/nothing`);
  await step("a wrong address gets a page", text("There is no page here"));
  await screenshot("8-nothing-here");

  // Invites.
  const makeInvite = async (name, access) => {
    await open(`${control}/admin/tokens`);
    await evaluate(`document.querySelector("#name").value = ${JSON.stringify(name)}; document.querySelector("[name=access][value=${access}]").click()`);
    await press("#invite button");
    await step(`an invite for ${name} is made`, `${text(`Run this on ${name}`)} && ${text("Open invites")}`);
    return evaluate(`document.querySelector(".ready .command").textContent`);
  };
  const command = await makeInvite("Invited laptop", "full");
  await screenshot("8-devices-invite");
  const invite = command.match(/^waymark join '(\S+\/join#(\S+))'$/);
  check("the page shows the command to run", invite !== null && invite[1].startsWith(`${control}/join#`), command);
  sent.length = 0;
  await open(invite[1]);
  await step("the invite link explains itself in a browser", `${text("This link connects a computer")} && document.querySelector(".command").textContent === ${JSON.stringify(command)}`);
  await screenshot("8-join-link");
  check("opening it sends the secret nowhere", sent.length > 0 && !sent.some((request) => request.includes(invite[2])));
  await open(`${control}/join#';echo${"x".repeat(37)}'`);
  await step("a made-up link can't write its own command", `${text("This link is incomplete")} && !${text("echo")}`);
  const joined = newConfig();
  const joining = run(command, joined);
  check("the CLI joins with the shown command", joining.ok && joining.output.includes("Invited laptop") && joining.output.includes("change and delete every page"), joining.output);
  check("the joined computer has access", run("waymark list", joined).ok);
  const reuse = run(command, newConfig());
  check("a second computer can't use the invite", !reuse.ok && reuse.output.includes("already used"), reuse.output);
  await open(`${control}/admin/tokens`);
  await step("the device list shows the invite's name", `${text("Invited laptop")} && !${text("Open invites")}`);
  const cancelled = await makeInvite("Cancelled laptop", "read");
  await inRow("Cancelled laptop", ".cancel button");
  await step("an invite can be cancelled", `${at("/admin/tokens")} && !${text("Cancelled laptop")}`);
  const late = run(cancelled, newConfig());
  check("a cancelled invite is refused", !late.ok && late.output.includes("cancelled"), late.output);
  await remove("Invited laptop");
  await step("the invited computer is removed", `${at("/admin/tokens")} && !${text("Invited laptop")}`);
  check("a removed computer has no access", !run("waymark list", joined).ok);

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
  await step("the used link is refused", `${text("already used or has expired")} && ${text("This link no longer works")}`);
  await screenshot("11-owner-link-used");
  await open(newLink());
  await press("form[data-owner-link] button");
  await step("a new link recovers access", `${at("/admin/passkeys")} && ${text("Test laptop")}`);
  await evaluate(`document.querySelector("#label").value = "Replacement"; document.querySelector("form[data-passkey=create]").requestSubmit()`);
  await step("a replacement passkey is added", text("Replacement"));
  await screenshot("12-passkeys-two");
  await remove("Test laptop");
  await step("the lost passkey is removed", `!${text("Test laptop")}`);
  await press("form[action='/admin/logout'] button");
  await until("signed out", at("/admin/login"));
  await press(passkeyForm);
  await step("the replacement passkey signs in", at("/admin/tokens"));

  await evaluate(`(() => { const s = document.createElement("script"); s.textContent = "window.injected = true"; document.body.append(s); })()`);
  check("inline script is blocked", (await evaluate("window.injected")) === undefined);
  const unexpected = blocked.filter((entry) => !entry.includes("inline script"));
  check("the pages trip no security errors of their own", unexpected.length === 0, unexpected[0]);
} catch (error) {
  check("run finished", false, error.message);
} finally {
  for (const config of configs) rmSync(config, { recursive: true, force: true });
  for (const child of children) if (child.exitCode === null) child.kill();
  if (chrome.exitCode === null) await new Promise((done) => chrome.on("exit", done));
  rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
}
console.log(failures === 0 ? "login-browser: all passed" : `login-browser: ${failures} failed`);
process.exitCode = failures === 0 ? 0 : 1;
