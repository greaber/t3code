import { MAX_AGENT_INSTRUCTIONS_LENGTH, type ServerSettingsPatch } from "@t3tools/contracts";
import { T, useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useRef } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput } from "../../../components/ui/AppText";
import { SettingsSection } from "./SettingsSection";

export function AgentInstructionsSettings(props: {
  instructions: string | null;
  footer?: string | undefined;
  disabled: boolean;
  onChange: (patch: ServerSettingsPatch) => void;
}) {
  const gt = useGT();
  // Save on exit too: Android Back hides the keyboard without ending editing.
  const draft = useRef<{ text: string; over: string | null } | undefined>(undefined);
  const take = (): ServerSettingsPatch => {
    const current = draft.current;
    draft.current = undefined;
    if (current === undefined || current.over !== props.instructions) return {};
    const value = current.text.trim();
    return props.instructions === null || value !== props.instructions
      ? { agentInstructions: value }
      : {};
  };
  const send = (patch: ServerSettingsPatch) => {
    if (Object.keys(patch).length > 0) props.onChange(patch);
  };
  const saveDraft = useEffectEvent(() => send(take()));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- saves unsent agent instructions draft to server settings when the section unmounts
  useEffect(() => () => saveDraft(), []);

  return (
    <SettingsSection
      title={gt("Agent instructions")}
      footer={props.footer}
      trailing={
        props.instructions === null ? (
          <Text className="text-xs text-foreground-muted">
            <T>Mixed</T>
          </Text>
        ) : null
      }
    >
      <View className="gap-2 px-4 py-3">
        <Text className="text-sm text-foreground-muted">
          <T>Sent to every agent across all harnesses. Synced across connected environments.</T>
        </Text>
        <AppTextInput
          key={props.instructions}
          accessibilityLabel={gt("Agent instructions")}
          maxLength={MAX_AGENT_INSTRUCTIONS_LENGTH}
          onChangeText={(text) => {
            draft.current = { text, over: props.instructions };
          }}
          defaultValue={props.instructions ?? ""}
          placeholder={
            props.instructions === null
              ? gt("Mixed. Enter instructions for all selected targets.")
              : gt("Add guidance that every agent should follow across projects and harnesses.")
          }
          editable={!props.disabled}
          multiline
          autoCapitalize="sentences"
          className="min-h-28 rounded-xl px-3 py-2 text-base text-foreground"
          onEndEditing={() => send(take())}
        />
      </View>
    </SettingsSection>
  );
}
