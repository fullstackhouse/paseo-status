import { useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useCallback, useMemo, useState } from "react";
import { Text } from "react-native";
import { type ChatTitleSettingsValues, chatTitleSettings } from "../shared/settings";

const NAME_CHATS_HINT =
  "Agents give their chat a short title in each status card. Applies to agents created after you change it. A chat you renamed, or one named when it was created, keeps its title.";
const NAME_WORKSPACES_HINT =
  "Agents give their workspace a short title in each status card, so its name follows the work when it changes direction. Agents created while both switches were off don't send one. Only for a workspace with one chat, helpers aside. A workspace you renamed, or one named when it was created, keeps its name. The branch is never renamed.";

export function ChatTitleSettings({ theme }: PluginSurfaceProps) {
  const settings = useSettings(chatTitleSettings);
  const style = useMemo(() => ({ color: theme.colors.foreground }), [theme]);
  // The host reports one save error for the whole form; it belongs under the switch that was changed.
  const [lastChanged, setLastChanged] = useState<keyof ChatTitleSettingsValues | null>(null);
  const ready = settings.status === "ready" ? settings : null;
  const changeNameChats = useCallback(
    (nameChats: boolean) => {
      setLastChanged("nameChats");
      if (ready) void ready.save({ ...ready.values, nameChats }, ready.revision);
    },
    [ready],
  );
  const changeNameWorkspaces = useCallback(
    (nameWorkspaces: boolean) => {
      setLastChanged("nameWorkspaces");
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
          error={lastChanged === "nameChats" ? settings.saveError : null}
          onValueChange={changeNameChats}
        />
        <SettingsSwitch
          label="Name workspaces from the status card"
          hint={NAME_WORKSPACES_HINT}
          value={settings.values.nameWorkspaces}
          disabled={settings.saving}
          error={lastChanged === "nameWorkspaces" ? settings.saveError : null}
          onValueChange={changeNameWorkspaces}
        />
      </SettingsCard>
    </SettingsSection>
  );
}
