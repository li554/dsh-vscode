// White-box verification for the compaction-shadowed rewind fix in
// dsh-rewind-plugin/lib/index.js. Extracts the REAL planRewind +
// isHumanUserMessageEvent function bodies out of the shipped bundle (so the
// test can never drift from what actually runs), then drives them with
// synthetic event logs / surfaces:
//   1. plain target on the surface  -> normal plan (regression)
//   2. target folded out by a compaction summary node -> plan drops the
//      covering node and everything after it (the fix)
//   3. target absent from log entirely -> still throws not-on-surface
import fs from "node:fs";
import path from "node:path";

const fileUrl = new URL(import.meta.url).pathname;
const ROOT = path.dirname(fileUrl.replace(/^\/([A-Za-z]:)/, "$1"));
const PROJ = path.resolve(ROOT, "..");
const SRC = path.join(PROJ, "plugins", "bundled", "dsh-rewind-plugin", "lib", "index.js");
const src = fs.readFileSync(SRC, "utf8");

function extract(fnName) {
  const m = new RegExp(`function ${fnName}\\([\\s\\S]*?\\n\\}`, "m").exec(src);
  if (!m) throw new Error(`function ${fnName} not found in ${SRC}`);
  return m[0];
}

class RewindError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const rewind = new Function(
  "RewindError",
  `"use strict";
const CANDIDATE_PREVIEW_CHARS = 80;
const DEFAULT_CANDIDATE_LIMIT = 100;
${extract("isUserMessageEvent")}
${extract("isHumanUserMessageEvent")}
${extract("messagePreview")}
${extract("surfaceCoverage")}
${extract("listRewindCandidates")}
${extract("planRewind")}
return { planRewind, listRewindCandidates };
`)(RewindError);
const { planRewind, listRewindCandidates } = rewind;

const human = (seq, text) => ({
  seq,
  type: "user/message",
  time: seq * 1000,
  data: { source: { kind: "user" }, content: [{ type: "text", text }] }
});
const summary = (seq, start, end, shadowed) => ({
  seq,
  type: "user/message",
  time: seq * 1000,
  surfaceOp: { op: "replace", startSeq: start, endSeq: end },
  sourceEventSeqs: shadowed,
  data: { source: { kind: "compaction" }, content: [{ type: "text", text: "[compacted]" }] }
});
const rewindMarker = (seq, start, end, shadowed) => ({
  seq,
  type: "user/message",
  time: seq * 1000,
  surfaceOp: { op: "replace", startSeq: start, endSeq: end },
  sourceEventSeqs: shadowed,
  data: { source: { kind: "dsh-rewind" }, content: [{ type: "text", text: "(empty message)" }] }
});
const system = (seq) => ({ seq, type: "system/message", time: seq * 1000, data: {} });

let pass = 0, checks = 0;
function ok(label, cond) {
  checks++;
  if (cond) pass++;
  console.log(`  ${cond ? "OK  " : "FAIL"} ${label}`);
}

// 1. plain target on the surface — unchanged behavior
{
  const events = [system(100), human(200, "hello"), human(250, "second")];
  const surface = [100, 200, 250];
  const plan = planRewind(events, surface, 200);
  ok("plain target: candidate list unchanged", JSON.stringify(listRewindCandidates(events, surface).map((c) => c.seq)) === JSON.stringify([250, 200]));
  ok("plain target: targetSeq", plan.targetSeq === 200);
  ok("plain target: targetIndex", plan.targetIndex === 1);
  ok("plain target: shadowedSeqs", JSON.stringify(plan.shadowedSeqs) === JSON.stringify([200, 250]));
  ok("plain target: surfaceStart/End", plan.surfaceStart === 200 && plan.surfaceEnd === 250);
}

// 2. target shadowed by a compaction summary node — the fix
{
  const events = [
    system(100),
    human(200, "old"),
    human(223, "the message to rewind to"),
    human(260, "later"),
    summary(301, 200, 260, [200, 223, 260]),
    human(302, "post-compaction user"),
    human(303, "post-compaction user 2")
  ];
  const surface = [100, 301, 302, 303];
  const plan = planRewind(events, surface, 223);
  ok(
    "compaction-shadowed: candidate list is not filtered to surface",
    JSON.stringify(listRewindCandidates(events, surface, 10).map((c) => c.seq)) === JSON.stringify([303, 302, 260, 223, 200])
  );
  ok("compaction-shadowed: targetSeq", plan.targetSeq === 223);
  ok("compaction-shadowed: targetIndex points at covering node", plan.targetIndex === 1);
  ok(
    "compaction-shadowed: shadowedSeqs drop summary + tail",
    JSON.stringify(plan.shadowedSeqs) === JSON.stringify([301, 302, 303])
  );
  ok("compaction-shadowed: surfaceStart/End", plan.surfaceStart === 301 && plan.surfaceEnd === 303);
}

