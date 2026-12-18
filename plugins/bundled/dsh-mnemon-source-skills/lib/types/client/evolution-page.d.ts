import { type JSX } from 'react';
import type { BacktestRun } from '../contracts.ts';
import type { SkillsLocation, SkillsPageContext } from './ui.tsx';
export declare function EvolutionPage(props: {
    context: SkillsPageContext;
    location: SkillsLocation;
}): JSX.Element;
export declare function compareRuns(baseline: BacktestRun | undefined, candidate: BacktestRun | undefined): {
    baseline?: number;
    candidate?: number;
    excluded: number;
};
