// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// Images for ads. An app cannot hand the pictures of a chat to a tool, so they take their own way:
//
//   upload_images --> link in the chat --> the person picks photos on our page (upload-page.ts), which crops them to
//   Google's formats --> this server --> image assets in the Google Ads account --> list_images gives their IDs
//
// Nothing of a picture is stored here. An uploaded image is not shown anywhere until a campaign uses it.
// The link names one account, works for one hour and can do nothing but add images. The account must be unlocked.

import type { Access } from "./access.ts";
import { mayChange } from "./access.ts";
import { AdsError, type GoogleAds, SignInExpired } from "./ads.ts";
import { formatId, Refused } from "./config.ts";
import { randomCode, sha256 } from "./crypto.ts";
import type { ChangeLog } from "./engine.ts";
import { isNumber, lastId, quote, type Row, unique, words } from "./format.ts";
import { html } from "./pages.ts";
import type { Store } from "./store.ts";
import { type Lang, uploadPage } from "./upload-page.ts";

const LINK_MINUTES = 60;
const MAX_UPLOADS = 100; // images per link
const MAX_BYTES = 5_120_000; // Google's limit for one image
const TOLERANCE = 0.02;

/** Google's formats: ratio of width to height, smallest size */
const FORMATS = [["MARKETING_IMAGE", 1.91, 600, 314], ["SQUARE_MARKETING_IMAGE", 1, 300, 300], ["PORTRAIT_MARKETING_IMAGE", 0.8, 480, 600]] as const;
const LOGOS = [["LOGO", 1, 128, 128], ["LANDSCAPE_LOGO", 4, 512, 128]] as const;

export interface Image {
  id: string; resource: string; name: string; width: number; height: number; url: string | null; automatic: boolean;
  /** What it can be used as in an asset group. null: no format fits */
  format: (typeof FORMATS)[number][0] | null;
  logo: (typeof LOGOS)[number][0] | null;
}

const FIELDS = "asset.id, asset.resource_name, asset.name, asset.source, asset.image_asset.full_size.width_pixels, asset.image_asset.full_size.height_pixels, asset.image_asset.full_size.url";

function imageFrom(row: Row): Image {
  const [width, height] = [row["asset.image_asset.full_size.width_pixels"] ?? 0, row["asset.image_asset.full_size.height_pixels"] ?? 0];
  const fits = <T extends readonly (readonly [string, number, number, number])[]>(formats: T): T[number][0] | null =>
    formats.find(([, ratio, w, h]) => width >= w && height >= h && Math.abs(width / height / ratio - 1) <= TOLERANCE)?.[0] ?? null;
  return { id: String(row["asset.id"]), resource: row["asset.resource_name"], name: row["asset.name"] ?? "", width, height, url: row["asset.image_asset.full_size.url"],
    automatic: row["asset.source"] === "AUTOMATICALLY_CREATED", format: fits(FORMATS), logo: fits(LOGOS) };
}

/** The images with these IDs. Refuses if one is missing. */
export async function loadImages(ads: GoogleAds, cid: string, login: string | null, ids: string[]): Promise<Map<string, Image>> {
  const wanted = unique(ids);
  const wrong = wanted.filter((id) => !isNumber(id));
  if (wrong.length) throw new Refused(`Not an image ID: ${quote(wrong)}. IDs are numbers, list_images shows them.`);
  if (!wanted.length) return new Map();
  const [rows] = await ads.search(cid, `SELECT ${FIELDS} FROM asset WHERE asset.type = 'IMAGE' AND asset.id IN (${wanted.join(", ")})`, login, wanted.length);
  const found = new Map(rows.map(imageFrom).map((image) => [image.id, image]));
  const missing = wanted.filter((id) => !found.has(id));
  if (missing.length) throw new Refused(`No image with ID ${missing.join(", ")} in account ${formatId(cid)}. list_images shows what is there.`);
  return found;
}

export async function listImages(ads: GoogleAds, cid: string, login: string | null, contains: string | null, limit: number): Promise<Record<string, unknown>> {
  const name = contains ? ` AND asset.name LIKE '%${contains.replace(/[\\'%_[\]]/g, "")}%'` : "";
  const [rows, truncated] = await ads.search(cid, `SELECT ${FIELDS} FROM asset WHERE asset.type = 'IMAGE'${name} ORDER BY asset.id DESC`, login, limit);
  return {
    images: rows.map(imageFrom).map(({ id, name, width, height, url, automatic, format, logo }) => ({
      id, name, size: `${width}x${height}`, usable_as: [format, logo].filter(Boolean), ...(automatic ? { created_by_google: true } : {}), url })),
    truncated,
    note: "Newest first. usable_as: MARKETING_IMAGE = landscape 1.91:1, SQUARE_MARKETING_IMAGE = 1:1, PORTRAIT_MARKETING_IMAGE = 4:5. An empty list means no format of Performance Max fits. " +
      "You cannot see the images themselves: go by their names, or show the user the url and ask.",
  };
}

