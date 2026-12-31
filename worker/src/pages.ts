// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// The pages people see, in German like the service: /admin for the operator, /setup/<name> for a customer, and the
// steps of the sign-in.

import { randomCode, unbase64 } from "./crypto.ts";
import { FONT, LOGO, PHOTO } from "./page-assets.ts";

// Colors and type come from leingruber.com/ads-pilot, always dark like there.
const STYLE = `
  @font-face { font-family: Archivo; font-weight: 100 900; font-stretch: 62% 125%; font-display: swap; src: url(/assets/archivo.woff2) format("woff2"); }
  :root { color-scheme: dark; --bg: #101010; --soft: #1a1a1a; --field: #0b0b0b; --fg: #f3f1ee; --muted: #a8a4a0; --line: #2a2a2a; --edge: #55514e; --brand: #12823a; --good: #3ecb6a; --bad: #ef7a6b; }
  * { box-sizing: border-box; }
  html { -webkit-text-size-adjust: 100%; }
  body { margin: 0; min-height: 100vh; min-height: 100svh; display: flex; flex-direction: column; background: var(--bg); color: var(--fg); font: 17px/1.55 Archivo, -apple-system, "Segoe UI", Helvetica, Arial, sans-serif; -webkit-font-smoothing: antialiased; }
  .top, main { position: relative; width: 100%; max-width: 768px; margin: 0 auto; padding: 0 24px; }
  .top { display: flex; justify-content: space-between; align-items: center; gap: 16px; height: 72px; }
  .logo-name { display: flex; align-items: center; gap: 10px; font-size: 22px; font-weight: 800; font-stretch: 78%; letter-spacing: -.01em; } .logo-name svg { width: 28px; height: 28px; }
  .top nav { display: flex; gap: 6px; font-size: 13px; font-weight: 600; letter-spacing: .06em; color: var(--muted); } .top nav a { padding: 10px 8px; text-decoration: none; } .top nav a:hover, .top nav [aria-current] { color: var(--fg); } .top nav [aria-current] { box-shadow: inset 0 -2px var(--good); }
  main { padding-top: 40px; padding-bottom: 80px; }
  h1, h2 { font-weight: 800; font-stretch: 78%; letter-spacing: -.015em; text-wrap: balance; overflow-wrap: break-word; }
  h1 { font-size: clamp(38px, 6vw, 54px); line-height: 1.02; margin: 0 0 18px; } h1:focus { outline: none; }
  h2 { font-size: 26px; line-height: 1.15; margin: 48px 0 10px; }
  p, ol { margin: 0 0 14px; } ol { padding-left: 22px; } li { margin-bottom: 8px; }
  .lead { font-size: 19px; line-height: 1.5; color: var(--muted); margin-bottom: 24px; } .lead b { color: var(--fg); overflow-wrap: anywhere; }
  .muted, label small { color: var(--muted); font-size: 15px; }
  a { color: inherit; text-underline-offset: 3px; text-decoration-color: var(--edge); } a:hover { text-decoration-color: currentColor; }
  code { display: inline-block; max-width: 100%; background: var(--field); border: 1px solid var(--line); border-radius: 4px; padding: 8px 12px; margin-top: 6px; font: 14px/1.5 ui-monospace, "SF Mono", Menlo, Consolas, monospace; overflow-wrap: anywhere; user-select: all; }
  label { display: block; margin: 22px 0 0; font-weight: 600; } label small { display: block; font-weight: 400; }
  input, textarea { display: block; width: 100%; margin-top: 8px; padding: 12px 14px; font: inherit; font-weight: 400; color: var(--fg); background: var(--field); border: 1px solid var(--edge); border-radius: 4px; } textarea { resize: vertical; }
  input:hover, textarea:hover { border-color: var(--muted); } ::placeholder { color: #8b8783; opacity: 1; }
  button, .button { display: inline-flex; align-items: center; justify-content: center; gap: 12px; font: inherit; font-size: 16px; font-weight: 600; line-height: 1.2; min-height: 46px; padding: 10px 20px; border-radius: 4px; border: 1px solid var(--edge); background: transparent; color: var(--fg); text-decoration: none; cursor: pointer; transition: background .15s, border-color .15s; }
  button:hover, .button:hover { border-color: var(--fg); }
  button.main, .button.main { background: var(--brand); border-color: var(--brand); color: #fff; } button.main:hover, .button.main:hover { background: #0f7033; border-color: #0f7033; }
  button.main:not(.row *) { margin-top: 28px; }
  button:disabled { opacity: .45; cursor: default; }
  :focus-visible { outline: 3px solid var(--good); outline-offset: 2px; }
  .bad { color: var(--bad); } .good { color: var(--good); }
  .box { background: var(--soft); border-radius: 4px; padding: 22px 24px; margin: 16px 0; } .box.new { border-top: 3px solid var(--good); border-radius: 0 0 4px 4px; }
  .box > h2 { margin-top: 0; } .box > b { font-size: 19px; overflow-wrap: anywhere; }
  .row { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 16px; } .row.end { margin-top: 32px; }
  .box > .bad { margin-top: 18px; } .box > input + button { margin-top: 12px; }
  .facts { list-style: none; margin: 32px 0 0; padding: 0; } .facts li { margin: 0; padding: 16px 0; border-top: 1px solid var(--line); } .facts b { display: block; } .facts span { color: var(--muted); font-size: 16px; } .facts span b { display: inline; color: var(--fg); }
  .steps { list-style: none; padding: 0; margin: 32px 0 0; counter-reset: step; }
  .steps > li { counter-increment: step; position: relative; margin: 0; padding: 3px 0 26px 52px; }
  .steps > li::before { content: counter(step); position: absolute; left: 0; top: 0; width: 32px; height: 32px; border-radius: 50%; box-shadow: inset 0 0 0 1px var(--edge); text-align: center; font-size: 15px; font-weight: 700; line-height: 32px; }
  .steps > li:not(:last-child)::after { content: ""; position: absolute; left: 15px; top: 38px; bottom: 6px; width: 2px; background: var(--line); }
  .steps > li.done::before { content: "\\2713"; background: var(--brand); box-shadow: none; color: #fff; } .steps > li.done::after { background: var(--brand); }
  .steps > li.now::before { box-shadow: inset 0 0 0 2px var(--good); color: var(--good); }
  .steps:not(.text) > li > b { display: block; } .steps > li > span { color: var(--muted); font-size: 15px; }
  .steps h2 { margin: 0 0 10px; padding-top: 1px; } .steps.long > li { padding-bottom: 40px; }
  .foot { margin-top: 48px; padding-top: 24px; border-top: 1px solid var(--line); }
  [hidden] { display: none !important; }

  /* Short pages: the photo of the website, above on a phone, on the right on a computer */
  .photo-side { position: absolute; inset: 0 0 auto; height: 240px; background: linear-gradient(to top, var(--bg), #10101066 60%, #10101099), url(/assets/photo.webp) 30% 30% / cover; }
  .split main { padding-top: 136px; }
  @media (min-width: 960px) {
    .split .photo-side { position: fixed; inset: 0 0 0 54%; height: auto; background: linear-gradient(to right, var(--bg), #10101040 40%, #10101026), url(/assets/photo.webp) 22% 40% / cover; }
    .split .top, .split main { max-width: none; margin: 0; padding-left: max(48px, calc(50vw - 640px)); } .split main { width: 54%; padding-right: 64px; margin: auto 0; padding-top: 40px; }
    .split .top { padding-right: 48px; } .split .top nav { color: #fff; background: #101010b3; padding: 0 6px; border-radius: 4px; }
  }
  @media (max-width: 480px) { .top, main { padding-left: 20px; padding-right: 20px; } .box { padding: 20px; } .row > button, .row > .button { flex: 1 1 auto; } }
  @media (prefers-reduced-motion: reduce) { * { transition: none !important; } }
`;

