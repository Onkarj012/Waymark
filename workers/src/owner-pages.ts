// The owner pages. internal/web/owner-pages.html and owner_pages.go hold the same
// HTML and wording for the Go server, so change both. Names come from other
// people: always show one with bdi(), which escapes it.

import { formatAdminDate } from "./dates";
import { escapeHtml } from "./render";
import type { APIToken, DeviceAuthorization, Invite, Passkey } from "./types";

/** What the page needs to know about the session it is for. */
export interface PageSession {
  csrf: string;
  signedIn: boolean;
}

const ARROW = `<path class="arrow" d="M32 22 60 50V60H52L32 40 12 60H4V50Z"/>`;
const ARROW_ARRIVES = ARROW.replace(`"arrow"`, `"arrow arrives"`);
const OUTLINE = `d="M32 23.06 59.25 50.31V59.25H52.31L32 38.94 11.69 59.25H4.75V50.31Z"/>`;
const GLYPH_OPEN = `<path class="glyph-open" d="M32 24.83 58 50.83V58H52.83L32 37.17 11.17 58H6V50.83Z"/>`;

const mark = (arrow: string) =>
  `<svg viewBox="4 4 56 56" aria-hidden="true"><path class="arms" d="M4 4H16V32L4 44Z"/><path class="arms" d="M60 4H48V32L60 44Z"/>${arrow}</svg>`;
const row = (arrow: string) => `<svg viewBox="4 22 56 38" aria-hidden="true">${arrow}</svg>`;

const MARK = mark(ARROW);
const MARK_ARRIVES = mark(ARROW_ARRIVES);
const MARK_OPEN = mark(`<path class="arrow-open" ${OUTLINE}`);
const MARK_CLOSED = mark(`<path class="arrow-closed" ${OUTLINE}`);
const ROW_FULL = row(ARROW);
const ROW_OPEN = row(GLYPH_OPEN);

const OWNER_LINK_COMMAND =
  `On the computer you deploy Waymark from, open the <code>workers</code> folder and run:</p>\n` +
  `    <code class="command">npm run owner-link</code>`;
const NO_SCRIPT = `<noscript><p>Passkeys need JavaScript. Turn it on for this page.</p></noscript>`;

const csrfInput = (session: PageSession) => `<input type="hidden" name="csrf" value="${escapeHtml(session.csrf)}">`;
const accessName = (full: boolean) => (full ? "Full access" : "Read-only");
const invalid = (problem: boolean) => (problem ? ` aria-invalid="true" aria-describedby="problem"` : "");
const problemAlert = (error: string) => (error ? `<p class="alert" id="problem" role="alert">${escapeHtml(error)}</p>` : "");

interface PageOptions {
  /** The page to mark in the top bar. */
  current?: "devices" | "passkeys";
  /** The top bar's arrow is an outline. */
  waiting?: boolean;
}

