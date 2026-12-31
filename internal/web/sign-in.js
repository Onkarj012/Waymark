// Runs the passkey prompt and the owner link page. The Go server and the
// Workers port both serve this exact file at /admin/sign-in.js.
(() => {
  "use strict";

  const alertBox = document.querySelector("[role=alert]");
  const show = (message) => {
    alertBox.textContent = message;
    alertBox.hidden = message === "";
  };

  const toBytes = (text) =>
    Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  const toText = (buffer) =>
    btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

  async function fetchOptions(form) {
    const response = await fetch(form.dataset.options, {
      method: "POST",
      body: new URLSearchParams({ csrf: form.elements.csrf.value }),
    });
    // A signed-out owner is redirected to the sign-in page instead of getting JSON.
    if (response.redirected) throw new Error("You have been signed out. Reload this page and sign in again.");
    const body = await response.json();
    if (!response.ok) throw new Error(body.error);
    return body;
  }

  async function runPasskeyPrompt(form) {
    const creating = form.dataset.passkey === "create";
    const publicKey = await fetchOptions(form);
    publicKey.challenge = toBytes(publicKey.challenge);
    if (publicKey.user) publicKey.user.id = toBytes(publicKey.user.id);
    for (const entry of publicKey.excludeCredentials ?? []) entry.id = toBytes(entry.id);

    const credential = creating
      ? await navigator.credentials.create({ publicKey })
      : await navigator.credentials.get({ publicKey });
    const answer = credential.response;
    const response = { clientDataJSON: toText(answer.clientDataJSON) };
    if (creating) {
      response.attestationObject = toText(answer.attestationObject);
    } else {
      response.authenticatorData = toText(answer.authenticatorData);
      response.signature = toText(answer.signature);
      if (answer.userHandle) response.userHandle = toText(answer.userHandle);
    }
    return JSON.stringify({
      id: credential.id,
      rawId: toText(credential.rawId),
      type: credential.type,
      response,
      clientExtensionResults: {},
    });
  }

  function explain(error, creating) {
    switch (error.name) {
      case "NotAllowedError":
        return creating
          ? "No passkey was added. The prompt was closed or timed out. Try again."
          : "No passkey was used. The prompt was closed or timed out. Try again.";
      case "InvalidStateError":
        return "This device already has a passkey for Waymark.";
      case "SecurityError":
        return "Passkeys don't work on this address. They need a domain name and HTTPS.";
      case "NotSupportedError":
        return "This device can't make a passkey that Waymark accepts.";
      case "TypeError":
      case "SyntaxError":
        return "Waymark didn't answer as expected. Check your connection and try again.";
      default:
        return error.message;
    }
  }

  for (const form of document.querySelectorAll("form[data-passkey]")) {
    const button = form.querySelector("button");
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      show("");
      if (!window.PublicKeyCredential) {
        show("This browser can't use passkeys here. Try another browser, or use an owner link.");
        return;
      }
      button.disabled = true;
      try {
        form.elements.credential.value = await runPasskeyPrompt(form);
        form.submit();
      } catch (error) {
        show(explain(error, form.dataset.passkey === "create"));
        button.disabled = false;
        button.focus();
      }
    });
    // The back button can restore the page with its button still disabled.
    window.addEventListener("pageshow", () => { button.disabled = false; });
  }

  // Signing in replaces the session, so a double click's second post would be
  // refused, and the browser would show that refusal instead of the first answer.
  let sent = false;
  document.addEventListener("submit", (event) => {
    if (event.defaultPrevented) return;
    if (sent) event.preventDefault();
    sent = true;
  });
  window.addEventListener("pageshow", () => { sent = false; });

  // The secret sits after "#", which browsers never send. Opening the page
  // changes nothing: only pressing the button posts the secret.
  const linkForm = document.querySelector("form[data-owner-link]");
  if (linkForm) {
    const button = linkForm.querySelector("button");
    const readSecret = () => {
      const secret = location.hash.slice(1);
      linkForm.elements.secret.value = secret;
      button.disabled = secret === "";
      return secret;
    };
    if (!readSecret() && alertBox.hidden) {
      show("This link is incomplete. Open the whole link, or make a new one.");
    }
    window.addEventListener("hashchange", () => { if (readSecret()) show(""); });
  }
})();
