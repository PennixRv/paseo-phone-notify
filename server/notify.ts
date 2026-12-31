import type {
  PluginHandlerContext,
  PluginHookAgent,
  PluginSettings,
  PluginTurnOutcome,
} from "@getpaseo/plugin/server";
import type { PaseoAgent } from "@getpaseo/client";
import { getParentAgentIdFromLabels } from "@getpaseo/protocol/agent-labels";
import type { AgentPermissionRequest } from "@getpaseo/protocol/agent-types";
import { preferences, type NotifyPreferences } from "../shared/preferences";
import {
  previewText,
  sendPhonePush,
  type PhonePushResult,
  type PhonePushSubmission,
} from "./push";

type PaseoApi = PluginHandlerContext["paseo"];
type NotifyAgent = Pick<PluginHookAgent, "id" | "workspaceId" | "parentAgentId" | "title" | "background">;
type PermissionEvent = { agent: NotifyAgent; request: AgentPermissionRequest; observationCurrent: () => boolean };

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

export function createNotifier(settings: SettingsHandle, paseo: PaseoApi, serverId: string) {
  const pendingPermission = new Map<string, { submitted: boolean }>();
  const lifetime = new AbortController();

  async function eligible(agent: NotifyAgent, outcome?: PluginTurnOutcome, requestId?: string) {
    if (lifetime.signal.aborted) return false;
    const current = await paseo.agents.ref(agent.id).refresh();
    if (!current || (current.agent.workspaceId ?? null) !== agent.workspaceId || current.agent.archivedAt) return false;
    if (requestId && !current.agent.pendingPermissions.some(request => request.id === requestId)) return false;
    const prefs = await readPreferences(settings);
    return !lifetime.signal.aborted && prefs !== null && prefs.enabled &&
      shouldNotifyAgent(agent, prefs) && shouldNotifyAgent(snapshotAgent(current.agent), prefs) &&
      (requestId ? prefs.onPermission : outcome ? outcomeEnabled(outcome, prefs) : true);
  }

  return {
    onTurn(event: {
      agent: PluginHookAgent;
      turnId: string | null;
      outcome: PluginTurnOutcome;
      paseo: PaseoApi;
    }) {
      return lifetime.signal.aborted ? Promise.resolve()
        : deliverTurn(settings, event, paseo, serverId, () => eligible(event.agent, event.outcome), lifetime.signal);
    },
    observeAgent(agent: PaseoAgent, observationCurrent: () => boolean) {
      if (!observationCurrent()) return;
      const requests = new Set(agent.pendingPermissions.map(request => JSON.stringify([agent.id, request.id])));
      for (const key of pendingPermission.keys())
        if (JSON.parse(key)[0] === agent.id && !requests.has(key)) pendingPermission.delete(key);
      for (const request of agent.pendingPermissions)
        void this.onPermission({ agent: snapshotAgent(agent), request, observationCurrent }).catch(() => {
          console.error("phone-notify: pending permission could not be verified; nothing was submitted.");
        });
    },
    removeAgent(agentId: string) {
      for (const key of pendingPermission.keys()) if (JSON.parse(key)[0] === agentId) pendingPermission.delete(key);
    },
    clearPermissions() {
      for (const [key, attempt] of pendingPermission) if (!attempt.submitted) pendingPermission.delete(key);
    },
    async onPermission({ agent, request, observationCurrent }: PermissionEvent) {
      if (lifetime.signal.aborted || !observationCurrent()) return;
      const key = JSON.stringify([agent.id, request.id]);
      if (pendingPermission.has(key)) return;
      const token = { submitted: false };
      pendingPermission.set(key, token);

      const prefs = await readPreferences(settings);
      if (pendingPermission.get(key) !== token) return;
      if (!observationCurrent() || !prefs || !prefs.enabled || !prefs.onPermission || !shouldNotifyAgent(agent, prefs)) {
        pendingPermission.delete(key);
        return;
      }

      const result = await sendPhonePush({
        title: `${agentName(agent)} needs you`,
        body: permissionBody(request),
        data: attentionData(agent, "permission", serverId),
      }, paseo, async () => {
        if (!observationCurrent() || pendingPermission.get(key) !== token) return false;
        if (!await eligible(agent, undefined, request.id)) return false;
        return pendingPermission.get(key) === token;
      }, () => {
        if (!observationCurrent() || pendingPermission.get(key) !== token) return false;
        token.submitted = true;
        return true;
      });
      logResult(`permission agent=${agent.id} request=${JSON.stringify(request.id)}`, result);
      // A failed submission can still have reached Expo. Only release an unsent attempt here.
      if (result.devices === 0 && pendingPermission.get(key) === token) {
        pendingPermission.delete(key);
      }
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
      const result = await sendPhonePush({
        title: "Phone notify",
        body: "Test notification. Finished turns, failures, and requests that need you will also be sent to this phone.",
      }, paseo, async () => {
        const latest = await readPreferences(settings);
        return !lifetime.signal.aborted && latest !== null && latest.enabled;
      });
      logResult("test", result);
      const { devices, status, detail } = result;
      return { devices, status, detail };
    },
    dispose() {
      lifetime.abort();
      pendingPermission.clear();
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
  paseo: PaseoApi,
  serverId: string,
  beforeSubmit: () => Promise<boolean>,
  signal: AbortSignal,
): Promise<void> {
  const prefs = await readPreferences(settings);
  if (!prefs || !prefs.enabled || !shouldNotifyAgent(event.agent, prefs)) return;
  if (!outcomeEnabled(event.outcome, prefs)) return;

  const titleName = agentName(event.agent);
  const reason = event.outcome.kind === "failed" ? "error" : "finished";
  const title =
    event.outcome.kind === "failed"
      ? `${titleName} failed`
      : event.outcome.kind === "canceled"
        ? `${titleName} canceled`
        : `${titleName} finished`;
  const body = await turnBody(event, signal);
  const result = await sendPhonePush({
    title,
    body,
    data: attentionData(event.agent, reason, serverId),
  }, paseo, beforeSubmit);
  logResult(`${reason} agent=${event.agent.id} turn=${JSON.stringify(event.turnId)}`, result);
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

function outcomeEnabled(outcome: PluginTurnOutcome, prefs: NotifyPreferences) {
  return outcome.kind === "completed" ? prefs.onCompleted : outcome.kind === "failed" ? prefs.onFailed : prefs.onCanceled;
}

function snapshotAgent(agent: PaseoAgent): NotifyAgent {
  return { id: agent.id, workspaceId: agent.workspaceId ?? null, title: agent.title,
    parentAgentId: getParentAgentIdFromLabels(agent.labels), background: agent.background === true };
}

function shouldNotifyAgent(agent: NotifyAgent, prefs: NotifyPreferences): boolean {
  if (agent.background) return false;
  if (agent.parentAgentId && !prefs.includeSubagents) return false;
  return true;
}

function agentName(agent: NotifyAgent): string {
  const title = agent.title?.trim();
  return title && title.length > 0 ? title : "Agent";
}

async function turnBody(event: {
  agent: PluginHookAgent;
  turnId: string | null;
  outcome: PluginTurnOutcome;
  paseo: PaseoApi;
}, signal: AbortSignal): Promise<string> {
  if (event.outcome.kind === "failed") {
    return previewText(event.outcome.error.message) ?? "The turn failed.";
  }
  if (event.outcome.kind === "canceled") return "The turn was canceled.";
  const preview = await latestAssistantPreview(event.paseo, event.agent.id, event.turnId, signal);
  return preview ?? "The turn finished.";
}

async function latestAssistantPreview(
  paseo: PaseoApi,
  agentId: string,
  turnId: string | null,
  signal: AbortSignal,
): Promise<string | null> {
  if (!turnId) return null;
  try {
    let foundTurn = false;
    let preview: string | null = null;
    for await (const page of paseo.agents.ref(agentId).timeline.pages({
      direction: "tail", limit: 200, wholeTurns: true, signal,
    })) {
      for (const entry of [...page.entries].reverse() as TimelineEntry[]) {
        if (entry.turnId === turnId) {
          foundTurn = true;
          if (preview === null && entry.item?.type === "assistant_message")
            preview = previewText(entry.item.text);
        } else if (foundTurn && entry.turnId) return preview;
      }
    }
    return preview;
  } catch {
    console.error("phone-notify: current turn timeline could not be read completely; using a status-only notification.");
    return null;
  }
}

function permissionBody(request: PermissionEvent["request"]): string {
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
  agent: NotifyAgent,
  reason: "finished" | "error" | "permission",
  serverId: string,
): Record<string, unknown> {
  return {
    serverId,
    ...(agent.workspaceId ? { workspaceId: agent.workspaceId } : {}),
    agentId: agent.id,
    reason,
  };
}

function logResult(event: string, result: PhonePushSubmission): void {
  const tickets = result.ticketIds?.length
    ? ` expoTickets=${JSON.stringify(result.ticketIds)}`
    : "";
  const line = `phone-notify: ${event} devices=${result.devices} status=${result.status}${tickets}`;
  if (result.status === "accepted") console.log(line);
  else console.error(line, result.detail);
}