function shell(session: PageSession, title: string, main: string, { current, waiting }: PageOptions = {}): string {
  const link = (name: string, label: string, href: string) =>
    `<a href="${href}"${current === name ? ` aria-current="page"` : ""}>${label}${current === name ? ROW_FULL : ""}</a>`;
  const bar = session.signedIn
    ? `<header class="bar">
  <a class="home" href="/admin/tokens" aria-label="Waymark devices">${mark(waiting ? GLYPH_OPEN : ARROW)}</a>
  <nav aria-label="Owner pages">${link("devices", "Devices", "/admin/tokens")}${link("passkeys", "Passkeys", "/admin/passkeys")}</nav>
  <form method="post" action="/admin/logout">${csrfInput(session)}<button class="sign-out" type="submit">Sign out</button></form>
</header>
`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} - Waymark</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/admin/style.css">
<script src="/admin/sign-in.js" defer></script>
</head>
<body>
${bar}${main}
</body>
</html>
`;
}

// --- signing in -------------------------------------------------------------------

export function loginPageHtml(session: PageSession, next: string, hasPasskeys: boolean, error: string): string {
  const hidden = `${csrfInput(session)}<input type="hidden" name="next" value="${escapeHtml(next)}">`;
  const form = hasPasskeys
    ? `<form method="post" action="/admin/login/passkey" data-passkey="get" data-options="/admin/login/passkey/options">${hidden}<input type="hidden" name="credential">
      <p class="alert" role="alert"${error ? "" : " hidden"}>${escapeHtml(error)}</p>
      <button class="button" type="submit">Sign in with a passkey</button>
    </form>
    ${NO_SCRIPT}`
    : `<form method="post" action="/admin/login">${hidden}
      <div class="field"><label for="passcode">Admin passcode</label>${problemAlert(error)}<input id="passcode" name="passcode" type="password" required autocomplete="current-password"${invalid(error !== "")}></div>
      <button class="button" type="submit">Sign in</button>
    </form>
    <p class="quiet">Once you add a passkey, the passcode stops working here.</p>`;
  return shell(
    session,
    "Sign in",
    `<main class="post">
  <h1>Sign in to Waymark</h1>
  <div class="sign">
    ${MARK}
    ${form}
  </div>
  <div class="words words-aside">
    <h2>${hasPasskeys ? "No passkey with you?" : "No passcode?"}</h2>
    <p>Get a one-time link instead. ${OWNER_LINK_COMMAND}
    <p class="quiet">Open the link it prints. It works once and expires after 10 minutes.</p>
  </div>
</main>`,
  );
}

const incompleteLink = (words: string) => `<main class="post" data-link="incomplete" hidden>
  <h1>This link is incomplete</h1>
  <div class="sign">${MARK_CLOSED}</div>
  <div class="words">
    ${words}
  </div>
</main>`;

export function ownerLinkPageHtml(session: PageSession): string {
  return shell(
    session,
    "Owner link",
    `<main class="post" data-link="owner">
  <h1>Your owner link is ready</h1>
  <div class="sign">
    ${MARK}
    <form method="post" action="/admin/owner-link" data-owner-link>${csrfInput(session)}<input type="hidden" name="secret">
      <button class="button" type="submit" disabled>Sign in as owner</button>
    </form>
    <noscript><p>Owner links need JavaScript. Turn it on for this page.</p></noscript>
  </div>
  <div class="words">
    <p class="lead">This browser stays signed in for 30 days.</p>
    <p class="quiet">The link stops working once you use it. Only continue on a device that is yours.</p>
  </div>
</main>
${incompleteLink(`<p class="lead" role="alert">Open the whole link, or make a new one.</p>
    <p>${OWNER_LINK_COMMAND}`)}`,
  );
}

export function ownerLinkUsedPageHtml(session: PageSession, hasPasskeys: boolean): string {
  return shell(
    session,
    "Owner link",
    `<main class="post">
  <h1>This link no longer works</h1>
  <div class="sign">${MARK_CLOSED}</div>
  <div class="words">
    <p class="lead" role="alert">It was already used or has expired. Make a new one.</p>
    <p>${OWNER_LINK_COMMAND}
    <p class="quiet">Open the link it prints within 10 minutes.</p>
    <p><a class="jump" href="/admin/login">Sign in with ${hasPasskeys ? "a passkey" : "the passcode"} instead</a></p>
  </div>
</main>`,
  );
}

// --- approving a computer -----------------------------------------------------------

export function enterCodePageHtml(session: PageSession, controlUrl: string, code: string, error: string): string {
  return shell(
    session,
    "Approve a computer",
    `<main class="post">
  <h1>Approve a computer</h1>
  <div class="sign">
    ${MARK_OPEN}
    <form method="get" action="/activate">
      <div class="field"><label for="code">Code</label>${problemAlert(error)}<input id="code" name="code" value="${escapeHtml(code)}" placeholder="ABCD-EFGH" required maxlength="20" autocomplete="off" autocapitalize="characters" spellcheck="false"${invalid(error !== "")}></div>
      <button class="button" type="submit">Continue</button>
    </form>
  </div>
  <div class="words">
    <p class="lead">Type the code that the computer shows.</p>
    <p>No code yet? Run this on the computer you want to connect:</p>
    <code class="command">waymark login ${escapeHtml(controlUrl)}</code>
    <p class="quiet">A code works once and expires after 10 minutes.</p>
  </div>
