export interface SplitSkill {
    frontmatter: string;
    body: string;
    frontmatterStart: number;
    frontmatterEnd: number;
}
export declare function splitFrontmatter(raw: string): SplitSkill | undefined;
