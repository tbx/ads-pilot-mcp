// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// /upload: the person picks photos and a logo, mostly on a phone. The browser crops every photo to Google's formats and
// makes it small (iPhone photos become JPEG on the way), so the server only passes finished images on.

import { type Lang, shell } from "./pages.ts";

export type { Lang };

const STYLE = `
  .account { color: var(--muted); background: var(--soft); border-left: 3px solid var(--good); border-radius: 4px; padding: 16px 20px; margin: 24px 0; } .account b { display: block; color: var(--fg); font-size: 19px; } .id { white-space: nowrap; }
  .pick { display: flex; align-items: center; justify-content: center; min-height: 84px; padding: 16px; margin-top: 16px; border: 2px dashed var(--edge); border-radius: 4px; cursor: pointer; font-weight: 600; text-align: center; transition: background .15s, border-color .15s; } .pick:hover { border-color: var(--good); background: var(--soft); }
  .pick::before { content: "+"; margin-right: 10px; color: var(--good); font-size: 24px; font-weight: 800; line-height: 1; }
  .pick input { position: absolute; width: 1px; height: 1px; margin: 0; opacity: 0; } .pick:focus-within { outline: 3px solid var(--good); outline-offset: 2px; }
  .photo { position: relative; display: block; width: fit-content; max-width: 100%; margin: 0; padding: 0; border: 0; line-height: 0; touch-action: manipulation; -webkit-tap-highlight-color: transparent; }
  .photo img { display: block; max-width: 100%; max-height: 320px; border-radius: 4px; }
  .photo i { position: absolute; width: 28px; height: 28px; margin: -14px 0 0 -14px; border: 3px solid #fff; border-radius: 50%; box-shadow: 0 0 0 2px #0009, inset 0 0 0 2px #0006; pointer-events: none; }
  .crops { display: flex; align-items: flex-end; gap: 12px; margin: 14px 0 0; } .crops figure { margin: 0; min-width: 0; }
  .crops canvas { display: block; width: 100%; border-radius: 3px; } .crops figcaption { color: var(--muted); font-size: 13px; line-height: 1.3; margin-top: 6px; }
  .logo canvas { width: 128px; border-radius: 3px; display: block; }
  #upload { margin: 40px 0 14px; }
  progress { width: 100%; height: 10px; accent-color: var(--brand); margin-top: 16px; }
`;