export type Lang = "de" | "en";

export interface Page {
  title: string;
  body: string;
  lang?: Lang;
  script?: string;
  /** Only for this page */
  style?: string;
  /** Next to the logo, e.g. the choice of language */
  nav?: string;
  /** With the photo, for pages with little text */
  photo?: boolean;
}

export const shell = (nonce: string, { title, body, lang = "de", script = "", style = "", nav = "", photo = false }: Page) => `<!doctype html>
<html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><meta name="theme-color" content="#101010"><title>${title}</title><link rel="icon" href="/assets/logo.svg" type="image/svg+xml">
<link rel="preload" href="/assets/archivo.woff2" as="font" type="font/woff2" crossorigin><style nonce="${nonce}">${STYLE}${style}</style></head>
<body${photo ? ' class="split"><div class="photo-side"></div>' : ">"}<header class="top"><span class="logo-name">${LOGO.replace("<svg ", '<svg aria-hidden="true" ')}ads-pilot</span>${nav}</header>
<main>${body}</main>${script && `<script nonce="${nonce}">${script}</script>`}</body></html>`;

/** A page as an answer. It may only use its own style and script, and files of this server. images: more sources for images */
export function html(page: (nonce: string) => string, status = 200, images = ""): Response {
  const nonce = randomCode();
  return new Response(page(nonce), {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      // No rule for form-action: browsers would apply it to the way from our form on to Google, too.
      "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; font-src 'self'; ` +
        `img-src ${images}'self'; base-uri 'none'; frame-ancestors 'none'`,
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

/** Font, photo and logo of the pages. null: not one of them */
export function asset(path: string): Response | null {
  const file = (body: BodyInit, type: string) => new Response(body, { headers: { "content-type": type, "cache-control": "public, max-age=604800", "x-content-type-options": "nosniff" } });
  switch (path) {
    case "/assets/archivo.woff2": return file(unbase64(FONT), "font/woff2");
    case "/assets/photo.webp": return file(unbase64(PHOTO), "image/webp");
    case "/assets/logo.svg": return file(LOGO, "image/svg+xml");
    default: return null;
  }
}

export interface Link { label: string; url: string }
export const CONNECTORS: Link = { label: "Konnektoren in Claude öffnen", url: "https://claude.ai/customize/connectors" };

/** One sentence and what to do next. Only fixed texts, nothing from the request. */
export const messagePage = (title: string, text: string, link?: Link, lang: Lang = "de") => (nonce: string) => shell(nonce, { title, lang, photo: true, body: `
<h1>${title}</h1><p class="lead">${text}</p>${link ? `<div class="row end"><a class="button main" href="${link.url}">${link.label}</a></div>` : ""}` });

// What people see who open an address of this server that is not a page. Programs get one line of text.
const PLAIN = {
  running: { status: 200, text: "ads-pilot is running.", en: ["ads-pilot is running", "This server connects Claude with Google Ads. There is nothing to do on this page."],
    de: ["ads-pilot läuft", "Dieser Server verbindet Claude mit Google Ads. Auf dieser Seite gibt es nichts zu tun."] },
  missing: { status: 404, text: "Not found", en: ["Page not found", "There is nothing at this address. Please check the link."],
    de: ["Seite nicht gefunden", "Unter dieser Adresse gibt es nichts. Bitte prüfen Sie den Link."] },
  busy: { status: 429, text: "Too many requests", en: ["One moment please", "That was a lot of requests in a short time. Please try again in a minute."],
    de: ["Einen Moment bitte", "Das waren zu viele Anfragen in kurzer Zeit. Bitte versuchen Sie es in einer Minute noch einmal."] },
  closed: { status: 403, text: "This server is not set up or is blocked.", en: ["No access at the moment", "This access is not set up yet or is blocked. Please ask the person who gave you the address."],
    de: ["Zurzeit kein Zugang", "Dieser Zugang ist noch nicht eingerichtet oder gesperrt. Bitte fragen Sie die Person, von der Sie die Adresse haben."] },
  broken: { status: 500, text: "This server is not set up correctly. See the log.", en: ["Something is wrong here", "This server is not set up correctly. Please tell its operator."],
    de: ["Hier stimmt etwas nicht", "Dieser Server ist nicht richtig eingerichtet. Bitte sagen Sie dem Betreiber Bescheid."] },
};

export function plain(request: Request, kind: keyof typeof PLAIN, link?: { url: string; en: string; de: string }): Response {
  const { status, text, ...titles } = PLAIN[kind];
  if (!request.headers.get("accept")?.includes("text/html")) return new Response(`${text}\n`, { status });
  const lang: Lang = /^de\b/i.test(request.headers.get("accept-language") ?? "") ? "de" : "en";
  const [title, sentence] = titles[lang];
  return html(messagePage(title, sentence, link && { url: link.url, label: link[lang] }, lang), status);
}

/** action, attempt and host come from this server, not from the request. */
export const consentPage = (action: string, attempt: string, host: string) => (nonce: string) => shell(nonce, { title: "Ads-Pilot verbinden", photo: true, body: `
<h1>Ads-Pilot mit ${host.startsWith("claude.") ? "Claude" : "Claude&nbsp;Code"} verbinden?</h1>
<p class="lead">Danach fragt Google, ob Ads-Pilot auf Ihr Google Ads zugreifen darf. Bitte dort das Häkchen für Google Ads setzen.</p>
<ul class="facts">
  <li><b>Lesen</b><span>Geht dann in allen Ihren Konten.</span></li>
  <li><b>Ändern</b><span>Geht erst, wenn Sie ein Konto im Gespräch freigeben, und Claude zeigt jede Änderung vorher.</span></li>
  <li><b>Danach</b><span>Sie kehren zurück zu <b>${host}</b>.${host.startsWith("claude.") ? "" : " Das ist ein Programm auf diesem Computer. Nur weiter, wenn Sie die Verbindung gerade selbst gestartet haben."}</span></li>
</ul>
<form method="post" action="${action}">
  <input type="hidden" name="attempt" value="${attempt}">
  <div class="row"><button class="main" name="answer" value="yes">Weiter zu Google</button><button name="answer" value="no">Abbrechen</button></div>
</form>` });

/** url: the customer's address on this server, made of checked characters only */
export const setupPage = (url: string) => (nonce: string) => shell(nonce, { title: "Ads-Pilot einrichten", body: `
<div id="form">
  <h1>Ads-Pilot einrichten</h1>
  <p class="lead">Sie verbinden Ihr eigenes Google-Projekt mit Ads-Pilot. Das dauert beim ersten Mal etwa 15 Minuten.</p>

  <form><ol class="steps long">
  <li><h2>Google-Projekt anlegen</h2>
  <p>Melden Sie sich in der <a href="https://console.cloud.google.com" target="_blank" rel="noreferrer">Google Cloud Console</a>
  mit dem Konto an, das Zugriff auf Ihr Google Ads hat. Die
  <a href="https://github.com/tbx/ads-pilot-mcp/blob/main/docs/setup.md" target="_blank" rel="noreferrer">Anleitung (Englisch)</a>
  zeigt in Schritt 1 und in Schritt 2 bis c), wo Sie klicken.</p></li>

  <li><h2>Client erstellen</h2>
  <ol>
    <li>Im Projekt <b>Clients</b> und dann <b>Client erstellen</b> wählen.</li>
    <li>Anwendungstyp: <b>Webanwendung</b>.</li>
    <li>Als autorisierte Weiterleitungs-URI genau das hier eintragen:<br><code>${url}/auth/callback</code></li>
  </ol></li>

  <li><h2>Werte hier eintragen</h2>
    <label>Client-ID<input name="clientId" required autocomplete="off" placeholder="….apps.googleusercontent.com"></label>
    <label>Clientschlüssel<small>Wird verschlüsselt gespeichert und nie wieder angezeigt.</small>
      <input name="clientSecret" type="password" required autocomplete="off"></label>
    <label>Wer darf sich anmelden?<small>E-Mail-Adressen der Google-Konten, eine pro Zeile. Alle sehen dasselbe Änderungsprotokoll.</small>
      <textarea name="users" rows="3" required></textarea></label>
    <label>Tagesbudget, ab dem Ads-Pilot extra nachfragt<small>Pro Kampagne, in der Währung des Kontos. Kann leer bleiben.</small>
      <input name="maxDailyBudget" inputmode="decimal"></label>
    <button class="main">Speichern</button>
    <p id="error" class="bad" role="alert"></p></li>
  </ol></form>
</div>
<div id="done" hidden>
  <h1 tabindex="-1">Gespeichert</h1>
  <p class="lead">Jetzt noch Ads-Pilot in Claude hinzufügen:</p>
  <ol class="steps text">
    <li><a href="https://claude.ai/customize/connectors" target="_blank" rel="noreferrer">Konnektoren in Claude</a> öffnen, dann
      <b>Hinzufügen</b> und <b>Benutzerdefinierten Konnektor hinzufügen</b>.</li>
    <li>Diese Adresse eintragen, Anmeldung <b>OAuth</b>:<br><code id="connector"></code></li>
    <li>Mit Google anmelden und auf der Google-Seite das Häkchen für Google Ads setzen.</li>
    <li>In Claude fragen: „Zeig mein Ads-Pilot-Profil“.</li>
  </ol>
  <p class="muted">Jedes Google-Ads-Konto ist zuerst gesperrt. Claude fragt einmal pro Konto, bevor es dort etwas ändern darf.
  Den Zugriff beenden können Sie jederzeit in Ihrem
  <a href="https://myaccount.google.com/connections" target="_blank" rel="noreferrer">Google-Konto</a>.</p>
</div>`, script: `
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
});` });

export const adminPage = (nonce: string) => shell(nonce, { title: "Ads-Pilot Kunden", body: `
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
  <div id="link" class="box new" hidden><b>Einrichtungslink für <span></span></b>
    <p class="muted">Nur dem Kunden schicken. Gilt 14 Tage und funktioniert einmal. Er wird nur jetzt angezeigt.</p><code></code></div>
  <div id="list"></div>
</div>
<p id="error" class="bad" role="alert"></p>`, script: `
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
  const name = $("#add input").value.trim(); showLink(name, (await call("POST", "", { name })).link); $("#add input").value = ""; await show(); }); };` });
