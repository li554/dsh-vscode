/**
 * The shared ↶ glyph: the inline row action and the client `/rewind` command
 * row draw the same artwork.
 *
 * @module dsh-rewind/client/icon
 */
import type { ReactNode } from 'react';
import type { IconProps } from '@deepseek-ai/dsh-client-ui-primitives';
/**
 * The ↶ glyph, drawn inline because the product icon set has no rewind
 * artwork. It defaults to the row glyph scale (15px) and a 1.25 stroke.
 * @param props - shared icon props (`size`, `className`).
 */
export declare function RewindIcon({ size, className }: IconProps): ReactNode;
