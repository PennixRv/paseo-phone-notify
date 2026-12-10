import type {
  PluginHandlerContext,
  PluginHookAgent,
  PluginHookEvents,
  PluginSettings,
  PluginTurnOutcome,
} from "@getpaseo/plugin/server";
import { preferences, type NotifyPreferences } from "../shared/preferences";
import { paseoHome, previewText, readServerId, sendPhonePush, type PhonePushResult } from "./push";

type PaseoApi = PluginHandlerContext["paseo"];
type AgentPermissionRequest = PluginHookEvents["agent.permission.before"]["request"];

type SettingsHandle = PluginSettings<typeof preferences.schema>;
const readyPreferences = preferences.schema.extend({
  enabled: preferences.schema.shape.enabled.removeDefault(),
  onCompleted: preferences.schema.shape.onCompleted.removeDefault(),
  onFailed: preferences.schema.shape.onFailed.removeDefault(),
  onPermission: preferences.schema.shape.onPermission.removeDefault(),
  onCanceled: preferences.schema.shape.onCanceled.removeDefault(),
  includeSubagents: preferences.schema.shape.includeSubagents.removeDefault(),
});
const SETTINGS_ERROR =
  "Phone notify settings are unavailable or invalid. Open Plugins > Phone notify and reload or restore defaults before sending.";

interface TimelineEntry {
  turnId?: string | null;
  item?: { type?: string; text?: string };
}

export function createNotifier(settings: SettingsHandle) {
  const pendingPermission = new Map<string, symbol>();

  return {
    onTurn(event: {
      agent: PluginHookAgent;
      turnId: string | null;
      outcome: PluginTurnOutcome;
      paseo: PaseoApi;
    }) {
      return deliverTurn(settings, event);
    },
    async onPermission(event: { agent: PluginHookAgent; request: AgentPermissionRequest }) {
      if (pendingPermission.has(event.agent.id)) return;
      const token = Symbol();
      pendingPermission.set(event.agent.id, token);
      let accepted = false;
      try {
        const result = await deliverPermission(settings, event);
        accepted = result.status === "accepted";
      } finally {
        if (!accepted && pendingPermission.get(event.agent.id) === token) {
          pendingPermission.delete(event.agent.id);
        }
      }
    },
    onPermissionResolved(agentId: string) {
      pendingPermission.delete(agentId);
    },
    async test(): Promise<PhonePushResult> {
      const prefs = await readPreferences(settings);
      if (!prefs) return { devices: 0, status: "failed", detail: SETTINGS_ERROR };
      if (!prefs.enabled) {
        return {
          devices: 0,
          status: "skipped",
          detail: "Phone notify is disabled. Enable it before sending a test.",
        };
      }
      return sendPhonePush({
        title: "Phone notify",
        body: "Test notification. Finished turns, failures, and requests that need you will also be sent to this phone.",
      });
    },
  };
}

async function deliverTurn(
  settings: SettingsHandle,
  event: {
    agent: PluginHookAgent;
    turnId: string | null;
    outcome: PluginTurnOutcome;
    paseo: PaseoApi;
  },
): Promise<void> {
  const prefs = await readPreferences(settings);
  if (!prefs || !prefs.enabled || !shouldNotifyAgent(event.agent, prefs)) return;
  if (event.outcome.kind === "completed" && !prefs.onCompleted) return;
  if (event.outcome.kind === "failed" && !prefs.onFailed) return;
  if (event.outcome.kind === "canceled" && !prefs.onCanceled) return;

  const titleName = agentName(event.agent);
  const reason = event.outcome.kind === "failed" ? "error" : "finished";
  const title =
    event.outcome.kind === "failed"
      ? `${titleName} failed`
      : event.outcome.kind === "canceled"
        ? `${titleName} canceled`
        : `${titleName} finished`;
  const body = await turnBody(event);
  const result = await sendPhonePush({
    title,
    body,
    data: attentionData(event.agent, reason),
  });
  logResult(event.agent.id, reason, result);
}

