import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";
const PREVIEW_LIMIT = 220;

export interface PhonePush {
  title: string;
  body: string;
  data?: Record<string, unknown>;
}

export interface PhonePushResult {
  devices: number;
  status: "sent" | "no-device" | "failed";
  detail: string;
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

export function previewText(text: string | null | undefined): string | null {
  if (!text) return null;
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return null;
  if (normalized.length <= PREVIEW_LIMIT) return normalized;
  const trimmed = normalized.slice(0, PREVIEW_LIMIT - 3).trimEnd();
  return trimmed.length > 0 ? `${trimmed}...` : normalized.slice(0, PREVIEW_LIMIT);
}

export async function sendPhonePush(message: PhonePush): Promise<PhonePushResult> {
  const tokens = loadActivePushTokens(paseoHome());
  if (tokens.length === 0) {
    return {
      devices: 0,
      status: "no-device",
      detail: "No active phone subscription. Open Paseo on the phone, connect it to this host, and try again.",
    };
  }

  let response: Response;
  try {
    response = await fetch(EXPO_PUSH_URL, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify(
        tokens.map((token) => ({
          to: token,
          title: message.title,
          body: message.body,
          sound: "default",
          ...(message.data ? { data: message.data } : {}),
        })),
      ),
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : "Network request failed";
    return { devices: tokens.length, status: "failed", detail };
  }

  if (!response.ok) {
    return {
      devices: tokens.length,
      status: "failed",
      detail: `Expo returned HTTP ${response.status}`,
    };
  }

  let payload: unknown;
  try {
    payload = (await response.json()) as unknown;
  } catch {
    return { devices: tokens.length, status: "sent", detail: `Sent to ${tokens.length} phone(s).` };
  }

  const tickets = expoTickets(payload);
  const failure = tickets.find((ticket) => ticket.status === "error");
  if (failure) {
    return {
      devices: tokens.length,
      status: "failed",
      detail: failure.message ?? failure.details?.error ?? "Expo rejected the notification",
    };
  }

  return { devices: tokens.length, status: "sent", detail: `Sent to ${tokens.length} phone(s).` };
}

function expoTickets(payload: unknown): ExpoTicket[] {
  if (!payload || typeof payload !== "object") return [];
  const data = (payload as { data?: unknown }).data;
  if (!Array.isArray(data)) return [];
  return data.filter((ticket): ticket is ExpoTicket => !!ticket && typeof ticket === "object");
}

interface ExpoTicket {
  status?: string;
  message?: string;
  details?: { error?: string };
}
