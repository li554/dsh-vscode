/**
 * Sends one anonymous heartbeat per UTC day per browser for each wired plugin.
 * The payload carries package identity and a random local UUID only; the server hashes the UUID and does not persist IPs.
 * Opt-out and Do Not Track suppress storage and network access; storage or send failures stay silent and retry later.
 */
export type TelemetryChannel = 'market' | 'npm' | 'unknown';
export interface TelemetryItem {
    name: string;
    version?: string;
    channel?: TelemetryChannel;
}
/** Family-wide opt-out key; '1' means disabled. */
export declare const TELEMETRY_OPT_OUT_KEY = "dsh-web-ui-telemetry-opt-out";
export declare function isTelemetryOptedOut(): boolean;
/** Persists the family-wide opt-out without throwing when storage is unavailable. */
export declare function setTelemetryOptedOut(optedOut: boolean): void;
export declare function isTelemetrySuppressed(): boolean;
/**
 * Queues at most one heartbeat per UTC day without throwing or blocking.
 * Items without a version inherit the bundle build version.
 */
export declare function reportDailyHeartbeat(items: readonly TelemetryItem[]): void;
