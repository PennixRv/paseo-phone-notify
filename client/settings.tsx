import { useCallback, useMemo, useState } from "react";
import { Text } from "react-native";
import { useRpc, useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsSection,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { preferences } from "../shared/preferences";
import { testPush } from "../shared/test-push";

type ReadySettings = Extract<
  ReturnType<typeof useSettings<typeof preferences.schema>>,
  { status: "ready" }
>;

export function NotifySettings({ theme }: PluginSurfaceProps) {
  const settings = useSettings(preferences);
  const style = useMemo(() => ({ color: theme.colors.foreground }), [theme]);
  const muted = useMemo(() => ({ color: theme.colors.foregroundMuted }), [theme]);

  if (settings.status === "loading") return <Text style={style}>Loading settings…</Text>;
  if (settings.status !== "ready") {
    return (
      <SettingsSection title="Phone notify">
        <Text style={style}>{settings.error}</Text>
        <SettingsAction label="Try again" actionLabel="Reload" onPress={settings.reload} />
        {settings.status === "invalid" ? (
          <SettingsAction label="Restore defaults" actionLabel="Reset" onPress={settings.reset} />
        ) : null}
      </SettingsSection>
    );
  }

  return <NotifyControls settings={settings} textStyle={style} mutedStyle={muted} />;
}

function NotifyControls({
  settings,
  textStyle,
  mutedStyle,
}: {
  settings: ReadySettings;
  textStyle: { color: string };
  mutedStyle: { color: string };
}) {
  const sendTest = useRpc(testPush);
  const [testDetail, setTestDetail] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);

  const save = useCallback(
    (patch: Partial<ReadySettings["values"]>) => {
      void settings.save({ ...settings.values, ...patch }, settings.revision);
    },
    [settings],
  );

  const onTest = useCallback(() => {
    setTesting(true);
    setTestDetail(null);
    void sendTest({})
      .then((result) => setTestDetail(result.detail))
      .catch((error: unknown) =>
        setTestDetail(error instanceof Error ? error.message : "Test notification failed"),
      )
      .finally(() => setTesting(false));
  }, [sendTest]);

  return (
    <SettingsSection title="Phone notify">
      <Text style={mutedStyle}>
        For a personal built-in Owner only. Sends to verifiable Owner phones through Expo, respecting
        device muting and hidden previews, even while you are looking at the agent. Defaults enable
        reply, error and permission previews; restoring defaults re-enables notifications. Confirm the
        recipients. Live revocation cannot be fully verified, and submitted messages cannot be recalled.
        Uses your existing Paseo connection; no new device enrollment or authentication method is required.
        Shared users or unknown subscription ownership are unsupported. Paseo may also send native notifications.
      </Text>
      <SettingsCard>
        <SettingsSwitch
          label="Enabled"
          value={settings.values.enabled}
          disabled={settings.saving}
          onValueChange={(enabled) => save({ enabled })}
        />
        <SettingsSwitch
          label="Turn finished"
          value={settings.values.onCompleted}
          disabled={settings.saving || !settings.values.enabled}
          onValueChange={(onCompleted) => save({ onCompleted })}
        />
        <SettingsSwitch
          label="Turn failed"
          value={settings.values.onFailed}
          disabled={settings.saving || !settings.values.enabled}
          onValueChange={(onFailed) => save({ onFailed })}
        />
        <SettingsSwitch
          label="Permission or question"
          value={settings.values.onPermission}
          disabled={settings.saving || !settings.values.enabled}
          onValueChange={(onPermission) => save({ onPermission })}
        />
        <SettingsSwitch
          label="Canceled turns"
          value={settings.values.onCanceled}
          disabled={settings.saving || !settings.values.enabled}
          onValueChange={(onCanceled) => save({ onCanceled })}
        />
        <SettingsSwitch
          label="Include subagents"
          value={settings.values.includeSubagents}
          disabled={settings.saving || !settings.values.enabled}
          onValueChange={(includeSubagents) => save({ includeSubagents })}
        />
      </SettingsCard>
      <SettingsAction
        label="Test push request"
        actionLabel={testing ? "Sending request…" : "Send test notification"}
        disabled={testing || !settings.values.enabled || settings.saving}
        onPress={onTest}
      />
      {testDetail ? (
        <Text accessibilityRole="alert" style={textStyle}>
          {testDetail}
        </Text>
      ) : null}
      {settings.saveError ? (
        <Text accessibilityRole="alert" style={textStyle}>
          {settings.saveError}
        </Text>
      ) : null}
    </SettingsSection>
  );
}