</main>`,
    { waiting: true },
  );
}

const heading = (name: string, before: string, after: string) =>
  `<h1${[...name].length > 24 ? ` class="long"` : ""}>${before}${bdi(name)}${after}</h1>`;

/** normalizedCode is the user code without its hyphen. */
export function approvePageHtml(session: PageSession, grant: DeviceAuthorization, normalizedCode: string, now: string): string {
  const name = shownName(grant.deviceLabel);
  const full = fullAccess(grant.scopes);
  const code = escapeHtml(normalizedCode.length === 8 ? `${normalizedCode.slice(0, 4)}-${normalizedCode.slice(4)}` : normalizedCode);
  return shell(
    session,
    "Approve a computer",
    `<main class="post">
  ${heading(name, "Approve ", "?")}
  <div class="sign sign-code">
    ${MARK_OPEN}
  </div>
  <div class="words">
    <p class="lead"><strong>${full ? "It will be able to change or delete every page." : "It will be able to open and list every page, but not change them."}</strong></p>
    <dl class="facts">
      <dt>Access</dt><dd>${accessName(full)}</dd>
      <dt>Requested</dt><dd>${requestedText(grant.createdAt, now)}</dd>
      <dt>From</dt><dd>${escapeHtml(grant.sourceHint)}</dd>
    </dl>
    <div class="match"><p>Check that ${bdi(name)} shows this same code:</p><p class="code">${code}</p></div>
    <form class="choice" method="post" action="/activate">${csrfInput(session)}<input type="hidden" name="code" value="${code}">
      <button class="button" name="decision" value="approved" type="submit">Approve</button>
      <button class="button button-plain" name="decision" value="denied" type="submit">Deny</button>
    </form>
    <p class="quiet">Not expecting this? Choose Deny. Nothing changes.</p>
  </div>
</main>`,
    { waiting: true },
  );
}

const SEE_DEVICES = `<a class="button button-plain" href="/admin/tokens">See your devices</a>`;

export function decisionPageHtml(session: PageSession, grant: DeviceAuthorization, decision: "approved" | "denied"): string {
  const name = shownName(grant.deviceLabel);
  const full = fullAccess(grant.scopes);
  const main =
    decision === "approved"
      ? `${heading(name, "", " is approved")}
  <div class="sign">${MARK_ARRIVES}</div>
  <div class="words">
    <p class="lead">Go back to the terminal on ${bdi(name)}. ${full ? "It can publish now." : "It can open pages now."}</p>
    <p class="quiet">It has ${full ? "full" : "read-only"} access. You can remove it from Devices at any time.</p>`
      : `${heading(name, "", " was denied")}
  <div class="sign">${MARK_CLOSED}</div>
  <div class="words">
    <p class="lead">It has no access to your pages.</p>
    <p class="quiet">If this was a mistake, start again from the terminal on that computer.</p>`;
  return shell(
    session,
    `Computer ${decision}`,
    `<main class="post">
  ${main}
    ${SEE_DEVICES}
  </div>
