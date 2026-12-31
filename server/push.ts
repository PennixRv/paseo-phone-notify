import { readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { AccessAccountEntry, PaseoApi } from "@getpaseo/client";
import { BUILT_IN_OWNER_ACCOUNT_ID } from "@getpaseo/protocol/access";
import { NotificationPreferencesSchema, NotificationPluginsPreferencesSchema,
  normalizeNotificationPreferences, shouldDeliverNotification } from "@getpaseo/protocol/notification-preferences";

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

class PushEligibilityError extends Error {}

const phonePreferences = NotificationPreferencesSchema.extend({
  enabled: z.boolean(), hidePreviews: z.boolean(), plugins: NotificationPluginsPreferencesSchema.required(),
});
const subscription = z.object({
  token: z.string().trim().min(1), expiresAt: z.iso.datetime({ offset: true }),
  preferences: phonePreferences,
  auth: z.object({
    version: z.literal(1), accountId: z.literal(BUILT_IN_OWNER_ACCOUNT_ID), sessionId: z.string().min(1),
    authMethod: z.enum(["local_credential", "password", "device_key"]),
    parentSessionId: z.null(), credentialId: z.string().min(1).nullable(),
    permissionCeiling: z.null(), scope: z.null(), sessionExpiresAt: z.iso.datetime({ offset: true }).nullable(),
  }),
});

async function personalOwner(paseo: PaseoApi) {
  const { accounts } = await paseo.access.accounts.list();
  const humans = accounts.filter(account => !account.service);
  const owner = humans.length === 1 && humans[0].id === BUILT_IN_OWNER_ACCOUNT_ID ? humans[0] : undefined;
  if (!owner) throw new PushEligibilityError("Only a personal built-in Owner deployment is supported; no push was submitted.");
  const sessions = await paseo.access.sessions.list({ includeInternal: false });
  for (const session of sessions) {
    if (accounts.some(account => account.service && account.id === session.accountId)) continue;
    if (session.accountId !== owner.id || !["local_credential", "password", "device_key"].includes(session.authMethod ?? ""))
      throw new PushEligibilityError("External or unknown account authentication is unsupported; no push was submitted.");
  }
  return { owner, sessions };
}

function activeSubscriptions(home: string, owner: AccessAccountEntry,
  sessions: Awaited<ReturnType<PaseoApi["access"]["sessions"]["list"]>>, now = Date.now()) {
  let raw: string;
  try {
    raw = readFileSync(join(home, "push-tokens.json"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new PushEligibilityError("The phone subscription store could not be read; check its owner and access before retrying.");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new PushEligibilityError("The phone subscription store contains invalid JSON; preserve it and reconnect through Paseo.");
  }
  const store = z.object({ subscriptions: z.array(z.unknown()) }).safeParse(parsed);
  if (!store.success) throw new PushEligibilityError("The phone subscription store has an unknown structure; no push was submitted.");
  const subscriptions = store.data.subscriptions;
  const active: z.output<typeof subscription>[] = [];
  const seen = new Set<string>();
  for (const value of subscriptions) {
    const lease = z.object({ expiresAt: z.iso.datetime({ offset: true }) }).safeParse(value);
    if (!lease.success) throw new PushEligibilityError("A phone subscription lease is unreadable; no push was submitted.");
    if (Date.parse(lease.data.expiresAt) <= now) continue;
    const checked = subscription.safeParse(value);
    if (!checked.success) throw new PushEligibilityError("Phone ownership or notification preferences are unknown or unsupported; reconnect the Owner phone through Paseo.");
    const candidate = checked.data;
    if (candidate.auth.sessionExpiresAt !== null && Date.parse(candidate.auth.sessionExpiresAt) <= now) continue;
    if (candidate.auth.authMethod === "device_key" && candidate.auth.credentialId === null)
      throw new PushEligibilityError("The phone device credential is unknown; reconnect the Owner phone through Paseo.");
    const connected = sessions.find(session => session.sessionId === candidate.auth.sessionId);
    if (connected) {
      if (connected.accountId !== candidate.auth.accountId || connected.authMethod !== candidate.auth.authMethod
          || connected.credentialId !== candidate.auth.credentialId)
        throw new PushEligibilityError("The phone subscription conflicts with its current public session; no push was submitted.");
      if (!connected.permissions.includes("workspace.read")) continue;
    }
    if (candidate.auth.credentialId !== null) {
      if (!owner.credentials) throw new PushEligibilityError("Current Owner credentials are unavailable; no push was submitted.");
      if (!owner.credentials.some(credential =>
        credential.id === candidate.auth.credentialId && credential.revokedAt === null)) continue;
    }
    if (seen.has(candidate.token)) throw new PushEligibilityError("Duplicate phone subscriptions require native reconciliation; no push was submitted.");
    seen.add(candidate.token);
    active.push(candidate);
  }
  return active;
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

export async function sendPhonePush(message: PhonePush, paseo: PaseoApi,
  beforeSubmit: () => Promise<boolean>, onSubmit: () => boolean = () => true): Promise<PhonePushSubmission> {
  let active: ReturnType<typeof activeSubscriptions>;
  try {
    // Public account/credential facts are re-read for every submission, never cached as an authorization engine.
    const { owner, sessions } = await personalOwner(paseo);
    if (!await beforeSubmit()) return { devices: 0, status: "skipped", detail: "Notification is no longer eligible; nothing was submitted." };
    // No await after this read: consume the latest device preferences immediately before fetch.
    active = activeSubscriptions(paseoHome(), owner, sessions);
  } catch (error) {
    return { devices: 0, status: "failed", detail: error instanceof PushEligibilityError ? error.message
      : "Public Owner or subscription state could not be verified; no notification was submitted." };
  }
  if (active.length === 0) {
    return {
      devices: 0,
      status: "no-device",
      detail: "No active phone subscription. Open Paseo on the phone, connect it to this host, and try again.",
    };
  }
  const eligible = active.filter(item => shouldDeliverNotification(normalizeNotificationPreferences(item.preferences),
    { kind: "plugin", pluginId: "phone-notify" }));
  if (!eligible.length) return { devices: 0, status: "skipped", detail: "Phone notification preferences disable or mute Phone notify." };
  const tokens = eligible.map(item => item.token);
  if (!onSubmit()) return { devices: 0, status: "skipped", detail: "The permission observation changed; nothing was submitted." };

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
        eligible.map(({ token, preferences }) => ({
          to: token,
          title: preferences.hidePreviews ? hostname() + " · Phone notify" : title,
          body: preferences.hidePreviews ? "An agent needs your attention. Open Paseo to view it." : message.body,
          sound: "default",
          priority: "high",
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
