import { useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useCallback, useMemo } from "react";
import { Text } from "react-native";
import { chatTitleSettings } from "../shared/settings";

const NAME_CHATS_HINT =
  "Agents give their chat a short title in each status card. Applies to agents created after you change it. A chat you renamed, or one named when it was created, keeps its title.";
const NAME_WORKSPACES_HINT =
  "The same title also names the workspace, so it follows the work when it changes direction. Only for a workspace with one chat, helpers aside. A workspace you renamed, or one named when it was created, keeps its name. The branch is never renamed.";

export function ChatTitleSettings({ theme }: PluginSurfaceProps) {
  const settings = useSettings(chatTitleSettings);
  const style = useMemo(() => ({ color: theme.colors.foreground }), [theme]);
  const ready = settings.status === "ready" ? settings : null;
  const changeNameChats = useCallback(
    (nameChats: boolean) => {
      if (ready) void ready.save({ ...ready.values, nameChats }, ready.revision);
    },
    [ready],
  );
  const changeNameWorkspaces = useCallback(
    (nameWorkspaces: boolean) => {
      if (ready) void ready.save({ ...ready.values, nameWorkspaces }, ready.revision);
    },
    [ready],
  );
  if (settings.status === "loading") return <Text style={style}>Loading settings…</Text>;
  if (settings.status !== "ready")
    return (
      <SettingsSection title="Chat and workspace titles">
        <Text style={style}>{settings.error}</Text>
        <SettingsAction label="Try again" actionLabel="Reload" onPress={settings.reload} />
        {settings.status === "invalid" ? <SettingsAction label="Restore the default" actionLabel="Reset" onPress={settings.reset} /> : null}
      </SettingsSection>
    );
  return (
    <SettingsSection title="Chat and workspace titles">
      <SettingsCard>
        <SettingsSwitch
          label="Name chats from the status card"
          hint={NAME_CHATS_HINT}
          value={settings.values.nameChats}
          disabled={settings.saving}
          error={settings.saveError}
          onValueChange={changeNameChats}
        />
        <SettingsSwitch
          label="Name workspaces from the status card"
          hint={NAME_WORKSPACES_HINT}
          value={settings.values.nameWorkspaces}
          disabled={settings.saving}
          error={settings.saveError}
          onValueChange={changeNameWorkspaces}
        />
      </SettingsCard>
    </SettingsSection>
  );
}
