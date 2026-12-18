import { css, languageChain, MnemonTooltip, SafeReveal, SourceTranslation, supportsSettingsSection, type DshLocale, type DshLocaleSnapshot, type SourceTranslate } from './presentation-shared.ts';
import type { SettingsSourceKey } from './settings-locale-keys.ts';
export { css, languageChain, MnemonTooltip, SafeReveal, SourceTranslation, supportsSettingsSection, type DshLocale, type DshLocaleSnapshot, type SettingsSourceKey, };
export declare function useT(): SourceTranslate<SettingsSourceKey>;
export declare function settingsTranslate(locale: DshLocale, chain: readonly string[] | undefined, language: string): SourceTranslate<SettingsSourceKey>;