// 3. real live-compact fold node uses source.kind "spine-fold"
{
  const events = [
    system(100),
    human(200, "old"),
    human(223, "before live-compact fold"),
    system(240),
    {
      seq: 301,
      type: "user/message",
      time: 301000,
      surfaceOp: { op: "replace", startSeq: 200, endSeq: 240 },
      sourceEventSeqs: [200, 223, 240],
      data: { source: { kind: "spine-fold" }, content: [{ type: "text", text: "[folded]" }] }
    },
    human(302, "post-fold user")
  ];
  const surface = [100, 301, 302];
  const plan = planRewind(events, surface, 223);
  ok("spine-fold covered target: candidate present", listRewindCandidates(events, surface, 10).some((c) => c.seq === 223));
  ok("spine-fold covered target: plans at covering node", plan.targetIndex === 1 && JSON.stringify(plan.shadowedSeqs) === JSON.stringify([301, 302]));
  ok("spine-fold source is non-human and not a candidate", !listRewindCandidates(events, surface, 10).some((c) => c.seq === 301));
}

// 4. nested compaction: a summary of an older summary still resolves the
// original human message, while the old summary is no longer on the surface.
{
  const events = [
    system(100),
    human(200, "old"),
    human(223, "the original target"),
    human(260, "later"),
    summary(301, 200, 260, [200, 223, 260]),
    human(302, "after first compaction"),
    summary(401, 301, 302, [301, 302]),
    human(403, "post second compaction")
  ];
  const surface = [100, 401, 403];
  const plan = planRewind(events, surface, 223);
  ok(
    "nested compaction: candidate reaches original human message",
    JSON.stringify(listRewindCandidates(events, surface, 10).map((c) => c.seq)) === JSON.stringify([403, 302, 260, 223, 200])
  );
  ok("nested compaction: plans at outer visible summary", plan.targetIndex === 1 && JSON.stringify(plan.shadowedSeqs) === JSON.stringify([401, 403]));
}

// 5. non-human generated user messages on the surface are not rewind candidates
{
  const events = [
    system(100),
    human(200, "hello"),
    {
      seq: 250,
      type: "user/message",
      time: 250000,
      data: { source: { kind: "spine-checkpoint" }, content: [{ type: "text", text: "checkpoint" }] }
    }
  ];
  ok(
    "generated spine-checkpoint message is excluded from rewind candidates",
    JSON.stringify(listRewindCandidates(events, [100, 200, 250], 10).map((c) => c.seq)) === JSON.stringify([200])
  );
}

// 6. target present in the log but neither on the surface nor covered by any
// replace node (cannot happen through the fold; exercises the fallback branch)
{
  const events = [system(100), human(200, "hello")];
  const surface = [100];
  ok("orphan target: excluded from candidates", listRewindCandidates(events, surface, 10).length === 0);
  let threw = null;
  try {
    planRewind(events, surface, 200);
  } catch (e) {
    threw = e;
  }
  ok("orphan target: throws not-on-surface", threw instanceof RewindError && threw.code === "not-on-surface");
}

// 7. target not in the log at all — unchanged not-a-user-message error
{
  const events = [system(100), human(200, "hello")];
  const surface = [100, 200];
  let threw = null;
  try {
    planRewind(events, surface, 999);
  } catch (e) {
    threw = e;
  }
  ok("absent target: throws not-a-user-message", threw instanceof RewindError && threw.code === "not-a-user-message");
}

// 8. An explicit rewind marker is not compaction coverage: its shadowed
// messages must stay out of candidates (otherwise a rewound target reappears
// and can be rewound repeatedly), and a manual plan for it is not-on-surface.
{
  const events = [
    system(100),
    human(150, "before rewind target, still visible"),
    human(200, "rewound message"),
    human(223, "rewound target"),
    human(260, "rewound tail"),
    rewindMarker(301, 200, 260, [200, 223, 260]),
    human(302, "first human after rewind")
  ];
  const surface = [100, 150, 301, 302];
  ok(
    "explicit rewind: rewound humans are not candidates",
    JSON.stringify(listRewindCandidates(events, surface, 10).map((c) => c.seq)) === JSON.stringify([302, 150])
  );
  ok("explicit rewind: marker itself is not a candidate", !listRewindCandidates(events, surface, 10).some((c) => c.seq === 301));
  let rewoundError = null;
  try { planRewind(events, surface, 223); } catch (e) { rewoundError = e; }
  ok("explicit rewind: target cannot be planned again (not-on-surface)", rewoundError instanceof RewindError && rewoundError.code === "not-on-surface");
  ok("explicit rewind: a live target after the marker still plans", planRewind(events, surface, 302).targetIndex === 3);
}

// 9. A later compaction summary may name a rewind marker in its source tree;
// traversing into the marker's subtree must not resurrect pre-rewind messages.
{
  const events = [
    system(100),
    human(150, "pre-rewind visible context"),
    human(200, "rewound message"),
    human(223, "rewound target"),
    rewindMarker(301, 150, 260, [150, 200, 223]),
    human(302, "post-rewind user"),
    summary(401, 301, 302, [301, 302])
  ];
  const surface = [100, 401];
  ok(
    "compaction over a rewind marker: old messages stay excluded",
    JSON.stringify(listRewindCandidates(events, surface, 10).map((c) => c.seq)) === JSON.stringify([302])
  );
  let oldError = null;
  try { planRewind(events, surface, 200); } catch (e) { oldError = e; }
  ok("compaction over a rewind marker: old target stays not-on-surface", oldError instanceof RewindError && oldError.code === "not-on-surface");
}

console.log("RESULT: " + pass + "/" + checks + " checks passed");
process.exit(pass === checks ? 0 : 1);