</main>`,
  );
}

// --- devices and invites --------------------------------------------------------------

export interface DevicesView {
  /** The invite that was just made. Its command can't be shown again. */
  ready?: { name: string; full: boolean; command: string };
  error?: string;
  /** What to put back in the invite form after an error. */
  name?: string;
  full?: boolean;
  nameProblem?: boolean;
}

const removeDetails = (session: PageSession, name: string, action: string, warning: string) =>
  `<details class="remove"><summary><span class="ask">Remove<span class="hidden"> ${bdi(name)}</span></span><span class="keep">Keep<span class="hidden"> ${bdi(name)}</span></span></summary>
        <form method="post" action="${action}">${csrfInput(session)}<p>${warning}</p><button class="button button-stop" type="submit"><span>Remove ${bdi(name)}</span></button></form>
      </details>`;

export function devicesPageHtml(session: PageSession, tokens: APIToken[], invites: Invite[], now: string, view: DevicesView = {}): string {
  // Revoked and expired devices stay out, so the list shows only what has access.
  const active = tokens.filter((t) => !t.revokedAt && t.expiresAt > now);
  const devices = active.map((t) => {
    const name = shownName(t.deviceLabel);
    const full = fullAccess(t.scopes);
    const idle = daysSince(t.lastUsedAt ?? t.createdAt, now);
    return `<li>${full ? ROW_FULL : ROW_OPEN}
      <h2>${bdi(name)}</h2>
      <p class="line">${accessName(full)}</p>
      <p class="line">${lastUsedText(t.lastUsedAt, now)}</p>${idle >= IDLE_AFTER_DAYS ? `<p class="note"><strong>Not used for ${idle} days.</strong> Remove it if you no longer need it.</p>` : ""}
      ${removeDetails(session, name, `/admin/tokens/${escapeHtml(t.id)}/revoke`, "It loses access straight away. Pages it published stay up.")}
    </li>
    `;
  });
  const open = invites.map((invite) => {
    const name = shownName(invite.deviceLabel);
    return `<li>${ROW_OPEN}
      <h3>${bdi(name)}</h3>
      <p class="line">${accessName(fullAccess(invite.scopes))}</p>
      <p class="line">${expiresText(invite.expiresAt, now)}</p>
      <form class="cancel" method="post" action="/admin/invites/${escapeHtml(invite.id)}/cancel">${csrfInput(session)}<button type="submit">Cancel<span class="hidden"> the invite for ${bdi(name)}</span></button></form>
    </li>
    `;
  });
  const ready = view.ready
    ? `<section class="ready" aria-labelledby="ready">
    <h2 id="ready">Run this on ${bdi(view.ready.name)}</h2>
    <code class="command">${escapeHtml(view.ready.command)}</code>
    <p>It gives ${bdi(view.ready.name)} ${view.ready.full ? "full" : "read-only"} access. It works once and expires in 24 hours.</p>
    <p class="quiet">Click or tap the command to select all of it, then copy it. Waymark can't show it again after you leave this page.</p>
  </section>
  `
    : "";
  const checked = (on: boolean) => (on ? " checked" : "");
  return shell(
    session,
    "Devices",
    `<main class="desk desk-split">
  ${ready}<section>
    <header><h1>Devices</h1>${problemAlert(view.error ?? "")}<p class="quiet">${devicesSummary(active.length)}</p><a class="jump" href="#invite">Invite a computer</a></header>
    ${devices.length ? `<ul class="rows">\n    ${devices.join("")}</ul>` : ""}
    ${open.length ? `<div class="open-invites"><h2>Open invites</h2>\n    <ul class="rows">\n    ${open.join("")}</ul></div>` : ""}
  </section>
  <section class="make" id="invite">
    <h2>Invite a computer</h2>
    <form method="post" action="/admin/invites">${csrfInput(session)}
      <div class="field"><label for="name">Name</label><input id="name" name="name" value="${escapeHtml(view.name ?? "")}" required maxlength="60" autocomplete="off" placeholder="Kitchen laptop"${invalid(view.nameProblem ?? false)}></div>
      <fieldset class="pick"><legend>Access</legend>
        <label><input type="radio" name="access" value="read"${checked(!view.full)}><span><strong>Read-only</strong><span class="quiet">Can open pages but not change them</span></span></label>
        <label><input type="radio" name="access" value="full"${checked(view.full ?? false)}><span><strong>Full access</strong><span class="quiet">Can publish, change and delete every page</span></span></label>
      </fieldset>
      <button class="button" type="submit">Make invite</button>
    </form>
  </section>
