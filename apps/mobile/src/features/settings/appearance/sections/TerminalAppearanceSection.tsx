import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";
import {
  MAX_TERMINAL_FONT_SIZE,
  MIN_TERMINAL_FONT_SIZE,
  TERMINAL_FONT_SIZE_STEP,
} from "../../../../lib/appearancePreferences";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../../../state/preferences";
import { useAtomCommand } from "../../../../state/use-atom-command";
import { SettingsSection } from "../../components/SettingsSection";
import { SettingsSwitchRow } from "../../components/SettingsSwitchRow";
import { useAppearancePreferences } from "../AppearancePreferencesProvider";
import {
  AppearancePreviewSeparator,
  TerminalAppearancePreview,
} from "../components/AppearancePreviews";
import { FontSizeSliderRow } from "../components/FontSizeSliderRow";

export function TerminalAppearanceSection() {
  const gt = useGT();
  const { isReady, appearance, setTerminalFontSize } = useAppearancePreferences();
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const preferencesReady = AsyncResult.isSuccess(preferences) && !preferences.waiting;
  const showInThreadHeader = AsyncResult.isSuccess(preferences)
    ? preferences.value.showThreadHeaderTerminal !== false
    : true;
  const custom = appearance.isTerminalFontSizeCustom;

  const handleToggleCustom = (enabled: boolean) => {
    setTerminalFontSize(enabled ? appearance.terminalFontSize : null);
  };

  const handleToggleHeaderTerminal = (enabled: boolean) => {
    void savePreferences({ showThreadHeaderTerminal: enabled });
  };

  return (
    <SettingsSection title={gt("Terminal", { $context: "settings section for the terminal" })}>
      <TerminalAppearancePreview fontSize={appearance.terminalFontSize} />
      <AppearancePreviewSeparator />
      <SettingsSwitchRow
        disabled={!preferencesReady}
        icon="terminal"
        label={gt("Show in thread header")}
        subtitle={gt("When off, Terminal moves into the thread menu.")}
        onValueChange={handleToggleHeaderTerminal}
        value={showInThreadHeader}
      />
      <SettingsSwitchRow
        disabled={!isReady}
        icon="textformat.size"
        label={gt("Custom font size")}
        onValueChange={handleToggleCustom}
        value={custom}
      />
      {custom ? (
        <FontSizeSliderRow
          disabled={!isReady}
          icon="textformat.size"
          label={gt("Font size")}
          max={MAX_TERMINAL_FONT_SIZE}
          min={MIN_TERMINAL_FONT_SIZE}
          onChange={setTerminalFontSize}
          step={TERMINAL_FONT_SIZE_STEP}
          value={appearance.terminalFontSize}
          valueLabel={gt("{size} pt", { size: appearance.terminalFontSize.toFixed(1) })}
        />
      ) : null}
    </SettingsSection>
  );
}
