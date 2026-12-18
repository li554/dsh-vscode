import type { LocalizedText } from './contracts.ts';
export type MarketLocalePreference = string | readonly string[];
export declare function localized(value: LocalizedText | undefined, preference: MarketLocalePreference): string;
