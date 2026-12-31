// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// Keys, encryption and digests, all from the built-in Web Crypto.

const bytes = (text: string) => new TextEncoder().encode(text);
const base64 = (buffer: ArrayBuffer | Uint8Array) => {
  let text = "";
  for (const byte of new Uint8Array(buffer)) text += String.fromCharCode(byte);
  return btoa(text);
};
export const unbase64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
const urlSafe = (text: string) => text.replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

/** 256 random bits, safe in URLs */
export const randomCode = (): string => urlSafe(base64(crypto.getRandomValues(new Uint8Array(32))));

/** SHA-256, base64url. Also what PKCE (S256) uses. */
export const sha256 = async (text: string): Promise<string> => urlSafe(base64(await crypto.subtle.digest("SHA-256", bytes(text))));

export async function hmac(secret: string, text: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", bytes(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return urlSafe(base64(await crypto.subtle.sign("HMAC", key, bytes(text)))).slice(0, 32);
}

/** One secret per server (salt) and purpose, 64 hex characters */
export async function deriveSecret(master: string, salt: string, purpose: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", bytes(master), "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: bytes(salt), info: bytes(`ads-pilot:${purpose}`) }, key, 256);
  return [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Encrypts JSON values with AES-GCM. */
export class Sealer {
  #key: Promise<CryptoKey>;

  constructor(secret: string) {
    const raw = Uint8Array.from(secret.match(/../g) ?? [], (hex) => parseInt(hex, 16));
    this.#key = crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
  }

  async seal(value: unknown): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await this.#key, bytes(JSON.stringify(value)));
    return `${base64(iv)}.${base64(data)}`;
  }

  async open<T>(sealed: string): Promise<T> {
    const [iv, data] = sealed.split(".").map(unbase64);
    return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, await this.#key, data)));
  }
}