</main>`,
    { current: "devices" },
  );
}

/** What an invite link shows in a browser. */
export function joinPageHtml(session: PageSession): string {
  return shell(
    session,
    "Connect a computer",
    `<main class="post" data-link="join">
  <h1>This link connects a computer</h1>
  <div class="sign">${MARK_OPEN}</div>
  <div class="words">
    <p class="lead">Use it in a terminal on that computer, not in a browser.</p>
    <p><a href="https://github.com/Onkarj012/Waymark/blob/main/docs/join.md#1-install-the-cli">Install the Waymark command</a>, then run this with the whole link in quotes:</p>
    <code class="command">waymark join 'the whole link'</code>
    <p class="quiet">Opening the link here didn't use it up. It works once, so don't share it.</p>
  </div>
</main>
${incompleteLink(`<p class="lead" role="alert">Open the whole link, or ask the owner for a new one.</p>`)}`,
  );
}

// --- passkeys -----------------------------------------------------------------------

export function passkeysPageHtml(session: PageSession, passkeys: Passkey[], rpId: string, now: string, error: string): string {
  const working = passkeys.filter((p) => p.rpId === rpId).length;
  const first = passkeys.length === 0;
  const addForm = `<form method="post" action="/admin/passkeys" data-passkey="create" data-options="/admin/passkeys/options">${csrfInput(session)}<input type="hidden" name="credential">
      <div class="field"><label for="label">Name</label><input id="label" name="label" required maxlength="60" autocomplete="off" placeholder="My laptop"></div>
      <p class="alert" role="alert"${first && error ? "" : " hidden"}>${first ? escapeHtml(error) : ""}</p>
      <button class="button" type="submit">Add passkey</button>
    </form>
    ${NO_SCRIPT}`;
  if (first) {
    return shell(
      session,
      "Passkeys",
      `<main class="post">
  <h1>Add your first passkey</h1>
  <div class="sign">
    ${MARK_OPEN}
    ${addForm}
  </div>
  <div class="words">
    <p class="lead">Next time, sign in with your fingerprint, face or device PIN.</p>
    <p class="quiet">After that, the admin passcode no longer signs you in.</p>
  </div>
</main>`,
      { current: "passkeys" },
    );
  }
  // The ones that work come first.
  const sorted = [...passkeys].sort((a, b) => Number(b.rpId === rpId) - Number(a.rpId === rpId));
  const rows = sorted.map((p) => {
    const works = p.rpId === rpId;
    const removable = working > 1 || (working === 1 && !works);
    const name = shownName(p.label);
    const note = !works
      ? `<p class="note"><strong>Made for ${escapeHtml(p.rpId)}.</strong> It doesn't work on this address.</p>`
      : removable
        ? ""
        : `<p class="note">To remove this passkey, add another one first.</p>`;
    return `<li>${works ? ROW_FULL : ROW_OPEN}
      <h2>${bdi(name)}</h2>
      <p class="line">Added ${formatAdminDate(p.createdAt)}</p>
      <p class="line">${lastUsedText(p.lastUsedAt, now)}</p>${note}
      ${removable ? removeDetails(session, name, `/admin/passkeys/${escapeHtml(p.id)}/remove`, "You won't be able to sign in with it any more.") : ""}
    </li>
    `;
  });
  return shell(
    session,
    "Passkeys",
    `<main class="desk desk-split">
  <section>
    <header><h1>Passkeys</h1>${error ? `<p class="alert" role="alert">${escapeHtml(error)}</p>` : ""}<p class="quiet">${passkeysSummary(working, passkeys.length)}</p><a class="jump" href="#add">Add a passkey</a></header>
    <ul class="rows">
    ${rows.join("")}</ul>
  </section>
  <section class="make" id="add">
    <h2>Add a passkey</h2>
    ${addForm}
    <p class="quiet">Your device will ask for your fingerprint, face or PIN.</p>
  </section>
</main>`,
    { current: "passkeys" },
  );
}

