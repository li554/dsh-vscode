import { type JSX } from 'react';
import type { BacktestRun, EvalCase, ModelRoute } from '../contracts.ts';
import type { SkillsPageContext } from './ui.tsx';
export declare function SkillTests(props: {
    context: SkillsPageContext;
    skillName: string;
    cases?: EvalCase[];
    hasFile?: boolean;
    runModel?: ModelRoute | null;
}): JSX.Element;
export declare function RunDetail(props: {
    run: BacktestRun;
}): JSX.Element;
