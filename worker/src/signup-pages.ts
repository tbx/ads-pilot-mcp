// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// The pages of the sign-up, in German and English. The operator's list is in German like /admin.
// They show what people entered, so every such value goes through safe().

import { type Lang, shell } from "./pages.ts";
import type { Operator, SignUp } from "./signup.ts";

export type { Lang };

const safe = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const pick = (lang: Lang) => (en: string, de: string) => (lang === "de" ? de : en);

const STYLE = `
  .google { background: #fff; border-color: #fff; color: #1f1f1f; margin: 4px 0 14px; padding: 12px 22px; } .google:hover { background: #e9e7e4; border-color: #e9e7e4; }
  .saved { display: flex; align-items: center; gap: 10px; margin-top: 20px; font-weight: 600; } .saved::before { content: "\\2713"; }
  .foot form { margin: 0; } .foot .row { margin: 0; align-items: center; justify-content: space-between; } .foot .row > button { flex: none; } details { margin-top: 16px; } summary { cursor: pointer; } details button { margin-top: 12px; }
  pre { margin: 14px 0 0; padding: 14px 16px; border-left: 3px solid var(--edge); background: var(--field); font: inherit; font-size: 16px; white-space: pre-wrap; overflow-wrap: anywhere; }
  .person { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px 12px; } .person b { font-size: 19px; overflow-wrap: anywhere; }
  .tag { padding: 3px 10px; border-radius: 99px; font-size: 13px; font-weight: 600; background: #3ecb6a26; color: var(--good); } .tag.done { background: var(--line); color: var(--muted); }
  .box p { margin: 12px 0 0; overflow-wrap: anywhere; }
`;

const G = `<svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>`;

/** path: turns on the choice of language */
const page = (lang: Lang, title: string, body: string, { path = "", photo = false } = {}) => (nonce: string) => shell(nonce, { title, body, lang, photo, style: STYLE,
  nav: path && `<nav aria-label="${pick(lang)("Language", "Sprache")}">${(["en", "de"] as const)
    .map((l) => `<a href="${path}?lang=${l}" lang="${l}"${l === lang ? ' aria-current="page"' : ""}>${l.toUpperCase()}</a>`).join("")}</nav>` });

export function signUpPage(operator: Operator, lang: Lang) {
  const t = pick(lang);
  const name = safe(operator.name);
  return page(lang, t("Sign up for Ads-Pilot", "Bei Ads-Pilot anmelden"), `
<h1>${t("Create your account", "Konto anlegen")}</h1>
<p class="lead">${t(`Sign in with Google. ${name} then contacts you personally and sets up Ads-Pilot together with you.`,
    `Melden Sie sich mit Google an. ${name} meldet sich dann persönlich bei Ihnen und richtet Ads-Pilot mit Ihnen ein.`)}</p>
<form method="post" action="/signup?lang=${lang}"><button class="google">${G}${t("Sign in with Google", "Über Google anmelden")}</button></form>
<p class="muted">${t("Free and without obligation. We receive your name and email address, but no access to your Google Ads.",
    "Kostenlos und unverbindlich. Wir erhalten Ihren Namen und Ihre E-Mail-Adresse, aber keinen Zugriff auf Ihr Google Ads.")}</p>
<h2>${t("What happens next", "So geht es weiter")}</h2>
<ol class="steps">
  <li><b>${t("Create an account", "Konto anlegen")}</b><span>${t("Takes less than a minute.", "Dauert keine Minute.")}</span></li>
  <li><b>${t("Talk it through", "Kurzes Gespräch")}</b><span>${t("We clarify what you need and what it costs.", "Wir klären, was Sie brauchen und was es kostet.")}</span></li>
  <li><b>${t("Set it up together", "Gemeinsam einrichten")}</b><span>${t("After that you work with Google Ads right in Claude.", "Danach arbeiten Sie mit Google Ads direkt in Claude.")}</span></li>
</ol>
<p class="muted foot">${t("No Google account? Write to", "Kein Google-Konto? Schreiben Sie an")} <a href="mailto:${safe(operator.email)}">${safe(operator.email)}</a>.
<a href="${safe(operator.privacy)}">${t("Privacy", "Datenschutz")}</a></p>`, { path: "/signup", photo: true });
}