// --- problems -----------------------------------------------------------------------

export function problemPageHtml(session: PageSession, title: string, message: string): string {
  return shell(
    session,
    title,
    `<main class="post">
  <h1>${escapeHtml(title)}</h1>
  <div class="sign">${MARK_CLOSED}</div>
  <div class="words">
    <p class="lead" role="alert">${escapeHtml(message)}</p>
    ${session.signedIn ? SEE_DEVICES : `<a class="button button-plain" href="/admin/login">Go to sign in</a>`}
  </div>
</main>`,
  );
}

// --- wording ------------------------------------------------------------------------

/** When the device list starts suggesting to remove a computer. */
const IDLE_AFTER_DAYS = 30;

// Characters that can hide in a name, or turn the text around it. This leaves out
// U+200C and U+200D, which some scripts and emoji need.
const INVISIBLE = /[\u00ad\u061c\u115f\u1160\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufeff\uffa0]/gu;

/** Returns a name as one line without invisible characters, or nothing if no
 * visible character is left. cleanName() in owner_pages.go does the same. */
export function cleanName(name: string): string {
  // Before the spaces, because \s matches U+FEFF too.
  const clean = name.replace(INVISIBLE, "").replace(/[\s\p{Cc}]+/gu, " ").trim();
  return /[\p{L}\p{N}\p{P}\p{S}]/u.test(clean) ? clean : "";
}

/** The name for a page. The CLI and other clients choose it. */
const shownName = (name: string) => cleanName(name) || "Unnamed";
const bdi = (name: string) => `<bdi>${escapeHtml(name)}</bdi>`;
const fullAccess = (scopes: string) => scopes.split(/\s+/).includes("pages:write");

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

/** Counts calendar days in UTC, because the server doesn't know the owner's time zone. */
const daysSince = (then: string, now: string) =>
  Math.floor(Date.parse(now) / DAY_MS) - Math.floor(Date.parse(then) / DAY_MS);

export function lastUsedText(at: string | null, now: string): string {
  if (!at) return "Not used yet";
  const days = daysSince(at, now);
  if (days < 1) return "Last used today";
  if (days === 1) return "Last used yesterday";
  return `Last used ${days < 7 ? `${days} days ago` : formatAdminDate(at)}`;
}

export function requestedText(at: string, now: string): string {
  const minutes = Math.floor((Date.parse(now) - Date.parse(at)) / MINUTE_MS);
  if (minutes < 1) return "Just now";
  return minutes === 1 ? "1 minute ago" : `${minutes} minutes ago`;
}

/** Allows a minute, so an invite made just now has 24 hours left. */
export function expiresText(at: string, now: string): string {
  const hours = Math.floor((Date.parse(at) - Date.parse(now) + MINUTE_MS) / (60 * MINUTE_MS));
  if (hours < 1) return "Expires in less than an hour";
  return hours === 1 ? "Expires in 1 hour" : `Expires in ${hours} hours`;
}

export function countWord(n: number): string {
  return ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"][n] ?? String(n);
}

function devicesSummary(count: number): string {
  if (count === 0) return "No computer can use your Waymark yet.";
  if (count === 1) return "This computer can use your Waymark.";
  return `These ${countWord(count)} computers can use your Waymark.`;
}

function passkeysSummary(working: number, total: number): string {
  if (working === 0) {
    return total === 1 ? "This one doesn't sign you in at this address." : "None of these sign you in at this address.";
  }
  if (working < total) {
    if (working === 1) return "One of these signs you in at this address.";
    const word = countWord(working);
    return `${word[0]!.toUpperCase()}${word.slice(1)} of these sign you in at this address.`;
  }
  if (total === 1) return "This signs you in as the owner.";
  return `${total === 2 ? "Either" : "Any"} of these signs you in as the owner.`;
}
