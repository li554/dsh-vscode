import { type JSX, type ReactNode } from 'react';
import { type MnemonKey, type MnemonTooltipProps } from 'dsh-mnemon/client';
export declare const css: Readonly<Record<string, string>>;
export declare function supportsSettingsSection(section: 'policy' | 'recall'): boolean;
export declare function SafeReveal(props: {
    children: ReactNode;
    className?: string | undefined;
}): JSX.Element | null;
export declare function MnemonTooltip(props: MnemonTooltipProps): JSX.Element;
export type SourceTranslate<K extends string = string> = (key: K | MnemonKey, params?: Record<string, unknown>) => string;
type BaseTranslate = (key: MnemonKey, params?: Record<string, unknown>) => string;
export interface DshLocale {
    bind(namespace: 'mnemon'): BaseTranslate;
    getSnapshot?(): DshLocaleSnapshot;
    subscribe?(listener: () => void): () => void;
}
export interface DshLocaleSnapshot {
    active: string;
    locales: readonly {
        id: string;
        fallback?: string;
    }[];
}
export declare const SourceTranslation: import("react").Provider<BaseTranslate | undefined>;
export declare const SHIPPED_LOCALES: readonly ["en", "zh", "ja", "es", "fr", "de", "ru", "pt"];
export type ShippedLocale = typeof SHIPPED_LOCALES[number];
export type LocalePreference = string | readonly string[];
export declare function sourceTranslate<K extends string>(dictionaries: Readonly<Record<ShippedLocale, Readonly<Record<K, string>>>>, bound: SourceTranslate<K>, preference: LocalePreference): SourceTranslate<K>;
export declare function useSourceT<K extends string>(dictionaries: Readonly<Record<ShippedLocale, Readonly<Record<K, string>>>>): SourceTranslate<K>;
export declare function languageChain(snapshot: DshLocaleSnapshot): string[];
export declare function translateSettings<K extends string>(dictionaries: Readonly<Record<ShippedLocale, Readonly<Record<K, string>>>>, locale: DshLocale, chain: readonly string[] | undefined, language: string): SourceTranslate<K>;
export {};