// ---- the upload link -----------------------------------------------------------------------

/** What a link stands for. Stored under the digest of its code. */
interface UploadLink { user: string; email: string; cid: string; login: string | null; account: string; expires: number; count: number }
/** What the page needs from its server */
export interface Desk {
  store: Store; log: ChangeLog; profile: string;
  accessOf(user: string): Access;
  adsOf(user: string): Promise<GoogleAds | null>;
}

const save = (store: Store, key: string, link: UploadLink) => store.put("upload", key, link, link.expires);

export async function createUploadLink(store: Store, publicUrl: string, person: { user: string; email: string }, cid: string, login: string | null, account: string, access: Access, lang: Lang): Promise<Record<string, unknown>> {
  if (!mayChange(await access.of(cid))) throw new Refused(`Account ${formatId(cid)} is locked. Images are added to the account, so the user has to unlock it first (unlock_account).`);
  const code = randomCode();
  await save(store, await sha256(code), { ...person, cid, login, account, expires: Date.now() + LINK_MINUTES * 60_000, count: 0 });
  return {
    account_name: account, upload_link: `${publicUrl}/upload?lang=${lang}#${code}`, valid_minutes: LINK_MINUTES,
    next_step: "Give the user this link as a clickable link. They open it on their phone or computer, pick photos and a logo, check the crops and tap upload. " +
      "When they say they are done, call list_images. Nothing has been uploaded yet.",
  };
}

const answer = (body: object, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

/** The page itself (GET), what it is for ({code}) and one image ({code, name, data}). */
export async function handleUpload(request: Request, desk: Desk): Promise<Response> {
  const lang: Lang = new URL(request.url).searchParams.get("lang") === "en" ? "en" : "de";
  if (request.method === "GET") return html(uploadPage(lang), 200, "img-src blob:; ");
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "GET, POST" } });
  if (Number(request.headers.get("content-length") ?? Infinity) > MAX_BYTES * 1.4) return answer({ error: "too_large" }, 413);
  const body: any = await request.json().catch(() => null);
  const key = await sha256(String(body?.code ?? ""));
  const link = await desk.store.get<UploadLink>("upload", key);
  if (!link || !mayChange(await desk.accessOf(link.user).of(link.cid))) return answer({ error: "expired" }, 403);
  if (body.data === undefined) return answer({ account: link.account, customer_id: formatId(link.cid) });

  if (!isImage(body.data)) return answer({ error: "not_an_image" }, 400);
  if (link.count >= MAX_UPLOADS) return answer({ error: "too_many" }, 429);
  try {
    const ads = await desk.adsOf(link.user);
    if (!ads) return answer({ error: "expired" }, 403);
    await save(desk.store, key, { ...link, count: link.count + 1 });
    // Names must be unique in the account, and every iPhone photo is called "image".
    const name = `${[...(words(body.name) || "image")].slice(0, 80).join("")} ${randomCode().slice(0, 5)}`;
    const { names } = await ads.mutate(link.cid, "assets", [{ create: { name, imageAsset: { data: body.data } } }], link.login, { validateOnly: false, partialFailure: false });
    const resource = names?.[0] ?? "";
    await desk.log.append([{ change_id: crypto.randomUUID().replaceAll("-", "").slice(0, 12), time: new Date().toISOString(), profile: desk.profile, user: link.email,
      customer_id: formatId(link.cid), account_name: link.account || null, tool: "upload_images", object: `image '${name}'`, field: "image", old: null, new: "added", resource,
      object_type: "image", object_id: lastId(resource), name, approved_by: "click" }]);
    return answer({ id: lastId(resource) });
  } catch (error) {
    if (error instanceof SignInExpired) return answer({ error: "expired" }, 403);
    if (error instanceof AdsError) return answer({ error: "google", message: error.message }, 502);
    throw error;
  }
}

/** A JPEG or PNG as base64, not above Google's limit */
const isImage = (data: unknown): data is string => typeof data === "string" && data.length <= MAX_BYTES * 4 / 3 && /^(\/9j\/|iVBORw0KGgo)/.test(data) && /^[A-Za-z0-9+/]+={0,2}$/.test(data);
