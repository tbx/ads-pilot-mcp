// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// The pages people see, in German like the service: /admin for the operator, /setup/<name> for a customer, and the
// steps of the sign-in.

import { randomCode } from "./crypto.ts";

const STYLE = `
  :root { color-scheme: dark; --bg: #101010; --soft: #1a1a1a; --fg: #f3f1ee; --muted: #a8a4a0; --line: #3a3a3a; --brand: #12823a; --bad: #ef7a6b; }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--fg); font: 17px/1.55 -apple-system, "Segoe UI", Helvetica, Arial, sans-serif; }
  main { max-width: 680px; margin: 0 auto; padding: 48px 24px 80px; }
  h1 { font-size: 30px; line-height: 1.2; margin: 0 0 12px; }
  h2 { font-size: 20px; margin: 40px 0 8px; }
  p, ol { margin: 0 0 14px; } ol { padding-left: 22px; } li { margin-bottom: 8px; }
  .muted, label small { color: var(--muted); font-size: 15px; }
  a { color: inherit; }
  code { background: var(--soft); border: 1px solid var(--line); border-radius: 4px; padding: 2px 6px; font-size: 14px; overflow-wrap: anywhere; user-select: all; }
  label { display: block; margin: 18px 0 0; font-weight: 600; } label small { display: block; font-weight: 400; }
  input, textarea { width: 100%; margin-top: 6px; padding: 12px; font: inherit; color: var(--fg); background: var(--soft); border: 1px solid var(--line); border-radius: 4px; }
  button { font: inherit; font-weight: 600; min-height: 44px; padding: 8px 18px; border-radius: 4px; border: 1px solid var(--line); background: transparent; color: var(--fg); cursor: pointer; }
  button.main { background: var(--brand); border-color: var(--brand); color: #fff; margin-top: 24px; }
  button.next { margin-top: 24px; }
  button:disabled { opacity: .5; cursor: default; }
  :focus-visible { outline: 3px solid var(--brand); outline-offset: 2px; }
  .bad { color: var(--bad); } .box { border: 1px solid var(--line); border-radius: 6px; padding: 18px; margin: 18px 0; }
  .row { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 12px; }
  .box > .bad { margin-top: 18px; } .box > input + button { margin-top: 12px; }
  [hidden] { display: none !important; }
`;

export const shell = (nonce: string, title: string, body: string, script = "", lang = "de", style = "") => `<!doctype html>
<html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>${title}</title><style nonce="${nonce}">${STYLE}${style}</style></head>
<body><main>${body}</main>${script && `<script nonce="${nonce}">${script}</script>`}</body></html>`;

