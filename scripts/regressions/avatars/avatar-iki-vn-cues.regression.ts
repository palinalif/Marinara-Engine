import assert from "node:assert/strict";
import {
  splitRoleplayParagraphs,
  resolveVnExpressionPicks,
} from "../../../packages/shared/src/utils/roleplay-vn-paragraphs.js";
import { normalizeVnExpressionCues } from "../../../packages/server/src/routes/generate/expression-agent-utils.js";

const source = "She blushes.\n\nShe points at you.";
const owner = {
  characterId: "rina",
  characterName: "Rina",
  expressions: ["Pouting", "Scene_Idol"],
  ikiExpressionNames: ["Pouting"],
  ikiMotionNames: ["Scene_Idol"],
};
const entries = [
  { paragraph: 1, characterId: "rina", expression: "Pouting" },
  { paragraph: 2, characterId: "rina", expression: "Scene_Idol" },
  { paragraph: 2, characterId: "other", expression: "Scene_Idol" },
  { paragraph: 100, characterId: "rina", expression: "Pouting" },
  null,
];
assert.deepEqual(splitRoleplayParagraphs(source), ["She blushes.", "She points at you."]);
const cues = normalizeVnExpressionCues(entries, source, [owner]);
assert.deepEqual(cues, [
  { paragraph: 1, text: "She blushes.", expressions: { rina: "Pouting" } },
  { paragraph: 2, text: "She points at you.", expressions: { rina: "Scene_Idol" } },
]);
assert.deepEqual(resolveVnExpressionPicks(cues, 0, "She blushes."), [{ ownerId: "rina", expression: "Pouting" }]);
assert.deepEqual(resolveVnExpressionPicks(cues, 1, "She points at you."), [
  { ownerId: "rina", expression: "Scene_Idol" },
]);
assert.deepEqual(resolveVnExpressionPicks(cues, 0, "She blushes."), [{ ownerId: "rina", expression: "Pouting" }]);
assert.deepEqual(resolveVnExpressionPicks(cues, 1, "Edited."), []);
assert.deepEqual(resolveVnExpressionPicks(undefined, 0, "She blushes."), []);
console.log("VN cue indexing, validation, forward/back navigation and stale-text fallback passed.");