const TEXTS = {
  de: {
    title: "Bilder für Google Ads", account: "Die Bilder kommen in dieses Google-Ads-Konto:", loading: "Einen Moment …",
    photos: "Fotos", photosHelp: "Am besten 3 bis 5 Fotos, ohne Text im Bild. Jedes Foto wird auf Googles Formate zugeschnitten.", pickPhotos: "Fotos auswählen",
    logo: "Logo", logoHelp: "Ihr Logo steht in den Anzeigen neben dem Firmennamen. Haben Sie es schon in Google Ads, lassen Sie das Feld leer.", pickLogo: "Logo auswählen",
    focus: "Tippen Sie auf die Stelle, die immer zu sehen sein soll.", focusLabel: "Wichtigste Stelle im Foto wählen, auch mit den Pfeiltasten",
    what: "Was ist zu sehen?", whatHelp: "Damit Claude das passende Bild findet, z. B. „Terrasse am Abend“.", remove: "Entfernen",
    formats: ["Quer", "Quadrat", "Hoch"], small: "Dieses Foto ist zu klein. Es muss mindestens 600 × 314 Pixel haben.", some: "Zu klein für: ", smallLogo: "Dieses Logo ist zu klein. Es muss mindestens 128 Pixel groß sein.",
    unreadable: "Dieses Bild lässt sich nicht öffnen. Bitte JPG oder PNG nehmen: ",
    upload: "Zu Google Ads hochladen", note: "Die Bilder liegen danach in der Bibliothek Ihres Kontos. In Anzeigen erscheinen sie erst, wenn Sie eine Kampagne damit freigeben.",
    busy: "Wird hochgeladen: ", done: "Bilder sind im Konto", back: "Gehen Sie zurück zu Claude und schreiben Sie: „Bilder sind hochgeladen.“", more: "Weitere Bilder hochladen",
    expired: "Dieser Link gilt nicht mehr. Bitten Sie Claude um einen neuen.", incomplete: "Der Link ist unvollständig. Bitte den ganzen Link aus Claude öffnen.",
    failed: "Das hat nicht geklappt. Bitte noch einmal versuchen.", offline: "Keine Verbindung. Bitte noch einmal versuchen.", too_many: "Mehr Bilder gehen mit diesem Link nicht. Bitten Sie Claude um einen neuen.",
    google: "Google hat ein Bild abgelehnt: ", rest: "Schon hochgeladene Bilder werden nicht noch einmal gesendet.",
  },
  en: {
    title: "Images for Google Ads", account: "The images go to this Google Ads account:", loading: "One moment …",
    photos: "Photos", photosHelp: "3 to 5 photos work best, without text in them. Every photo is cropped to Google's formats.", pickPhotos: "Choose photos",
    logo: "Logo", logoHelp: "Your logo appears in the ads next to the business name. If it is in Google Ads already, leave this empty.", pickLogo: "Choose a logo",
    focus: "Tap the spot that should always be visible.", focusLabel: "Choose the most important spot in the photo, also with the arrow keys",
    what: "What does it show?", whatHelp: "So that Claude finds the right image, e.g. \u201cTerrace in the evening\u201d.", remove: "Remove",
    formats: ["Landscape", "Square", "Portrait"], small: "This photo is too small. It needs at least 600 × 314 pixels.", some: "Too small for: ", smallLogo: "This logo is too small. It needs at least 128 pixels.",
    unreadable: "This image cannot be opened. Please use JPG or PNG: ",
    upload: "Upload to Google Ads", note: "The images are then in the library of your account. They only appear in ads once you approve a campaign that uses them.",
    busy: "Uploading: ", done: "The images are in your account", back: "Go back to Claude and write: \u201cImages are uploaded.\u201d", more: "Upload more images",
    expired: "This link is no longer valid. Ask Claude for a new one.", incomplete: "The link is incomplete. Please open the whole link from Claude.",
    failed: "That did not work. Please try again.", offline: "No connection. Please try again.", too_many: "This link takes no more images. Ask Claude for a new one.",
    google: "Google rejected an image: ", rest: "Images that are already uploaded are not sent again.",
  },
};

export const uploadPage = (lang: Lang) => (nonce: string) => {
  const t = TEXTS[lang];
  return shell(nonce, { title: t.title, lang, style: STYLE, body: `
<div id="form">
  <h1>${t.title}</h1>
  <p class="account" id="account" role="status">${t.loading}</p>
  <div id="content" hidden>
    <h2>${t.photos}</h2>
    <p class="muted">${t.photosHelp}</p>
    <div id="photos"></div>
    <label class="pick">${t.pickPhotos}<input id="pickPhotos" type="file" accept="image/jpeg,image/png" multiple></label>
    <h2>${t.logo}</h2>
    <p class="muted">${t.logoHelp}</p>
    <div id="logo"></div>
    <label class="pick">${t.pickLogo}<input id="pickLogo" type="file" accept="image/jpeg,image/png"></label>
    <div><button class="main" id="upload" disabled>${t.upload}</button></div>
    <p class="muted">${t.note}</p>
    <div id="busy" role="status" hidden><span></span><progress max="1" value="0"></progress></div>
  </div>
  <p id="error" class="bad" role="alert"></p>
</div>
<div id="done" hidden>
  <h1 tabindex="-1">${t.done}</h1>
  <p class="lead">${t.back}</p>
  <button id="more">${t.more}</button>
</div>`, script: `const T = ${JSON.stringify(t).replaceAll("<", "\\u003c")};${SCRIPT}` });
};

