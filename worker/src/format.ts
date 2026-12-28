// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// Small helpers for text and numbers.

/** One row of a query: "campaign.name" -> value. Fields that are not set are null. */
export type Row = Record<string, any>;

export const round = (value: number, digits = 2): number => Number(value.toFixed(digits));
/** At most 6 significant digits, without trailing zeros: 12.50 -> 12.5 */
export const short = (value: number): string => String(Number(value.toPrecision(6)));
export const signed = (value: number): string => (value >= 0 ? "+" : "") + value.toFixed(0);
export const money = (micros: number | null | undefined): number => round((micros ?? 0) / 1_000_000);
/** Like money(), but nothing set (or 0) stays null */
export const moneyOrNull = (micros: number | null | undefined): number | null => (micros ? money(micros) : null);
/** An amount as Google wants it: whole cents, in millionths, 64 bit numbers as text */
export const micros = (amount: number): string => String(Math.round(amount * 100) * 10_000);

export const words = (text: unknown): string => String(text ?? "").trim().split(/\s+/).join(" ");
export const length = (text: string): number => [...text].length; // characters, not UTF-16 units
export const quote = (values: string[]): string => values.map((v) => `'${v}'`).join(", ");
export const show = (value: unknown): string => (typeof value === "string" ? `'${value}'` : JSON.stringify(value));
export const lastId = (resource: string): string => resource.slice(resource.lastIndexOf("/") + 1);
export const unique = <T>(values: T[]): T[] => [...new Set(values)];
export const isNumber = (value: unknown): boolean => /^\d+$/.test(String(value ?? "").trim());
/** Same content, whatever the order of the keys */
export const same = (a: unknown, b: unknown): boolean => canonical(a) === canonical(b);

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return JSON.stringify(value ?? null);
  const entries = Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1));
  return JSON.stringify(entries);
}
