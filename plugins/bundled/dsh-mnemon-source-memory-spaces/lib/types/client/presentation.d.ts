import type labels from 'dsh-mnemon-source-memory-spaces/presentation/locales.json';
import { css, languageChain, MnemonTooltip, SafeReveal, SourceTranslation, supportsSettingsSection, type DshLocale, type DshLocaleSnapshot, type SourceTranslate } from './presentation-shared.ts';
export type SourceKey = keyof typeof labels.zh;
export { css, languageChain, MnemonTooltip, SafeReveal, SourceTranslation, supportsSettingsSection, type DshLocale, type DshLocaleSnapshot, };
export declare const sidebarCss: Readonly<Record<string, string>>;
export declare function useT(): SourceTranslate<SourceKey>;
export declare function settingsTranslate(locale: DshLocale, chain: readonly string[] | undefined, language: string): SourceTranslate<SourceKey>;