export function accountPage(account: SignUp, operator: Operator, lang: Lang, saved: boolean) {
  const t = pick(lang);
  const name = safe(operator.name);
  const field = (id: "company" | "phone" | "accounts", label: string, extra = "") =>
    `<label>${label}<input name="${id}" value="${safe(account[id])}" ${extra}></label>`;
  return page(lang, t("Your Ads-Pilot account", "Ihr Ads-Pilot-Konto"), `
<h1>${t("Welcome", "Willkommen")}${account.name && `, ${safe(account.name)}`}</h1>
<p class="lead">${account.contacted
    ? t(`${name} has contacted you at <b>${safe(account.email)}</b>. Please also check your spam folder.`, `${name} hat sich unter <b>${safe(account.email)}</b> bei Ihnen gemeldet. Bitte sehen Sie auch im Spam-Ordner nach.`)
    : t(`Your account is ready. ${name} will contact you at <b>${safe(account.email)}</b>.`, `Ihr Konto ist angelegt. ${name} meldet sich unter <b>${safe(account.email)}</b> bei Ihnen.`)}</p>
<ol class="steps">
  <li class="done"><b>${t("Account created", "Konto angelegt")}</b></li>
  <li class="${account.contacted ? "done" : "now"}"><b>${t("First contact", "Erster Kontakt")}</b><span>${t(`${name} writes to you personally.`, `${name} schreibt Ihnen persönlich.`)}</span></li>
  <li${account.contacted ? ' class="now"' : ""}><b>${t("Set it up together", "Gemeinsam einrichten")}</b><span>${t("With your own Google Cloud project.", "Mit Ihrem eigenen Google-Cloud-Projekt.")}</span></li>
  <li><b>${t("Get going in Claude", "In Claude loslegen")}</b></li>
</ol>
<div class="box new"><h2>${t("Help us prepare", "Zur Vorbereitung")}</h2>
<p class="muted">${t("Everything here is optional.", "Alle Angaben sind freiwillig.")}</p>
${saved ? `<p class="good saved" role="status">${t("Saved.", "Gespeichert.")}</p>` : ""}
<form method="post" action="/account?lang=${lang}">
  ${field("company", t("Company or website", "Firma oder Website"), 'maxlength="200" autocomplete="organization"')}
  ${field("phone", t("Phone", "Telefon"), 'maxlength="50" type="tel" autocomplete="tel"')}
  ${field("accounts", t("How many Google Ads accounts do you manage?", "Wie viele Google-Ads-Konten betreuen Sie?"), 'maxlength="50"')}
  <label>${t("What should Ads-Pilot do for you?", "Wobei soll Ads-Pilot helfen?")}<textarea name="message" rows="4" maxlength="2000">${safe(account.message)}</textarea></label>
  <button class="main" name="action" value="save">${t("Save", "Speichern")}</button>
</form></div>
<form method="post" action="/account?lang=${lang}" class="foot">
  <div class="row"><button name="action" value="leave">${t("Sign out", "Abmelden")}</button><a class="muted" href="${safe(operator.privacy)}">${t("Privacy", "Datenschutz")}</a></div>
  <details class="muted"><summary>${t("Delete account", "Konto löschen")}</summary>
    <p>${t("Deletes your name, email address and everything you entered here, at once.", "Löscht sofort Ihren Namen, Ihre E-Mail-Adresse und alle Angaben von hier.")}</p>
    <button name="action" value="delete">${t("Delete for good", "Endgültig löschen")}</button></details>
</form>`, { path: "/account" });
}

const NOTICES = {
  expired: ["Please start again", "The sign-in took too long or was started in another browser.", "Bitte noch einmal starten", "Die Anmeldung hat zu lange gedauert oder wurde in einem anderen Browser begonnen."],
  failed: ["That did not work", "Google did not confirm the sign-in.", "Das hat nicht geklappt", "Google hat die Anmeldung nicht bestätigt."],
  deleted: ["Account deleted", "Your data has been deleted.", "Konto gelöscht", "Ihre Daten sind gelöscht."],
};

export function noticePage(kind: keyof typeof NOTICES, lang: Lang) {
  const [title, text] = NOTICES[kind].slice(lang === "de" ? 2 : 0);
  return page(lang, title, `<h1>${title}</h1><p class="lead">${text}</p>
<div class="row end"><a class="button main" href="/signup?lang=${lang}">${pick(lang)("Back to the sign-up", "Zur Anmeldung")}</a></div>`, { photo: true });
}

/** For the operator */
export const listPage = (accounts: SignUp[]) => page("de", "Ads-Pilot Anmeldungen", `
<h1>Anmeldungen</h1>
<p class="lead">${accounts.length === 0 ? "Noch hat sich niemand angemeldet." : `${accounts.length} insgesamt, davon ${accounts.filter((a) => !a.contacted).length} noch nicht kontaktiert.`}</p>
${accounts.map((a) => `<div class="box${a.contacted ? "" : " new"}"><div class="person"><b>${safe(a.name || a.email)}</b>${a.contacted ? '<span class="tag done">kontaktiert</span>' : '<span class="tag">neu</span>'}</div>
  <div class="muted">${new Date(a.created).toLocaleString("de-DE", { timeZone: "Europe/Berlin", dateStyle: "medium", timeStyle: "short" })} · ${a.lang === "de" ? "Deutsch" : "Englisch"}</div>
  <p><a href="mailto:${safe(encodeURIComponent(a.email).replace("%40", "@"))}">${safe(a.email)}</a>${a.phone && ` · ${safe(a.phone)}`}${a.company && ` · ${safe(a.company)}`}${a.accounts && ` · Google-Ads-Konten: ${safe(a.accounts)}`}</p>
  ${a.message && `<pre>${safe(a.message)}</pre>`}
  <form method="post" action="/account/list"><input type="hidden" name="id" value="${safe(a.id)}">
    <div class="row"><button${a.contacted ? "" : ' class="main"'} name="action" value="${a.contacted ? "open" : "contacted"}">${a.contacted ? "Wieder offen" : "Als kontaktiert markieren"}</button></div>
    <details class="muted"><summary>Löschen</summary><button name="action" value="delete">Endgültig löschen</button></details></form></div>`).join("\n")}
<form method="post" action="/account?lang=de" class="foot"><button name="action" value="leave">Abmelden</button></form>`);
