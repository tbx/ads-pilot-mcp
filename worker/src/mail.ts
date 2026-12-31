// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// All emails of ads-pilot: one design, light or dark like the device of the reader, always with a plain text version.
// Colors and type come from leingruberconsulting.com and leingruber.com/ads-pilot.
//
// Sending: this server cannot send emails itself. It keeps the finished email for a few minutes and gives a script on the
// operator's website (MAIL_URL) a code. The script collects the email with it (GET /mail/next) and sends it. So the
// script needs no password, and a stranger who calls it sends nothing.

import { deriveSecret, randomCode, Sealer, unbase64 } from "./crypto.ts";
import { directoryOf } from "./customers.ts";
import type { Env } from "./index.ts";
import { FONT, HEADER, LOGO } from "./mail-assets.ts";

export type Lang = "de" | "en";

/** What the script on the website gets */
export interface Mail { to: string; subject: string; html: string; text: string; replyTo?: string }

/** good / bad: colored. The sign or the words have to say it too, colors alone are not enough. */
export type Tone = "good" | "bad" | "muted";
export interface Cell { text: string; tone?: Tone; small?: string }

export type Block =
  | { type: "text"; text: string; muted?: boolean }
  | { type: "heading"; text: string }
  | { type: "figures"; items: { label: string; value: string; /** What the change is compared with */ than?: string; change?: string; tone?: Tone }[] }
  | { type: "notice"; title: string; text: string; tone: Tone }
  /** A framed part with its own small title, a list, and a conclusion below */
  | { type: "card"; title: string; small?: string; items: string[]; result?: string; verdict?: string; tone?: Tone }
  | { type: "rows"; items: [label: string, value: string][] }
  /** The first column is text, all others are aligned to the right unless listed in left */
  | { type: "table"; head: string[]; rows: Cell[][]; left?: number[]; empty?: string }
  /** good / bad: with a tick or an exclamation mark instead of dots */
  | { type: "list"; items: string[]; tone?: "good" | "bad" }
  | { type: "button"; label: string; url: string };

export interface Content {
  lang: Lang;
  /** Small line above the title, e.g. "Wochenbericht" */
  kind: string;
  /** Color of that line: bad for warnings */
  tone?: Tone;
  title: string;
  lead?: string;
  /** Shown next to the subject in the inbox */
  preview: string;
  blocks: Block[];
  /** Why the reader gets this email, and how to stop it */
  footer: string;
}

// ---- design ----------------------------------------------------------------------------------------------

// back: behind the email, bg: the email itself
const LIGHT = { back: "#eeece9", bg: "#ffffff", soft: "#f5f4f1", fg: "#201e1d", muted: "#6b6866", line: "#e6e4e1", good: "#0f7a31", bad: "#c42d29" };
const DARK: typeof LIGHT = { back: "#0a0a0a", bg: "#161616", soft: "#212121", fg: "#f3f1ee", muted: "#a8a4a0", line: "#333333", good: "#3ecb6a", bad: "#ef7a6b" };
const BRAND = "#12823a"; // white text on it is readable in both modes
const BODY = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif";
const DISPLAY = `'Archivo Condensed', 'Arial Narrow', ${BODY}`;

// Light colors are written into every element, for programs that ignore <style>. Dark ones win where the device is dark.
const color = (name: "fg" | "muted" | "good" | "bad") => `class="${name}" style="color:${LIGHT[name]};`;
const dark = (before = "") => [
  `${before}.back{background:${DARK.back} !important}`, `${before}.bg{background:${DARK.bg} !important}`, `${before}.soft{background:${DARK.soft} !important}`,
  ...(["fg", "muted", "good", "bad"] as const).map((name) => `${before}.${name}{color:${DARK[name]} !important}`),
  `${before}.line{border-color:${DARK.line} !important}`,
].join("");

const style = (origin: string) => `
:root{color-scheme:light dark;supported-color-schemes:light dark}
@font-face{font-family:'Archivo Condensed';font-weight:800;src:url('${origin}/mail/archivo.woff2') format('woff2')}
body{margin:0;padding:0;-webkit-text-size-adjust:100%}
@media (max-width:480px){.pad{padding-left:20px !important;padding-right:20px !important}.around{padding:0 !important}.head,.head img{border-radius:0 !important}.title{font-size:34px !important}.value{font-size:30px !important}.tile{padding:14px 10px 16px 12px !important}.cell{font-size:14px !important}}
@media (prefers-color-scheme:dark){${dark()}}
${dark("[data-ogsc] ")}`; // [data-ogsc]: Outlook in dark mode

