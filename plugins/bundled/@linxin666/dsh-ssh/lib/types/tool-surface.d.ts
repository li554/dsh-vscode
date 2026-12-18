/**
 * Shares prompt placement and visibility conventions for model-facing tools.
 * Tools register globally so scope restriction masks can withhold them; guidance renders only while a described tool remains visible.
 * Structural types avoid forcing every package onto the same SDK services.
 */
/** Family prompt band between the deployment persona and PLAN_POLICY; shared ownership prevents accidental ties. */
export declare const PLUGIN_TOOL_SECTION_ORDERS: {
    readonly ssh: 150;
    readonly 'task-board': 200;
    readonly agents: 220;
};
export type PluginToolSectionId = keyof typeof PLUGIN_TOOL_SECTION_ORDERS;
/**
 * Places an extension immediately after the plugin band without adding provider ids to every package copy.
 */
export declare const EXTENSION_TOOL_SECTION_ORDER = 210;
export interface ScopedToolLookup {
    get(name: string, scope?: unknown): unknown;
}
export interface SectionScopeContext {
    scope?: unknown;
}
/**
 * Renders guidance only while at least one described tool is visible.
 * PTC exposes only run_code to scoped lookup, so an active run_code falls back to the unscoped registry.
 * A failed lookup keeps the guidance because stale text is recoverable; text for a removed tool is not.
 */
export declare function visibleToolText(tools: ScopedToolLookup | undefined, toolNames: readonly string[], text: string): (context: SectionScopeContext) => string;
