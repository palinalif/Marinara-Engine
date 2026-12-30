import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "marinara-iki-cues-"));
process.env.DATA_DIR = dir;
process.env.FILE_STORAGE_DIR = join(dir, "storage");
process.env.NODE_ENV = "test";
process.env.MARINARA_LITE = "true";
process.env.LOG_LEVEL = "silent";
try {
  const { createAvatarConfig } = await import("../../../packages/shared/src/index.js");
  const {
    mergeIkiAvatarCues,
    validateSpriteExpressionEntries,
    completeRequiredSpriteExpressionEntries,
    selectIkiCueAgentIds,
    buildIkiCuePromptLines,
  } = await import("../../../packages/server/src/routes/generate/expression-agent-utils.js");
  const owner = { ownerType: "character", ownerId: "rina" } as const;
  const config = createAvatarConfig(owner, "2026-12-30T00:00:00.000Z");
  config.activeKind = "iki";
  config.kinds.iki = {
    file: "iki/model-0123456789ab.iki",
    expressionMap: { happy: { target: "Glad", source: "user", confidence: 1 } },
    expressionNames: ["Content", "Surprise", "Idol", "Pouting", "Glad", "<unsafe>"],
    motionNames: ["Scene_Idol", "Scene_Pouting", "Idle", "Blink", "Scene_Idle", "Glad"],
  };
  const cue = mergeIkiAvatarCues(null, owner.ownerId, "Rina", config, ["2d-avatars"]);
  assert(cue, "model-only characters receive choices without sprite files");
  assert.deepEqual(selectIkiCueAgentIds("true", ["2d-avatars", "3d-avatars", "unrelated"], ["2d-avatars"]), [
    "2d-avatars",
  ]);
  assert.deepEqual(selectIkiCueAgentIds(false, ["2d-avatars"], ["2d-avatars"]), []);
  assert.deepEqual(selectIkiCueAgentIds(true, ["2d-avatars"], []), []);
  const customPrompt = buildIkiCuePromptLines(cue).join("\n");
  assert.match(customPrompt, /use neutral only when genuinely calm or unclear/i);
  assert.match(customPrompt, /exact name only when this character performs that action/i);
  assert.match(customPrompt, /Scene_Idol/);
  assert.deepEqual(buildIkiCuePromptLines({}), []);

  assert.deepEqual(cue.expressionChoices, ["neutral", "Content", "Surprise", "Idol", "Pouting", "Glad"]);
  assert.deepEqual(cue.ikiMotionNames, ["Scene_Idol", "Scene_Pouting", "Glad"]);
  assert.equal(
    validateSpriteExpressionEntries([{ characterId: "rina", expression: "scene_idol" }], [cue]).expressions[0]
      ?.expression,
    "Scene_Idol",
  );
  assert.equal(
    validateSpriteExpressionEntries([{ characterId: "rina", expression: "Scene" }], [cue]).expressions.length,
    0,
    "ambiguous movement names may not randomly select a special one-shot",
  );
  const fallback = completeRequiredSpriteExpressionEntries([], [cue], ["rina"], {
    defaultSourceText: "Quietly waiting",
  }).expressions[0] as { expression?: string } | undefined;
  assert(fallback && fallback.expression === "neutral", "fallback never invokes authored special motions");
  assert.equal(
    validateSpriteExpressionEntries([{ characterId: "rina", expression: "happy" }], [cue]).expressions[0]?.expression,
    "Glad",
    "standard emotion aliases use configured model-specific bindings",
  );
  assert.equal(
    completeRequiredSpriteExpressionEntries([], [cue], ["rina"], { defaultSourceText: "She smiled." }).expressions[0]
      ?.expression,
    "Glad",
    "an inferred happy expression chooses the model's configured happy face",
  );
  assert.equal(mergeIkiAvatarCues(null, "rina", "Rina", config, []), null, "disabled avatar agent does not offer cues");
  config.features.idleMotion = false;
  assert.deepEqual(mergeIkiAvatarCues(null, "rina", "Rina", config, ["2d-avatars"])?.ikiMotionNames ?? [], []);
  config.enabled = false;
  assert.equal(mergeIkiAvatarCues(null, "rina", "Rina", config, ["2d-avatars"]), null);
  console.log("Iki cue choices are available only for the shown model; special motions require exact names.");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