async function deliverPermission(
  settings: SettingsHandle,
  event: { agent: PluginHookAgent; request: AgentPermissionRequest },
): Promise<PhonePushResult> {
  const prefs = await readPreferences(settings);
  if (!prefs) return { devices: 0, status: "failed", detail: SETTINGS_ERROR };
  if (!prefs.enabled || !prefs.onPermission || !shouldNotifyAgent(event.agent, prefs)) {
    return {
      devices: 0,
      status: "skipped",
      detail: "Permission notification is disabled for this agent.",
    };
  }
  const result = await sendPhonePush({
    title: `${agentName(event.agent)} needs you`,
    body: permissionBody(event.request),
    data: attentionData(event.agent, "permission"),
  });
  logResult(event.agent.id, "permission", result);
  return result;
}

async function readPreferences(settings: SettingsHandle): Promise<NotifyPreferences | null> {
  try {
    const state = await settings.read();
    if (state.status === "ready") {
      const parsed = readyPreferences.safeParse(state.values);
      if (parsed.success) return parsed.data;
    }
  } catch {
    // A failed read is not a first-run initialization.
  }
  console.error("phone-notify:", SETTINGS_ERROR);
  return null;
}

function shouldNotifyAgent(agent: PluginHookAgent, prefs: NotifyPreferences): boolean {
  if (agent.background) return false;
  if (agent.parentAgentId && !prefs.includeSubagents) return false;
  return true;
}

function agentName(agent: PluginHookAgent): string {
  const title = agent.title?.trim();
  return title && title.length > 0 ? title : "Agent";
}

async function turnBody(event: {
  agent: PluginHookAgent;
  turnId: string | null;
  outcome: PluginTurnOutcome;
  paseo: PaseoApi;
}): Promise<string> {
  if (event.outcome.kind === "failed") {
    return previewText(event.outcome.error.message) ?? "The turn failed.";
  }
  if (event.outcome.kind === "canceled") return "The turn was canceled.";
  const preview = await latestAssistantPreview(event.paseo, event.agent.id, event.turnId);
  return preview ?? "The turn finished.";
}

async function latestAssistantPreview(
  paseo: PaseoApi,
  agentId: string,
  turnId: string | null,
): Promise<string | null> {
  if (!turnId) return null;
  try {
    const page = await paseo.agents.ref(agentId).timeline.refetch({
      direction: "tail",
      limit: 1,
      wholeTurns: true,
    });
    const entries = (page.entries ?? []) as TimelineEntry[];
    const lastReply = entries.findLast(
      ({ turnId: entryTurnId, item }) =>
        entryTurnId === turnId && item?.type === "assistant_message" && Boolean(item.text?.trim()),
    );
    return previewText(lastReply?.item?.text);
  } catch (error) {
    console.error(
      "phone-notify: timeline read failed",
      error instanceof Error ? error.message : "unknown",
    );
    return null;
  }
}

function permissionBody(request: AgentPermissionRequest): string {
  const title = request.title?.trim();
  const description = request.description?.trim();
  const parts = [title, description && description !== title ? description : null].filter(
    (part): part is string => !!part,
  );
  if (parts.length > 0) return previewText(parts.join(" ")) ?? "A request needs you.";
  const name = request.name?.trim();
  return name && name.length > 0 ? name : "A request needs you.";
}

function attentionData(
  agent: PluginHookAgent,
  reason: "finished" | "error" | "permission",
): Record<string, unknown> {
  const serverId = readServerId(paseoHome());
  return {
    ...(serverId ? { serverId } : {}),
    ...(agent.workspaceId ? { workspaceId: agent.workspaceId } : {}),
    agentId: agent.id,
    reason,
  };
}

function logResult(agentId: string, reason: string, result: PhonePushResult): void {
  if (result.status === "skipped") return;
  const line = `phone-notify: ${reason} agent=${agentId} devices=${result.devices} status=${result.status}`;
  if (result.status === "accepted") console.log(line);
  else console.error(line, result.detail);
}