/** A page as an answer. It may only use its own style and script. */
export function html(page: (nonce: string) => string, status = 200, alsoAllowed = ""): Response {
  const nonce = randomCode();
  return new Response(page(nonce), {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      // No rule for form-action: browsers would apply it to the way from our form on to Google, too.
      "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; ${alsoAllowed}` +
        "base-uri 'none'; frame-ancestors 'none'",
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

/** One sentence and what to do next. Only fixed texts, nothing from the request. */
export const messagePage = (title: string, text: string) => (nonce: string) => shell(nonce, title, `<h1>${title}</h1><p>${text}</p>`);

/** action, attempt and host come from this server, not from the request. */
export const consentPage = (action: string, attempt: string, host: string) => (nonce: string) => shell(nonce, "Ads-Pilot verbinden", `
<h1>Ads-Pilot mit ${host.startsWith("claude.") ? "Claude" : "Claude Code"} verbinden?</h1>
<p>Danach fragt Google, ob Ads-Pilot auf Ihr Google Ads zugreifen darf. Bitte dort das Häkchen für Google Ads setzen.</p>
<p>Lesen geht dann in allen Ihren Konten. Ändern geht erst, wenn Sie ein Konto im Gespräch freigeben, und Claude zeigt jede Änderung vorher.</p>
<p class="muted">Sie kehren danach zurück zu: <b>${host}</b>${host.startsWith("claude.") ? "" : ". Das ist ein Programm auf diesem Computer. Nur weiter, wenn Sie die Verbindung gerade selbst gestartet haben."}</p>
<form method="post" action="${action}">
  <input type="hidden" name="attempt" value="${attempt}">
  <div class="row"><button class="main" name="answer" value="yes">Weiter zu Google</button><button class="next" name="answer" value="no">Abbrechen</button></div>
</form>`);

/** url: the customer's address on this server, made of checked characters only */
export const setupPage = (url: string) => (nonce: string) => shell(nonce, "Ads-Pilot einrichten", `
<div id="form">
  <h1>Ads-Pilot einrichten</h1>
  <p>Sie verbinden Ihr eigenes Google-Projekt mit Ads-Pilot. Das dauert beim ersten Mal etwa 15 Minuten.</p>

  <h2>1. Google-Projekt anlegen</h2>
  <p>Melden Sie sich in der <a href="https://console.cloud.google.com" target="_blank" rel="noreferrer">Google Cloud Console</a>
  mit dem Konto an, das Zugriff auf Ihr Google Ads hat. Die
  <a href="https://github.com/tbx/ads-pilot-mcp/blob/main/docs/setup.md" target="_blank" rel="noreferrer">Anleitung (Englisch)</a>
  zeigt in Schritt 1 und in Schritt 2 bis c), wo Sie klicken.</p>

  <h2>2. Client erstellen</h2>
  <ol>
    <li>Im Projekt <b>Clients</b> und dann <b>Client erstellen</b> wählen.</li>
    <li>Anwendungstyp: <b>Webanwendung</b>.</li>
    <li>Als autorisierte Weiterleitungs-URI genau das hier eintragen:<br><code>${url}/auth/callback</code></li>
  </ol>

  <h2>3. Werte hier eintragen</h2>
  <form>
    <label>Client-ID<input name="clientId" required autocomplete="off" placeholder="….apps.googleusercontent.com"></label>
    <label>Clientschlüssel<small>Wird verschlüsselt gespeichert und nie wieder angezeigt.</small>
      <input name="clientSecret" type="password" required autocomplete="off"></label>
    <label>Wer darf sich anmelden?<small>E-Mail-Adressen der Google-Konten, eine pro Zeile. Alle sehen dasselbe Änderungsprotokoll.</small>
      <textarea name="users" rows="3" required></textarea></label>
    <label>Tagesbudget, ab dem Ads-Pilot extra nachfragt<small>Pro Kampagne, in der Währung des Kontos. Kann leer bleiben.</small>
      <input name="maxDailyBudget" inputmode="decimal"></label>
    <button class="main">Speichern</button>
    <p id="error" class="bad" role="alert"></p>
  </form>
</div>
<div id="done" hidden>
  <h1 tabindex="-1">Gespeichert</h1>
  <p>Jetzt noch Ads-Pilot in Claude hinzufügen:</p>
  <ol>
    <li><a href="https://claude.ai/customize/connectors" target="_blank" rel="noreferrer">Konnektoren in Claude</a> öffnen, dann
      <b>Hinzufügen</b> und <b>Benutzerdefinierten Konnektor hinzufügen</b>.</li>
    <li>Diese Adresse eintragen, Anmeldung <b>OAuth</b>:<br><code id="connector"></code></li>
    <li>Mit Google anmelden und auf der Google-Seite das Häkchen für Google Ads setzen.</li>
    <li>In Claude fragen: „Zeig mein Ads-Pilot-Profil“.</li>
  </ol>
  <p class="muted">Jedes Google-Ads-Konto ist zuerst gesperrt. Claude fragt einmal pro Konto, bevor es dort etwas ändern darf.
  Den Zugriff beenden können Sie jederzeit in Ihrem
  <a href="https://myaccount.google.com/connections" target="_blank" rel="noreferrer">Google-Konto</a>.</p>
</div>`, `
const code = location.hash.slice(1), form = document.querySelector("form"), error = document.getElementById("error");
if (!code) error.textContent = "Der Link ist unvollständig. Bitte den ganzen Link öffnen, den Sie bekommen haben.";
form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = form.querySelector("button");
  button.disabled = true; error.textContent = "";
  try {
    const response = await fetch(location.pathname, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, ...Object.fromEntries(new FormData(form)) }) });
    if (response.status === 429) throw new Error("Zu viele Versuche. Bitte eine Minute warten.");
    const answer = await response.json();
    if (!response.ok) throw new Error(answer.error);
    document.getElementById("connector").textContent = answer.connector;
    document.getElementById("form").hidden = true;
    document.getElementById("done").hidden = false;
    document.querySelector("#done h1").focus();
    history.replaceState(null, "", location.pathname);
  } catch (e) { error.textContent = e.message; }
  button.disabled = false;
});`);

export const adminPage = (nonce: string) => shell(nonce, "Ads-Pilot Kunden", `
<h1>Kunden</h1>
<form id="login">
  <label>Zugangsschlüssel<small>Der Wert von ADMIN_TOKEN.</small><input type="password" autocomplete="current-password" required></label>
  <button class="main">Anmelden</button>
</form>
<div id="content" hidden>
  <form id="add">
    <label>Neuer Kunde<small>Kürzel, z. B. „baeckerei-nord“. Es steht in der Adresse und lässt sich nicht ändern.</small><input required></label>
    <button class="main">Anlegen</button>
  </form>
  <div id="link" class="box" hidden><b>Einrichtungslink für <span></span></b>
    <p class="muted">Nur dem Kunden schicken. Gilt 14 Tage und funktioniert einmal. Er wird nur jetzt angezeigt.</p><code></code></div>
  <div id="list"></div>
</div>
<p id="error" class="bad" role="alert"></p>`, `
const $ = (selector) => document.querySelector(selector);
const STATUS = { waiting: "wartet auf Einrichtung", active: "aktiv", blocked: "gesperrt" };
let token = "";
async function call(method, path = "", body) {
  $("#error").textContent = "";
  const response = await fetch("/admin/customers" + path, { method, headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: body && JSON.stringify(body) });
  if (response.status === 429) throw new Error("Zu viele Anfragen. Bitte eine Minute warten.");
  const answer = await response.json();
  if (!response.ok) throw new Error(answer.error);
  return answer;
}
const run = (task) => task().catch((e) => { $("#error").textContent = e.message; });
function showLink(name, link) { $("#link span").textContent = name; $("#link code").textContent = link; $("#link").hidden = false; }
function button(label, action) {
  const b = document.createElement("button"); b.textContent = label;
  b.onclick = () => run(async () => { await action(); await show(); });
  return b;
}
function removeButton(name) {
  // Asks for the name instead of a browser dialog: deleting cannot be undone.
  const b = document.createElement("button"); b.textContent = "Löschen";
  b.onclick = () => {
    const input = document.createElement("input"); input.setAttribute("aria-label", "Kürzel zur Bestätigung"); input.placeholder = name;
    const text = document.createElement("p"); text.className = "bad";
    text.textContent = "Löscht Anmeldungen und Änderungsprotokoll endgültig. Zur Bestätigung das Kürzel eintippen:";
    const yes = button("Endgültig löschen", () => call("DELETE", "/" + name)); yes.disabled = true;
    input.oninput = () => { yes.disabled = input.value !== name; };
    b.closest(".box").append(text, input, yes); b.disabled = true; input.focus();
  };
  return b;
}
async function show() {
  const customers = await call("GET");
  $("#list").replaceChildren(...customers.map(({ name, status, users }) => {
    const box = document.createElement("div"); box.className = "box";
    const title = document.createElement("b"); title.textContent = name;
    const info = document.createElement("div"); info.className = "muted";
    info.textContent = STATUS[status] + (users.length ? " · " + users.join(", ") : "");
    const row = document.createElement("div"); row.className = "row";
    row.append(button("Neuer Einrichtungslink", async () => showLink(name, (await call("POST", "/" + name + "/link")).link)),
      status === "blocked" ? button("Entsperren", () => call("POST", "/" + name + "/unblock")) : button("Sperren", () => call("POST", "/" + name + "/block")),
      removeButton(name));
    box.append(title, info, row);
    return box;
  }));
}
$("#login").onsubmit = (event) => { event.preventDefault(); run(async () => {
  token = $("#login input").value.trim(); await show(); $("#login").hidden = true; $("#content").hidden = false; }); };
$("#add").onsubmit = (event) => { event.preventDefault(); run(async () => {
  const name = $("#add input").value.trim(); showLink(name, (await call("POST", "", { name })).link); $("#add input").value = ""; await show(); }); };`);
