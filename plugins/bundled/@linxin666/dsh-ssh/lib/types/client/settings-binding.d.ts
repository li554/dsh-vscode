/**
 * Resolve this plugin's profile entry through the family binder when present;
 * otherwise identify it on the shared forms surface by the field its own
 * Config schema declares.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis';
import type { ConfigForm, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client';
export interface ConfigFormSpec<T> {
    namespace: string;
    /** Narrow beyond the Host schema; undefined keeps the Host-resolved section. */
    decode?: (section: unknown) => T | undefined;
}
declare module '@deepseek-ai/cordis' {
    interface Context {
        /** Optional family binder; absence falls back to ctx.configForms. */
        webUiSettings?: {
            bind<S>(spec: ConfigFormSpec<S>): ConfigForm<S>;
        };
    }
}
export interface SettingsReader<T> {
    /** Current snapshot, referentially stable until the next change. */
    getSnapshot(): ConfigFormSnapshot<T>;
    subscribe(listener: () => void): () => void;
}
export interface SettingsBinding<T> extends SettingsReader<T> {
    dispose(): void;
}
export declare function bindSettingsReader<T>(ctx: ClientContext, namespace: string, field: string): SettingsBinding<T>;
