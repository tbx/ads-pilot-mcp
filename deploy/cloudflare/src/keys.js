// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// Keys and encryption for customer records. ENCRYPTION_SECRET itself never reaches a customer's container.

const bytes = (string) => new TextEncoder().encode(string);
const base64 = (buffer) => btoa(String.fromCharCode(...new Uint8Array(buffer)));
const unbase64 = (string) => Uint8Array.from(atob(string), (c) => c.charCodeAt(0));

/** 256 random bits, safe in URLs */
export const newCode = () =>
  base64(crypto.getRandomValues(new Uint8Array(32))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

export const sha256 = async (string) => base64(await crypto.subtle.digest("SHA-256", bytes(string)));

/** One secret per customer (salt) and purpose, 64 hex characters */
export async function deriveSecret(master, salt, purpose) {
  const key = await crypto.subtle.importKey("raw", bytes(master), "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: bytes(salt), info: bytes(`ads-pilot:${purpose}`) }, key, 256);
  return [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const aesKey = async (secret) => {
  const raw = Uint8Array.from(secret.match(/../g), (hex) => parseInt(hex, 16));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
};

export async function seal(secret, value) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(secret), bytes(JSON.stringify(value)));
  return `${base64(iv)}.${base64(data)}`;
}

export async function open(secret, sealed) {
  const [iv, data] = sealed.split(".").map(unbase64);
  return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, await aesKey(secret), data)));
}