const safe = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const table = (content: string, more = "") => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"${more}>${content}</table>`;

function blockHtml(block: Block): string {
  switch (block.type) {
    case "text": return `<p ${color(block.muted ? "muted" : "fg")}margin:${block.muted ? "20px 0 0" : "16px 0"};font-size:${block.muted ? 14 : 16}px;line-height:1.55">${safe(block.text)}</p>`;
    case "heading": return `<h2 ${color("fg")}margin:44px 0 14px;font-family:${DISPLAY};font-size:26px;font-weight:800;line-height:1.2">${safe(block.text)}</h2>`;
    case "figures": {
      const cell = ({ label, value, change, than, tone }: (typeof block.items)[number]) => `<td class="soft tile" width="49%" valign="top" style="background:${LIGHT.soft};border-radius:4px;padding:18px 20px 20px">
<div ${color("muted")}font-size:14px;line-height:1.4">${safe(label)}</div>
<div class="fg value" style="color:${LIGHT.fg};font-family:${DISPLAY};font-size:38px;font-weight:800;line-height:1.2;letter-spacing:-0.01em">${safe(value)}</div>
${change ? `<div ${color("muted")}font-size:14px;line-height:1.4"><span ${color(tone ?? "muted")}font-weight:${than ? 700 : 400};white-space:nowrap">${safe(change)}</span>${than ? ` ${safe(than)}` : ""}</div>` : ""}</td>`;
      const lines = [];
      for (let i = 0; i < block.items.length; i += 2) {
        const [left, right] = block.items.slice(i, i + 2);
        lines.push(`<tr>${cell(left)}<td width="2%" style="font-size:0">&nbsp;</td>${right ? cell(right) : "<td></td>"}</tr>`);
      }
      return `<div style="margin:8px 0 0">${table(lines.join(`<tr><td colspan="3" height="8" style="font-size:0;line-height:8px">&nbsp;</td></tr>`), ` style="table-layout:fixed"`)}</div>`;
    }
    case "notice": return `<div class="soft" style="background:${LIGHT.soft};border-left:4px solid ${block.tone === "bad" ? "#d2332f" : BRAND};border-radius:4px;padding:18px 20px;margin:0 0 12px">
<div ${color("fg")}font-size:18px;font-weight:700;line-height:1.4">${safe(block.title)}</div>
<div ${color("fg")}font-size:16px;line-height:1.5;margin-top:4px">${safe(block.text)}</div></div>`;
    case "card": return `<div class="soft" style="background:${LIGHT.soft};border-radius:4px;padding:18px 20px;margin:0 0 12px">
<div ${color("fg")}font-size:18px;font-weight:700;line-height:1.4">${safe(block.title)}</div>
${block.small ? `<div ${color("muted")}font-size:14px;line-height:1.4">${safe(block.small)}</div>` : ""}
<ul ${color("fg")}margin:10px 0 0;padding:0 0 0 18px;font-size:15px;line-height:1.45">${block.items.map((item) => `<li style="margin:0 0 4px;word-break:break-word">${safe(item)}</li>`).join("")}</ul>
${block.result ? `<div class="fg line" style="color:${LIGHT.fg};border-top:1px solid ${LIGHT.line};margin-top:12px;padding-top:12px;font-size:15px;line-height:1.5">${safe(block.result)}</div>` : ""}
${block.verdict ? `<div ${color(block.tone ?? "muted")}font-size:15px;font-weight:${block.tone && block.tone !== "muted" ? 600 : 400};line-height:1.5;margin-top:6px">${safe(block.verdict)}</div>` : ""}</div>`;
    case "rows": return table(block.items.map(([label, value]) => `<tr>
<td class="muted line" valign="top" style="color:${LIGHT.muted};border-top:1px solid ${LIGHT.line};padding:12px 16px 12px 0;font-size:14px;line-height:1.5;white-space:nowrap">${safe(label)}</td>
<td class="fg line" width="100%" valign="top" style="color:${LIGHT.fg};border-top:1px solid ${LIGHT.line};padding:12px 0;font-size:16px;line-height:1.4;word-break:break-word">${safe(value)}</td></tr>`).join(""));
    case "table": {
      if (!block.rows.length) return blockHtml({ type: "text", text: block.empty ?? "", muted: true });
      const side = (i: number) => (i === 0 || block.left?.includes(i) ? "left" : "right");
      const space = (i: number) => `padding:10px 0 10px ${i ? 12 : 0}px`;
      const head = block.head.map((title, i) => `<th class="muted" align="${side(i)}" valign="bottom" style="color:${LIGHT.muted};${space(i)};font-size:13px;font-weight:400;line-height:1.3;text-align:${side(i)}">${safe(title)}</th>`);
      const rows = block.rows.map((row) => `<tr>${row.map(({ text, tone, small }, i) => `<td class="${tone ?? "fg"} line cell" align="${side(i)}" valign="top" style="color:${LIGHT[tone ?? "fg"]};border-top:1px solid ${LIGHT.line};${space(i)};font-size:15px;line-height:1.4;text-align:${side(i)};${side(i) === "right" ? "white-space:nowrap" : "word-break:break-word"}">${safe(text)}${small ? `<div ${color("muted")}font-size:13px">${safe(small)}</div>` : ""}</td>`).join("")}</tr>`);
      // A real table, so that screen readers can name the columns.
      return `<table width="100%" cellpadding="0" cellspacing="0" border="0"><tr>${head.join("")}</tr>${rows.join("")}</table>`;
    }
    case "list": if (block.tone) {
      const [name, sign] = block.tone === "good" ? ["good", "\u2713"] as const : ["bad", "!"] as const;
      return table(block.items.map((item) => `<tr>
<td class="${name} line" width="28" valign="top" style="color:${LIGHT[name]};border-top:1px solid ${LIGHT.line};padding:12px 0;font-size:16px;font-weight:700;line-height:1.5">${sign}</td>
<td class="fg line" valign="top" style="color:${LIGHT.fg};border-top:1px solid ${LIGHT.line};padding:12px 0;font-size:16px;line-height:1.5;word-break:break-word">${safe(item)}</td></tr>`).join(""));
    }
      return `<ul ${color("fg")}margin:0 0 16px;padding:0 0 0 20px;font-size:16px;line-height:1.5">${block.items.map((item) => `<li style="margin:0 0 6px">${safe(item)}</li>`).join("")}</ul>`;
    case "button": return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:28px 0 8px"><tr><td style="background:${BRAND};border-radius:4px"><a href="${safe(block.url)}" style="display:inline-block;padding:16px 26px;color:#ffffff;font-size:16px;font-weight:600;line-height:1;text-decoration:none">${safe(block.label)}</a></td></tr></table>`;
  }
}

function blockText(block: Block): string {
  switch (block.type) {
    case "text": return block.text;
    case "heading": return `\n${block.text.toUpperCase()}`;
    case "figures": return block.items.map(({ label, value, change, than }) => `${label}: ${value}${change ? ` (${[change, than].filter(Boolean).join(" ")})` : ""}`).join("\n");
    case "notice": return `! ${block.title}\n  ${block.text}`;
    case "card": return [`* ${block.title}${block.small ? ` (${block.small})` : ""}`, ...block.items.map((item) => `  - ${item}`),
      ...[block.result, block.verdict].filter(Boolean).map((text) => `  ${text}`)].join("\n");
    case "rows": return block.items.map(([label, value]) => `${label}: ${value}`).join("\n");
    case "table": return block.rows.map((row) => row.map(({ text, small }, i) => `${i ? `${block.head[i]}: ` : ""}${text}${small ? ` (${small})` : ""}`).join(" | ")).join("\n") || (block.empty ?? "");
    case "list": return block.items.map((item) => `- ${item}`).join("\n");
    case "button": return `${block.label}: ${block.url}`;
  }
}

/** origin: this server's address, where photo and font are */
export function compose(origin: string, content: Content): { html: string; text: string } {
  const { lang, kind, tone = "good", title, lead, preview, blocks, footer } = content;
  const html = `<!doctype html>
<html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark">
<title>${safe(title)}</title><style>${style(origin)}</style></head>
<body class="back" style="margin:0;padding:0;background:${LIGHT.back}">
<div style="display:none;max-height:0;overflow:hidden">${safe(preview)}</div>
${table(`<tr><td class="around" align="center" style="padding:32px 12px">
<!--[if mso]><table role="presentation" width="600"><tr><td><![endif]-->
${table(`<tr><td class="head" style="background:#101010;border-radius:6px 6px 0 0"><img src="${origin}/mail/header.jpg" width="600" alt="ads-pilot" style="display:block;width:100%;height:auto;border-radius:6px 6px 0 0;color:#ffffff;font-family:${BODY};font-size:22px;font-weight:700;line-height:3"></td></tr>
<tr><td class="pad bg" style="background:${LIGHT.bg};border-radius:0 0 6px 6px;padding:36px 36px 40px;font-family:${BODY}">
<p ${color(tone)}margin:0 0 8px;font-size:15px;font-weight:600;line-height:1.4">${safe(kind)}</p>
<h1 class="fg title" style="color:${LIGHT.fg};margin:0 0 12px;font-family:${DISPLAY};font-size:42px;font-weight:800;line-height:1.05;letter-spacing:-0.01em">${safe(title)}</h1>
${lead ? `<p ${color("muted")}margin:0 0 28px;font-size:17px;line-height:1.5">${safe(lead)}</p>` : ""}
${blocks.map(blockHtml).join("\n")}
<p class="muted line" style="color:${LIGHT.muted};border-top:1px solid ${LIGHT.line};margin:40px 0 0;padding:18px 0 0;font-size:13px;line-height:1.5">${safe(footer)}</p>
</td></tr>`, ` style="max-width:600px"`)}
<!--[if mso]></td></tr></table><![endif]-->
</td></tr>`, ` class="back" style="background:${LIGHT.back}"`)}
</body></html>`;
  const text = [`${kind}: ${title}`, lead ?? "", "", ...blocks.map(blockText), "", "--", footer].join("\n").replace(/\n{3,}/g, "\n\n");
  return { html, text: `${text}\n` };
}

// ---- sending -----------------------------------------------------------------------------------------------

const PICK_UP_TIME = 5 * 60 * 1000;
const sealerOf = async (env: Env) => new Sealer(await deriveSecret(env.ENCRYPTION_SECRET, "mail", "outbox"));

/** Hands one email to the script on the website. false: not sent */
export async function send(env: Env, mail: Mail): Promise<boolean> {
  if (!env.MAIL_URL) return false;
  const code = randomCode();
  const outbox = directoryOf(env);
  await outbox.putMail(code, await (await sealerOf(env)).seal(mail), Date.now() + PICK_UP_TIME);
  try {
    const { ok, status } = await fetch(env.MAIL_URL, { method: "POST", headers: { "x-ads-pilot-code": code }, signal: AbortSignal.timeout(20_000) });
    if (!ok) console.error("Email not sent:", status);
    return ok;
  } catch {
    console.error("Email not sent: no answer");
    return false;
  }
}

export const isMailPath = (path: string) => path.startsWith("/mail/");

/** The script collects an email, and the email programs of the readers load logo and font. */
export async function mailRoutes(request: Request, env: Env): Promise<Response> {
  const file = (base64: string, type: string) => new Response(unbase64(base64), {
    headers: { "content-type": type, "cache-control": "public, max-age=31536000, immutable", "access-control-allow-origin": "*" } });
  switch (`${request.method} ${new URL(request.url).pathname}`) {
    case "GET /mail/header.jpg": return file(HEADER, "image/jpeg");
    case "GET /mail/logo.png": return file(LOGO, "image/png");
    case "GET /mail/archivo.woff2": return file(FONT, "font/woff2");
    case "GET /mail/next": {
      const sealed = await directoryOf(env).takeMail(request.headers.get("x-ads-pilot-code") ?? "");
      if (sealed) return Response.json(await (await sealerOf(env)).open<Mail>(sealed), { headers: { "cache-control": "no-store" } });
    }
  }
  return new Response("Not found\n", { status: 404 });
}
