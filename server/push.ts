import { readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { z } from "zod";

const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";
const PREVIEW_LIMIT = 220;
const PUSH_TIMEOUT_MS = 10_000;
const expoPushResponse = z.object({
  data: z.array(z.discriminatedUnion("status", [
    z.object({ status: z.literal("ok"), id: z.string().min(1) }),
    z.object({
      status: z.literal("error"),
      message: z.string().optional(),
      details: z.object({ error: z.string().optional() }).optional(),
    }),
  ])),
});

export interface PhonePush {
  title: string;
  body: string;
  data?: Record<string, unknown>;
}

export interface PhonePushResult {
  devices: number;
  status: "accepted" | "skipped" | "no-device" | "failed";
  detail: string;
}

export interface PhonePushSubmission extends PhonePushResult {
  ticketIds?: string[];
}

export function paseoHome(): string {
  const configured = process.env.PASEO_HOME?.trim();
  return configured ? configured : join(homedir(), ".paseo");
}

export function loadActivePushTokens(home: string, now = Date.now()): string[] {
  let raw: string;
  try {
    raw = readFileSync(join(home, "push-tokens.json"), "utf8");
  } catch {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object") return [];

  const subscriptions = (parsed as { subscriptions?: unknown }).subscriptions;
  if (!Array.isArray(subscriptions)) return [];

  const tokens: string[] = [];
  for (const value of subscriptions) {
    if (!value || typeof value !== "object") continue;
    const candidate = value as { token?: unknown; expiresAt?: unknown };
    if (typeof candidate.token !== "string" || typeof candidate.expiresAt !== "string") continue;
    const token = candidate.token.trim();
    const expiresAt = Date.parse(candidate.expiresAt);
    if (!token || !Number.isFinite(expiresAt) || expiresAt <= now) continue;
    tokens.push(token);
  }
  return tokens;
}

export function readServerId(home: string): string | null {
  try {
    const id = readFileSync(join(home, "server-id"), "utf8").trim();
    return id.length > 0 ? id : null;
  } catch {
    return null;
  }
}

function markdownToText(text: string): string {
  // Preserve code and escaped punctuation while removing surrounding Markdown syntax.
  const literals: string[] = [];
  const preserve = (value: string) => "\0" + (literals.push(value) - 1) + "\0";

  return text
    .replace(/\0/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/^[ \t]*(`{3,}|~{3,})[^\n]*\n([\s\S]*?)^[ \t]*\1[ \t]*$/gm,
      (_block, _fence, code: string) => preserve(code))
    .replace(/(?<![\\`])(`+)(?!`)([^\n]+?)(?<!`)\1(?!`)/g,
      (_span, _delimiter, code: string) => preserve(code))
    .replace(/\\([\\\x60*_\[\]{}()#+\-.!|>~])/g, (_escape, value: string) => preserve(value))
    .replace(/^[ \t]*(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/gm, "")
    .replace(/^[ \t]*\|(?:[ \t]*:?-{3,}:?[ \t]*\|)+[ \t]*$/gm, "")
    .replace(/^[ \t]*\|([^\n]*)\|[ \t]*$/gm, (_row, cells: string) => cells.split("|").join(" "))
    .replace(/^[ \t]*(?:(?:#{1,6}|[-+*]|\d+[.)])[ \t]+|>[ \t]*)+/gm, "")
    .replace(/!?\[([^\]\n]*)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, "$1")
    .replace(/<(https?:\/\/[^<>\s]+)>/g, "$1")
    .replace(/\*\*\*(\S(?:[^\n]*?\S)?)\*\*\*/g, "$1")
    .replace(/\*\*(\S(?:[^\n]*?\S)?)\*\*/g, "$1")
    .replace(/(?<![\p{L}\p{N}_])__(\S(?:[^\n]*?\S)?)__(?![\p{L}\p{N}_])/gu, "$1")
    .replace(/(?<!\*)\*(?![\s*])([^*\n]+)\*(?!\*)/g, "$1")
    .replace(/(?<![\p{L}\p{N}_])_(?![\s_])([^_\n]+)_(?![\p{L}\p{N}_])/gu, "$1")
    .replace(/~~(\S(?:[^\n]*?\S)?)~~/g, "$1")
    .replace(/\0(\d+)\0/g, (_placeholder, index: string) => literals[Number(index)])
    .replace(/\s+/g, " ")
    .trim();
}

export function previewText(text: string | null | undefined): string | null {
  if (!text) return null;
  const normalized = markdownToText(text);
  if (!normalized) return null;
  if (normalized.length <= PREVIEW_LIMIT) return normalized;
  const trimmed = normalized.slice(0, PREVIEW_LIMIT - 3).trimEnd();
  return trimmed.length > 0 ? `${trimmed}...` : normalized.slice(0, PREVIEW_LIMIT);
}

export async function sendPhonePush(message: PhonePush): Promise<PhonePushSubmission> {
  const tokens = loadActivePushTokens(paseoHome());
  if (tokens.length === 0) {
    return {
      devices: 0,
      status: "no-device",
      detail: "No active phone subscription. Open Paseo on the phone, connect it to this host, and try again.",
    };
  }

  const title = hostname() + " · " + (markdownToText(message.title) || "Phone notify");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), PUSH_TIMEOUT_MS);
  try {
    const response = await fetch(EXPO_PUSH_URL, {
      method: "POST",
      signal: controller.signal,
      headers: {
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify(
        tokens.map((token) => ({
          to: token,
          title,
          body: message.body,
          sound: "default",
          ...(message.data ? { data: message.data } : {}),
        })),
      ),
    });

    if (!response.ok) {
      return {
        devices: tokens.length,
        status: "failed",
        detail: `Expo returned HTTP ${response.status}. Acceptance was not confirmed.`,
      };
    }

    const parsed = expoPushResponse.safeParse(await response.json());
    if (!parsed.success || parsed.data.data.length !== tokens.length) {
      return {
        devices: tokens.length,
        status: "failed",
        detail: "Expo returned an invalid push ticket response. Acceptance was not confirmed.",
      };
    }
    const tickets = parsed.data.data;
    const ticketIds = tickets.filter((ticket) => ticket.status === "ok").map((ticket) => ticket.id);
    const failure = tickets.find((ticket) => ticket.status === "error");
    if (failure) {
      const error = tokens.reduce(
        (detail, token) => detail.replaceAll(token, "[redacted]"),
        failure.message ?? failure.details?.error ?? "Expo rejected the notification.",
      );
      return {
        devices: tokens.length,
        status: "failed",
        detail: ticketIds.length
          ? `Expo accepted ${ticketIds.length} of ${tokens.length} subscriptions. Device delivery is not confirmed. ${error}`
          : error,
        ticketIds,
      };
    }
    return {
      devices: tokens.length,
      status: "accepted",
      detail: `Expo accepted notifications for ${tokens.length} phone subscription(s). Device delivery is not confirmed.`,
      ticketIds,
    };
  } catch {
    return {
      devices: tokens.length,
      status: "failed",
      detail: controller.signal.aborted
        ? "Push request timed out. Acceptance and device delivery are unconfirmed."
        : "Push request failed or its ticket could not be read. Acceptance and device delivery are unconfirmed.",
    };
  } finally {
    clearTimeout(timeout);
  }
}