// Width, height, smallest width and height of each format, in the order of T.formats
const SCRIPT = `
const FORMATS = [[1200, 628, 600, 314, "1.91:1"], [1200, 1200, 300, 300, "1:1"], [960, 1200, 480, 600, "4:5"]];
const $ = (id) => document.getElementById(id), code = location.hash.slice(1);
let photos = [], logo = null, busy = false;
const make = (tag, props = {}, ...children) => { const e = Object.assign(document.createElement(tag), props); e.append(...children); return e; };
const fail = (text) => { $("error").textContent = text; };

async function send(body) {
  let response;
  try {
    response = await fetch(location.pathname, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, ...body }) });
  } catch { throw new Error(T.offline); }
  const answer = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(answer.error === "google" ? T.google + answer.message : T[answer.error] ?? T.failed);
  return answer;
}

function open(file) {
  return new Promise((done, failed) => {
    const image = new Image();
    image.onload = () => done(image);
    image.onerror = () => failed(new Error(T.unreadable + file.name));
    image.src = URL.createObjectURL(file);
  });
}

/** The largest part of the photo in this format, as close around the chosen spot as possible. null: too small */
function crop({ image, x, y }, [w, h, minW, minH]) {
  const { naturalWidth: W, naturalHeight: H } = image;
  const width = Math.min(W, H * w / h), height = width * h / w;
  if (Math.round(width) < minW || Math.round(height) < minH) return null;
  const from = (spot, part, all) => Math.min(Math.max(spot * all - part / 2, 0), all - part);
  return [from(x, width, W), from(y, height, H), width, height];
}

function draw(canvas, photo, format, width) {
  const part = crop(photo, format);
  canvas.width = Math.round(Math.min(width, Math.max(part[2], format[2]))); canvas.height = Math.round(canvas.width * format[1] / format[0]);
  const context = canvas.getContext("2d");
  context.fillStyle = "#fff"; context.fillRect(0, 0, canvas.width, canvas.height); // transparent parts would turn black
  context.imageSmoothingQuality = "high";
  context.drawImage(photo.image, ...part, 0, 0, canvas.width, canvas.height);
  return canvas;
}

/** A logo is never cut: it gets white edges until it is square. */
function drawLogo(image, limit) {
  const { naturalWidth: W, naturalHeight: H } = image, size = Math.round(Math.min(limit, Math.max(W, H, 128))), scale = size / Math.max(W, H);
  const canvas = make("canvas", { width: size, height: size }), context = canvas.getContext("2d");
  context.fillStyle = "#fff"; context.fillRect(0, 0, size, size); context.imageSmoothingQuality = "high";
  context.drawImage(image, (size - W * scale) / 2, (size - H * scale) / 2, W * scale, H * scale);
  return canvas;
}

function photoCard(photo) {
  const mark = make("i"), crops = make("div", { className: "crops" }), fits = FORMATS.filter((format) => crop(photo, format));
  const canvases = fits.map((format) => {
    const canvas = make("canvas");
    const figure = make("figure", {}, canvas, make("figcaption", { textContent: T.formats[FORMATS.indexOf(format)] + " " + format[4] }));
    figure.style.flex = String(format[0] / format[1]);
    crops.append(figure);
    return canvas;
  });
  const show = () => { mark.style.left = photo.x * 100 + "%"; mark.style.top = photo.y * 100 + "%"; fits.forEach((format, i) => draw(canvases[i], photo, format, 480)); };
  const spot = make("button", { type: "button", className: "photo" }, photo.image, mark);
  spot.setAttribute("aria-label", T.focusLabel);
  const move = (x, y) => { photo.x = Math.min(Math.max(x, 0), 1); photo.y = Math.min(Math.max(y, 0), 1); photo.sent = []; show(); };
  spot.onclick = (event) => { if (!event.detail || busy) return; const box = spot.getBoundingClientRect(); move((event.clientX - box.left) / box.width, (event.clientY - box.top) / box.height); };
  spot.onkeydown = (event) => {
    const step = { ArrowLeft: [-.05, 0], ArrowRight: [.05, 0], ArrowUp: [0, -.05], ArrowDown: [0, .05] }[event.key];
    if (step && !busy) { event.preventDefault(); move(photo.x + step[0], photo.y + step[1]); }
  };
  const name = make("input", { type: "text", maxLength: 60, value: photo.name, oninput: () => { photo.name = name.value; } });
  const remove = make("button", { type: "button", textContent: T.remove, onclick: () => { photos = photos.filter((other) => other !== photo); URL.revokeObjectURL(photo.image.src); card.remove(); check(); } });
  const missing = FORMATS.filter((format) => !fits.includes(format)).map((format) => T.formats[FORMATS.indexOf(format)]);
  const card = make("div", { className: "box" }, make("p", { className: "muted", textContent: T.focus }), spot, crops,
    ...(missing.length ? [make("p", { className: "muted", textContent: T.some + missing.join(", ") })] : []),
    make("label", {}, T.what, make("small", { textContent: T.whatHelp }), name), make("div", { className: "row" }, remove));
  photo.fits = fits; show();
  return card;
}

function check() { $("upload").disabled = busy || !(photos.length || logo); }

$("pickPhotos").onchange = async (event) => {
  const files = [...event.target.files]; event.target.value = ""; fail("");
  for (const file of files) {
    try {
      const photo = { image: await open(file), name: "", x: .5, y: .5, sent: [] };
      if (!FORMATS.some((format) => crop(photo, format))) throw new Error(T.small);
      photos.push(photo); $("photos").append(photoCard(photo));
    } catch (e) { fail(e.message); }
  }
  check();
};
$("pickLogo").onchange = async (event) => {
  const [file] = event.target.files; event.target.value = ""; fail("");
  if (!file) return;
  try {
    const image = await open(file);
    if (Math.max(image.naturalWidth, image.naturalHeight) < 128) throw new Error(T.smallLogo);
    logo = { image, sent: false };
    const remove = make("button", { type: "button", textContent: T.remove, onclick: () => { logo = null; $("logo").replaceChildren(); check(); } });
    $("logo").replaceChildren(make("div", { className: "box logo" }, drawLogo(image, 256), make("div", { className: "row" }, remove)));
  } catch (e) { fail(e.message); }
  check();
};

const dataOf = (canvas, type) => canvas.toDataURL(type, .9).split(",")[1];
$("upload").onclick = async () => {
  busy = true; check(); fail(""); $("busy").hidden = false;
  for (const e of document.querySelectorAll("#content input, .box .row button")) e.disabled = true;
  const jobs = photos.flatMap((photo, i) => photo.fits.filter((format) => !photo.sent.includes(format)).map((format) => async () => {
    await send({ name: (photo.name.trim() || T.photos + " " + (i + 1)) + ", " + format[4], data: dataOf(draw(make("canvas"), photo, format, format[0]), "image/jpeg") });
    photo.sent.push(format);
  }));
  if (logo && !logo.sent) jobs.push(async () => { await send({ name: "Logo", data: dataOf(drawLogo(logo.image, 1200), "image/png") }); logo.sent = true; });
  let failed = null;
  for (const [i, job] of jobs.entries()) {
    $("busy").firstElementChild.textContent = T.busy + (i + 1) + " / " + jobs.length; $("busy").lastElementChild.value = i / jobs.length;
    try { await job(); } catch (e) { failed = e; break; }
  }
  busy = false; $("busy").hidden = true;
  for (const e of document.querySelectorAll("#content input, .box .row button")) e.disabled = false;
  if (failed) fail(failed.message + " " + T.rest);
  else { photos = []; logo = null; $("photos").replaceChildren(); $("logo").replaceChildren(); $("form").hidden = true; $("done").hidden = false; document.querySelector("#done h1").focus(); }
  check();
};
$("more").onclick = () => { $("done").hidden = true; $("form").hidden = false; };

(async () => {
  if (!code) { $("account").hidden = true; return fail(T.incomplete); }
  try {
    const { account, customer_id } = await send({});
    $("account").replaceChildren(T.account, make("b", {}, account + " ", make("span", { className: "id", textContent: "(" + customer_id + ")" }))); $("content").hidden = false;
  } catch (e) { $("account").hidden = true; fail(e.message); }
})();`;
