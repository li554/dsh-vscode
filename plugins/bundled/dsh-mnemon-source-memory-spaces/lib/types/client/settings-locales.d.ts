import { type ShippedLocale } from './presentation-shared.ts';
import { type SettingsSourceKey } from './settings-locale-keys.ts';
export type SettingsLocaleDictionaries = Readonly<Record<ShippedLocale, Readonly<Record<SettingsSourceKey, string>>>>;
export declare const settingsLocales: SettingsLocaleDictionaries;
