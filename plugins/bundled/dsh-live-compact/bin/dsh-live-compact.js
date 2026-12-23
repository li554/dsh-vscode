#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readCutStats } from "../shadow.js";

const pkg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../package.json"), "utf8"));
const arg = process.argv[2];
if (arg === "repair-v4") {
  try {
    const { repairV4 } = await import("../repair-v4.js");
    await repairV4(process.argv.slice(3));
  } catch (error) {
    console.error("repair-v4 failed:", error.message);
    process.exitCode = 1;
  }
} else if (arg === "stats") {
  const dir = process.env.SPINE_SHADOW_DIR || join(process.env.DSH_HOME || join(homedir(), ".dsh"), "compaction-spine", "shadow");
  const stats = { ingressOffloadCount: 0, ingressSavedTokens: 0, stageFoldCount: 0, recallCount: 0, ...readCutStats(dir) };
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(stats));
    process.exit(0);
  }
  const usd = (stats.savedTokens * 0.15) / 1e6;
  console.log(`cuts ${stats.cuts}`);
  console.log(`saved ${stats.savedTokens}`);
  console.log(`rewrite ${stats.rewriteTokens}`);
  if (stats.ingressOffloadCount || stats.stageFoldCount || stats.recallCount) {
    console.log(`ingress ${stats.ingressOffloadCount} saved ${stats.ingressSavedTokens}`);
    console.log(`folds ${stats.stageFoldCount}`);
    console.log(`recalls ${stats.recallCount}`);
  }
  console.log(`估算 $${usd.toFixed(2)}，saved × $0.15/M，未扣除重写未命中成本`);
  process.exit(0);
}
if (arg === "repair-v4") process.exit(process.exitCode || 0);
if (arg === "--version" || arg === "-v") {
  console.log(pkg.version);
  process.exit(0);
}
console.log(`${pkg.name} ${pkg.version}`);
console.log(`dsh plugin --profile headless add https://download.merkyorlynn.com/downloads/plugins/dsh-live-compact-${pkg.version}.tgz`);
console.log(`dsh plugin --profile web add https://download.merkyorlynn.com/downloads/plugins/dsh-live-compact-${pkg.version}.tgz`);
