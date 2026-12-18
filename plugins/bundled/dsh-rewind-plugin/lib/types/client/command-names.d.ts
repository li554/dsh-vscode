/** The engine's primary command name. */
export declare const REWIND: 'rewind';
/** The engine's alias command name. */
export declare const UNDO: 'undo';
/** The engine's client command names, shared by the command face and the Host gate. */
export declare const REWIND_COMMANDS: readonly ["rewind", "undo"];
/** One engine command name. */
export type RewindCommand = (typeof REWIND_COMMANDS)[number];
