import {
  AVATAR_2D_AGENT_ID,
  AVATAR_AGENT_IDS,
  AVATAR_KIND_AGENT,
  AVATAR_KINDS,
  AVATAR_EMOTIONS,
  mapSpriteExpressionToAvatarEmotion,
  type AvatarConfig,
  type AvatarEmotion,
  type AvatarOwnerRef,
  findSpriteExpressionFacetMatches,
  inferExpressionCandidates,
  isSpriteTalkOrBlinkFrame,
  normalizeSpriteExpressionKey as normalizeUnicodeSpriteExpressionKey,
  normalizeSpriteLookupToken,
  spriteExpressionFacetKey,
  splitRoleplayParagraphs,
  type VnExpressionCue,
  type AgentContext,
} from "@marinara-engine/shared";
import { buildSpriteExpressionChoices } from "../../services/game/sprite.service.js";
import { parseExtra } from "../../services/generation/prompt-attachments.js";
import { readAvatarConfig } from "../../services/avatars/storage.js";

/**
 * Whether the player's latest message still needs the persona's expression: no reply after it has had its own
 * Expression Engine result yet. A swipe, a continuation or a whole group turn keeps the persona. Later replies
 * leave it to the Expression Engine, so a persona who has left the scene is not shown again (#7378).
 */
export function playerTurnAwaitsExpression(
  messages: readonly { role?: unknown; content?: unknown; extra?: unknown }[],
  before: number,
): boolean {
  for (let index = Math.min(before, messages.length) - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.role === "user" && typeof message.content === "string" && message.content.trim()) return true;
    if (message.role === "assistant" && Array.isArray(parseExtra(message.extra).expressionSpriteIds)) return false;
  }
  return false;
}

export type SpriteDisplayMode = "expressions" | "full-body";

export type AvailableSpriteCharacter = {
  characterId: string;
  characterName: string;
  expressions: string[];
  expressionChoices?: string[];
  expressionAliases?: Record<string, string>;
  /** Exact authored expression labels and one-shot motion names for the shown Iki model. */
  ikiExpressionNames?: string[];
  ikiMotionNames?: string[];
  /** The owner-specific standard emotion bindings, for compatible aliases and keyword fallback. */
  ikiEmotionAliases?: Partial<Record<AvatarEmotion, string>>;
  /** Handles in sprite folders a wardrobe item links but the chat doesn't wear (#10095): no plain roll lands on them. */
  heldBack?: string[];
};

export type SpriteExpressionEntry = {
  characterId?: unknown;
  characterName?: unknown;
  expression?: unknown;
  transition?: unknown;
};

export type ExpressionValidationWarning = {
  message: string;
};

export type ExpressionValidationResult<T extends SpriteExpressionEntry> = {
  expressions: T[];
  warnings: ExpressionValidationWarning[];
};

export type SpriteExpressionCompletionOptions = {
  defaultSourceText?: string;
  sourceTextByCharacterId?: ReadonlyMap<string, string>;
};

const DEFAULT_SPRITE_DISPLAY_MODES: SpriteDisplayMode[] = ["expressions", "full-body"];

function uniqueStrings(values: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
  }

  return result;
}

export function normalizeSpriteDisplayModes(value: unknown): SpriteDisplayMode[] {
  const rawModes = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
  const modes: SpriteDisplayMode[] = [];

  for (const mode of rawModes) {
    const normalized = mode === "fullBody" || mode === "full_body" ? "full-body" : mode;
    if (normalized === "expressions" && !modes.includes("expressions")) {
      modes.push("expressions");
    } else if (normalized === "full-body" && !modes.includes("full-body")) {
      modes.push("full-body");
    }
  }

  return modes.length > 0 ? modes : [...DEFAULT_SPRITE_DISPLAY_MODES];
}

export function buildAvailableSpriteCharacter(
  characterId: string,
  characterName: string,
  sprites: {
    expressions: string[];
    fullBody: string[];
    automaticFullBody: string[];
    expressionAliases?: Record<string, string>;
    fullBodyAliases?: Record<string, string>;
    /** Catalog handles (`full_` included) held back from plain rolls, from `listCharacterSprites`. */
    heldBack?: readonly string[];
  },
  displayModes: readonly SpriteDisplayMode[],
): AvailableSpriteCharacter | null {
  const heldCatalog = new Set(sprites.heldBack ?? []);
  const heldBack: string[] = [];
  const expressions = displayModes.includes("expressions") ? uniqueStrings(sprites.expressions) : [];
  const portraits = new Map(expressions.map((expression) => [expression.toLowerCase(), expression]));
  const expressionAliases: Record<string, string> = Object.create(null);
  for (const expression of expressions) {
    expressionAliases[expression] = sprites.expressionAliases?.[expression] ?? expression;
    if (heldCatalog.has(expression)) heldBack.push(expression);
  }
  if (displayModes.includes("full-body")) {
    for (const expression of uniqueStrings([...sprites.fullBody, ...sprites.automaticFullBody])) {
      const label = sprites.fullBodyAliases?.[expression] ?? expression;
      const portrait = portraits.get(expression.toLowerCase());
      // Keep the legacy shared choice until the two file families have different labels.
      if (portrait && expressionAliases[portrait]!.toLowerCase() === label.toLowerCase()) continue;
      const baseLabel = expression.replace(/_sprite_[a-f0-9]{12}$/iu, "").toLowerCase();
      const handle = portrait || label.toLowerCase() !== baseLabel ? `full_${expression}` : expression;
      expressions.push(handle);
      expressionAliases[handle] = label;
      if (heldCatalog.has(`full_${expression}`)) heldBack.push(handle);
    }
  }

  if (expressions.length === 0) return null;
  return {
    characterId,
    characterName,
    expressions,
    expressionChoices: buildSpriteExpressionChoices(
      expressions.map((expression) => expressionAliases[expression] ?? expression),
    ),
    expressionAliases,
    ...(heldBack.length > 0 ? { heldBack } : {}),
  };
}

/** Model names are author-controlled labels, not prompt instructions. Keep a small, plain vocabulary. */
function safeIkiCueNames(names: readonly string[] | undefined): string[] {
  return uniqueStrings((names ?? []).filter((name) => /^[\p{L}\p{N}][\p{L}\p{N} _.-]{0,79}$/u.test(name)))
    .filter(
      (name) =>
        !/^(?:scene[ _.-])?(?:idle|rest|neutral|breath(?:ing)?|blink(?:ing)?|mouth|viseme)(?:$|[ _.-])/iu.test(name),
    )
    .slice(0, 64);
}

/** Extend the existing Expression Engine vocabulary only when this enabled avatar is the kind the chat will show.
 *  Keep one-shot animations separate: the LLM must explicitly choose a whole name, never a random fallback. */
export function mergeIkiAvatarCues(
  base: AvailableSpriteCharacter | null,
  characterId: string,
  characterName: string,
  config: AvatarConfig | null,
  enabledAgentIds: readonly string[],
): AvailableSpriteCharacter | null {
  if (!config?.enabled || !enabledAgentIds.includes(AVATAR_2D_AGENT_ID)) return base;
  const shows = (kind: (typeof AVATAR_KINDS)[number]) =>
    !!config.kinds[kind] && enabledAgentIds.includes(AVATAR_KIND_AGENT[kind]);
  const active = config.activeKind && shows(config.activeKind) ? config.activeKind : AVATAR_KINDS.find(shows);
  if (active !== "iki" || !config.kinds.iki) return base;
  const ikiExpressionNames = safeIkiCueNames(config.kinds.iki.expressionNames);
  const ikiMotionNames = config.features.idleMotion ? safeIkiCueNames(config.kinds.iki.motionNames) : [];
  const ikiEmotionAliases: Partial<Record<AvatarEmotion, string>> = {};
  for (const emotion of AVATAR_EMOTIONS) {
    if (emotion === "neutral") continue;
    const target = config.kinds.iki.expressionMap[emotion]?.target;
    const expression = ikiExpressionNames.find((name) => name.toLowerCase() === target?.toLowerCase());
    if (expression) ikiEmotionAliases[emotion] = expression;
  }
  const expressions = uniqueStrings([
    ...(base?.expressions ?? []),
    "neutral",
    ...ikiExpressionNames,
    ...ikiMotionNames,
  ]);
  const expressionAliases = Object.assign(Object.create(null) as Record<string, string>, base?.expressionAliases);
  for (const expression of expressions) expressionAliases[expression] ??= expression;
  const expressionChoices = uniqueStrings([
    ...(base?.expressionChoices ?? base?.expressions ?? []),
    "neutral",
    ...ikiExpressionNames,
  ]);
  return {
    ...base,
    characterId,
    characterName,
    expressions,
    expressionChoices,
    expressionAliases,
    ikiExpressionNames,
    ikiMotionNames,
    ikiEmotionAliases,
  };
}

/** Match the stage: only avatar capability packages both enabled in this chat and installed as active. */
export function selectIkiCueAgentIds(enabled: unknown, activeIds: unknown, installedIds: readonly string[]): string[] {
  if ((enabled !== true && enabled !== "true") || !Array.isArray(activeIds)) return [];
  return AVATAR_AGENT_IDS.filter((id) => activeIds.includes(id) && installedIds.includes(id));
}

export async function resolveIkiCueAgentIds(enabled: unknown, activeIds: unknown): Promise<string[]> {
  const wanted = selectIkiCueAgentIds(enabled, activeIds, AVATAR_AGENT_IDS);
  if (!wanted.includes(AVATAR_2D_AGENT_ID)) return [];
  try {
    const { capabilityPackageManager } = await import("../../services/capability-packages/package-manager.service.js");
    const installed = await capabilityPackageManager.installed();
    return selectIkiCueAgentIds(
      enabled,
      activeIds,
      installed.filter((item) => item.status === "active").map((item) => item.id),
    );
  } catch {
    return [];
  }
}

/** Model-specific faces are preferred for clear emotional cues; long animations stay deliberate. */
export function buildIkiCuePromptLines(
  character: Pick<AvailableSpriteCharacter, "ikiExpressionNames" | "ikiMotionNames">,
): string[] {
  const lines: string[] = [];
  if (character.ikiExpressionNames?.length) {
    lines.push(
      "  Choose the exact authored face that best matches this character's words or actions; use neutral only when genuinely calm or unclear. Avoid exaggerated reactions unless the scene supports them.",
    );
  }
  if (character.ikiMotionNames?.length) {
    lines.push(
      `  Optional one-shot avatar animations (choose an exact name only when this character performs that action; otherwise use a face above): ${character.ikiMotionNames.join(", ")}`,
    );
  }
  return lines;
}

/** Read an owner's avatar only when 2D Avatars is active; a missing or broken avatar never loses the sprite choices. */
export async function addAvailableIkiCues(
  base: AvailableSpriteCharacter | null,
  owner: AvatarOwnerRef,
  characterName: string,
  enabledAgentIds: readonly string[],
): Promise<AvailableSpriteCharacter | null> {
  if (!enabledAgentIds.includes(AVATAR_2D_AGENT_ID)) return base;
  const config = await readAvatarConfig(owner).catch(() => null);
  return mergeIkiAvatarCues(base, owner.ownerId, characterName, config, enabledAgentIds);
}

function withoutIkiMotions(character: AvailableSpriteCharacter): string[] {
  const motionNames = new Set((character.ikiMotionNames ?? []).map((name) => name.toLowerCase()));
  const expressions = new Set((character.ikiExpressionNames ?? []).map((name) => name.toLowerCase()));
  return character.expressions.filter(
    (name) => !motionNames.has(name.toLowerCase()) || expressions.has(name.toLowerCase()),
  );
}

function resolveIkiEmotionAlias(character: AvailableSpriteCharacter, label: string): string | null {
  const emotion = mapSpriteExpressionToAvatarEmotion(label)?.emotion;
  return emotion ? (character.ikiEmotionAliases?.[emotion] ?? null) : null;
}

/** Unlike a sprite gallery, a model always has a neutral resting face. Do not roll theatrics when the text is quiet. */
function pickIkiFallbackExpression(character: AvailableSpriteCharacter, sourceText: string): string {
  for (const candidate of inferExpressionCandidates(sourceText)) {
    if (candidate === "neutral") break;
    const face = character.ikiExpressionNames?.find((name) => name.toLowerCase() === candidate.toLowerCase());
    if (face) return face;
    const alias = resolveIkiEmotionAlias(character, candidate);
    if (alias) return alias;
  }
  return "neutral";
}

export function normalizeRequiredSpriteExpressionIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const id = entry.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function normalizeLookupToken(value: unknown): string {
  if (typeof value !== "string") return "";
  return normalizeSpriteLookupToken(value);
}

function normalizeNameAliases(name: string): string[] {
  const aliases = new Set<string>();
  const normalized = normalizeLookupToken(name);
  if (normalized) aliases.add(normalized);

  const withoutCommonTitle = name.replace(/^\s*(il|la|le|the)\s+/i, "");
  const normalizedWithoutTitle = normalizeLookupToken(withoutCommonTitle);
  if (normalizedWithoutTitle) aliases.add(normalizedWithoutTitle);

  return [...aliases];
}

function normalizeExpressionToken(value: string): string {
  return normalizeUnicodeSpriteExpressionKey(value).replace(/[._-]+/gu, "");
}

function hasUsefulContainmentMatch(candidate: string, option: string): boolean {
  if (candidate.length < 3 || option.length < 3) return false;
  return candidate.includes(option) || option.includes(candidate);
}

function pickRandomExpression(expressions: string[]): string | null {
  if (expressions.length === 0) return null;
  return expressions[Math.floor(Math.random() * expressions.length)] ?? expressions[0] ?? null;
}

function pickStableExpression(expressions: string[], sourceText: string): string | null {
  if (expressions.length === 0) return null;
  let hash = 2166136261;
  const seed = sourceText.trim() || expressions.join("|");
  for (let index = 0; index < seed.length; index += 1) {
    hash ^= seed.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return expressions[Math.abs(hash) % expressions.length] ?? expressions[0] ?? null;
}

function isOverSpecificFallbackExpression(expression: string): boolean {
  const normalized = normalizeExpressionToken(expression);
  return /(smirk|sly|teas|mischiev|wink|flirt|seduc)/.test(normalized);
}

function getExpressionPrefixVariant(expression: string, groupKey: string): boolean {
  const lower = expression.toLowerCase();
  const normalizedGroup = groupKey.trim().toLowerCase();
  return lower.startsWith(`${normalizedGroup}_`);
}

function resolveCharacter(
  entry: SpriteExpressionEntry,
  availableSprites: AvailableSpriteCharacter[],
): AvailableSpriteCharacter | null {
  const rawId = typeof entry.characterId === "string" ? entry.characterId.trim() : "";
  if (rawId) {
    const exactId = availableSprites.find((sprite) => sprite.characterId === rawId);
    if (exactId) return exactId;

    const caseInsensitiveId = availableSprites.find(
      (sprite) => sprite.characterId.toLowerCase() === rawId.toLowerCase(),
    );
    if (caseInsensitiveId) return caseInsensitiveId;
  }

  const candidates = [entry.characterName, entry.characterId]
    .map(normalizeLookupToken)
    .filter((candidate) => candidate.length > 0);
  if (candidates.length === 0) return null;

  for (const candidate of candidates) {
    const exact = availableSprites.find((sprite) => {
      if (normalizeLookupToken(sprite.characterId) === candidate) return true;
      return normalizeNameAliases(sprite.characterName).includes(candidate);
    });
    if (exact) return exact;
  }

  for (const candidate of candidates) {
    const fuzzyName = availableSprites.find((sprite) =>
      normalizeNameAliases(sprite.characterName).some((alias) => hasUsefulContainmentMatch(candidate, alias)),
    );
    if (fuzzyName) return fuzzyName;
  }

  return null;
}

/**
 * Drops held-back handles (#10095) from a set of equally good candidates, unless nothing else is left: an expression
 * only an unworn outfit's folder has still resolves to it.
 */
function preferNotHeldBack(candidates: string[], heldBack?: ReadonlySet<string>): string[] {
  if (!heldBack?.size) return candidates;
  const kept = candidates.filter((candidate) => !heldBack.has(candidate));
  return kept.length > 0 ? kept : candidates;
}

/**
 * Held-back handles in label space: a label is held back only when every handle carrying it is. Compared without
 * case, like `uniqueStrings`, which keeps whichever spelling comes first.
 */
function heldBackLabels(
  availableExpressions: string[],
  aliases: Record<string, string>,
  heldBack?: ReadonlySet<string>,
): Set<string> | undefined {
  if (!heldBack?.size) return undefined;
  const free = new Set<string>();
  const labels = new Set<string>();
  for (const entry of availableExpressions) {
    const label = aliases[entry] ?? entry;
    labels.add(label);
    if (!heldBack.has(entry)) free.add(label.toLowerCase());
  }
  return new Set([...labels].filter((label) => !free.has(label.toLowerCase())));
}

function sameLabel(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function resolveExpression(
  expression: string,
  availableExpressions: string[],
  aliases?: Record<string, string>,
  heldBack?: ReadonlySet<string>,
): string | null {
  const trimmed = expression.trim();
  if (!trimmed) return null;
  if (aliases) {
    const savedHandle = availableExpressions.find(
      (entry) =>
        entry.toLowerCase() === trimmed.toLowerCase() &&
        (/^full_/iu.test(entry) || /_sprite_[a-f0-9]{12}$/iu.test(entry)),
    );
    if (savedHandle) return savedHandle;
    const label = resolveExpression(
      trimmed,
      uniqueStrings(availableExpressions.map((entry) => aliases[entry] ?? entry)),
      undefined,
      heldBackLabels(availableExpressions, aliases, heldBack),
    );
    const choices = preferNotHeldBack(
      // Without case, like `uniqueStrings`: a free `Calm` must stay a choice when the label kept is a held `calm`.
      label ? availableExpressions.filter((entry) => sameLabel(aliases[entry] ?? entry, label)) : [],
      heldBack,
    );
    if (choices.length) return choices.length === 1 ? choices[0]! : pickRandomExpression(choices);
  }

  const lower = trimmed.toLowerCase();
  const exact = availableExpressions.find((entry) => entry.toLowerCase() === lower);

  // A faceted name (#8637) picks among the variants of its own facets, dropping its lowest-priority facets
  // when none exist; see findSpriteExpressionFacetMatches. A plain group key keeps the prefix grouping below,
  // and the group key is everything before the first underscore, so half-smile stays a group key.
  const facetKey = spriteExpressionFacetKey(trimmed);
  const groupKey = trimmed.replace(/^full_/iu, "").split("_")[0]!;
  const faceted = facetKey !== spriteExpressionFacetKey(groupKey);
  if (faceted) {
    // A concrete numbered handle such as happy_pajamas_02 is never rerolled to a sibling variant.
    if (exact && facetKey !== lower) return exact;
    const facetMatch = pickRandomExpression(
      preferNotHeldBack(
        findSpriteExpressionFacetMatches(availableExpressions, trimmed, (entry) => entry),
        heldBack,
      ),
    );
    if (facetMatch) return facetMatch;
  }
  // A faceted name never falls back to a PNGTuber talk or blink frame: those are frames of another face.
  const pool = faceted
    ? availableExpressions.filter((entry) => !isSpriteTalkOrBlinkFrame(spriteExpressionFacetKey(entry)))
    : availableExpressions;

  // PNGTuber talk and blink frames (neutral_talk) are frames of a face, never a face to roll: picking `neutral`
  // must not show an open mouth (#10076).
  const prefixMatches = pool.filter(
    (entry) => getExpressionPrefixVariant(entry, trimmed) && !isSpriteTalkOrBlinkFrame(spriteExpressionFacetKey(entry)),
  );
  // An unworn outfit's variant (neutral_white) never stands in for a plain group key, and an unworn outfit's own
  // plain `neutral` gives way to a free `neutral_casual` even when that is the only variant (#10095).
  const heldExact = Boolean(exact && heldBack?.has(exact));
  if (prefixMatches.length > 1 || (heldExact && prefixMatches.length > 0)) {
    const groupPool = preferNotHeldBack(exact ? [exact, ...prefixMatches] : prefixMatches, heldBack);
    const randomGroupMatch = pickRandomExpression(groupPool);
    if (randomGroupMatch) return randomGroupMatch;
  }

  if (exact) return exact;

  const normalized = normalizeExpressionToken(trimmed);
  const normalizedExact = pool.find((entry) => normalizeExpressionToken(entry) === normalized);
  if (normalizedExact) return normalizedExact;

  // With no facet left to match, a faceted name falls back to its own group key's variants before any loose
  // substring match, which could land on an unrelated name (unhappy_pajamas for happy_pajamas).
  const groupFallback = faceted ? resolveExpression(groupKey, pool, undefined, heldBack) : null;
  if (groupFallback) return groupFallback;

  return (
    preferNotHeldBack(
      pool.filter((entry) => hasUsefulContainmentMatch(normalized, normalizeExpressionToken(entry))),
      heldBack,
    )[0] ?? null
  );
}

function pickFallbackExpression(
  expressions: string[],
  sourceText: string,
  aliases?: Record<string, string>,
  heldBack?: ReadonlySet<string>,
): string | null {
  if (aliases) {
    const label = pickFallbackExpression(
      uniqueStrings(expressions.map((expression) => aliases[expression] ?? expression)),
      sourceText,
      undefined,
      heldBackLabels(expressions, aliases, heldBack),
    );
    const matches = preferNotHeldBack(
      label ? expressions.filter((expression) => sameLabel(aliases[expression] ?? expression, label)) : [],
      heldBack,
    );
    return matches.length === 1 ? matches[0]! : pickRandomExpression(matches);
  }
  for (const candidate of inferExpressionCandidates(sourceText)) {
    const resolved = resolveExpression(candidate, expressions, undefined, heldBack);
    if (resolved) return resolved;
  }

  const choices = preferNotHeldBack(expressions, heldBack);
  const broadChoices = choices.filter((expression) => !isOverSpecificFallbackExpression(expression));
  return pickStableExpression(broadChoices.length > 0 ? broadChoices : choices, sourceText);
}

export function completeRequiredSpriteExpressionEntries<T extends SpriteExpressionEntry>(
  expressions: T[],
  availableSprites: AvailableSpriteCharacter[] | undefined,
  requiredCharacterIds: Iterable<string> | undefined,
  options: SpriteExpressionCompletionOptions = {},
): ExpressionValidationResult<T> {
  const warnings: ExpressionValidationWarning[] = [];
  if (!Array.isArray(availableSprites) || !requiredCharacterIds) {
    return { expressions, warnings };
  }

  const completed = [...expressions];
  const presentIds = new Set(
    completed
      .map((entry) => (typeof entry.characterId === "string" ? entry.characterId.trim() : ""))
      .filter((id) => id.length > 0),
  );

  for (const rawId of requiredCharacterIds) {
    const characterId = typeof rawId === "string" ? rawId.trim() : "";
    if (!characterId || presentIds.has(characterId)) continue;

    const character = availableSprites.find((sprite) => sprite.characterId === characterId);
    if (!character) continue;

    const sourceText = options.sourceTextByCharacterId?.get(characterId) ?? options.defaultSourceText ?? "";
    const expression = character.ikiExpressionNames
      ? pickIkiFallbackExpression(character, sourceText)
      : pickFallbackExpression(
          character.expressions,
          sourceText,
          character.expressionAliases,
          character.heldBack ? new Set(character.heldBack) : undefined,
        );
    if (!expression) continue;

    completed.push({
      characterId: character.characterId,
      characterName: character.characterName,
      expression,
      transition: "crossfade",
    } as T);
    presentIds.add(characterId);
    warnings.push({
      message: `Expression agent omitted ${character.characterName} — filled missing required expression "${expression}"`,
    });
  }

  return { expressions: completed, warnings };
}

export function validateSpriteExpressionEntries<T extends SpriteExpressionEntry>(
  expressions: T[] | undefined,
  availableSprites: AvailableSpriteCharacter[] | undefined,
  options: { resolvedHandles?: boolean } = {},
): ExpressionValidationResult<T> {
  const warnings: ExpressionValidationWarning[] = [];
  if (!Array.isArray(expressions) || !Array.isArray(availableSprites)) {
    return { expressions: [], warnings };
  }

  const validated: T[] = [];
  for (const entry of expressions) {
    if (typeof entry.characterId !== "string" && typeof entry.characterName !== "string") {
      warnings.push({ message: "Malformed expression entry without character identity — skipping" });
      continue;
    }
    if (typeof entry.expression !== "string") {
      warnings.push({ message: "Malformed expression entry without expression — skipping" });
      continue;
    }

    const character = resolveCharacter(entry, availableSprites);
    const suppliedIdentity =
      typeof entry.characterId === "string" && entry.characterId.trim()
        ? entry.characterId.trim()
        : typeof entry.characterName === "string" && entry.characterName.trim()
          ? entry.characterName.trim()
          : "unknown";
    if (!character) {
      warnings.push({ message: `Expression agent returned unknown character "${suppliedIdentity}" — removing` });
      continue;
    }

    if (entry.characterId !== character.characterId) {
      warnings.push({
        message: `Expression agent used "${suppliedIdentity}" — resolved to ${character.characterName} (${character.characterId})`,
      });
    }

    const requestedHandle = entry.expression.trim().toLowerCase();
    const exactIkiCue = [...(character.ikiExpressionNames ?? []), ...(character.ikiMotionNames ?? [])].find(
      (name) => name.toLowerCase() === requestedHandle,
    );
    const expression = options.resolvedHandles
      ? (exactIkiCue ?? character.expressions.find((handle) => handle.toLowerCase() === requestedHandle) ?? null)
      : (exactIkiCue ??
        resolveIkiEmotionAlias(character, entry.expression) ??
        resolveExpression(
          entry.expression,
          withoutIkiMotions(character),
          character.expressionAliases,
          character.heldBack ? new Set(character.heldBack) : undefined,
        ));
    if (!expression) {
      warnings.push({
        message: `Expression agent chose "${entry.expression}" for ${character.characterName} which doesn't exist — removing`,
      });
      continue;
    }

    if (entry.expression !== expression) {
      warnings.push({
        message: `Expression agent chose "${entry.expression}" — correcting to closest match "${expression}"`,
      });
    }

    entry.characterId = character.characterId;
    entry.characterName = character.characterName;
    entry.expression = expression;
    validated.push(entry);
  }

  return { expressions: validated, warnings };
}

/** Only native Iki owners participate in the extra VN cue contract. */
export function vnIkiOwners(availableSprites: AvailableSpriteCharacter[] | undefined): AvailableSpriteCharacter[] {
  return (Array.isArray(availableSprites) ? availableSprites : []).filter(
    (owner) => !!(owner.ikiExpressionNames?.length || owner.ikiMotionNames?.length),
  );
}

export function vnExpressionSections(context: AgentContext): string[] {
  if (
    context.chatMode !== "roleplay" ||
    context.memory._vnExpressions !== true ||
    !vnIkiOwners(context.memory._availableSprites as AvailableSpriteCharacter[] | undefined).length
  )
    return [];
  return splitRoleplayParagraphs(context.mainResponse ?? "").slice(0, 64);
}

/** Resolve only catalog-backed cues for existing numbered pages. Never trust the model's source text. */
export function normalizeVnExpressionCues(
  value: unknown,
  source: string,
  availableSprites: AvailableSpriteCharacter[] | undefined,
): VnExpressionCue[] {
  if (!Array.isArray(value)) return [];
  const pages = splitRoleplayParagraphs(source).slice(0, 64);
  const owners = vnIkiOwners(availableSprites);
  const byPage = new Map<number, VnExpressionCue>();
  for (const item of value.slice(0, 1024)) {
    if (
      !item ||
      typeof item !== "object" ||
      !Number.isInteger(item.paragraph) ||
      item.paragraph < 1 ||
      item.paragraph > pages.length ||
      typeof item.characterId !== "string" ||
      typeof item.expression !== "string"
    )
      continue;
    const owner = owners.find((entry) => entry.characterId === item.characterId);
    if (!owner) continue;
    const label = [...(owner.ikiExpressionNames ?? []), ...(owner.ikiMotionNames ?? [])].find(
      (name) => name.toLowerCase() === item.expression.trim().toLowerCase(),
    );
    if (!label) continue;
    let cue = byPage.get(item.paragraph);
    if (!cue) {
      cue = { paragraph: item.paragraph, text: pages[item.paragraph - 1]!, expressions: Object.create(null) };
      byPage.set(item.paragraph, cue);
    }
    cue.expressions[owner.characterId] ??= label;
  }
  return [...byPage.values()]
    .sort((a, b) => a.paragraph - b.paragraph)
    .map((cue) => ({ ...cue, expressions: { ...cue.expressions } }));
}

/** Preserve the existing reply-level result, adding only validated native Iki page cues. */
export function finalizeVnExpressionCues(data: Record<string, unknown>, context: AgentContext): void {
  const sections = vnExpressionSections(context);
  // Strip model-supplied "validated" cues even if this was not a VN request.
  delete data.vnExpressionCues;
  if (sections.length) {
    data.vnExpressionCues = normalizeVnExpressionCues(
      data.vnExpressions,
      context.mainResponse ?? "",
      context.memory._availableSprites as AvailableSpriteCharacter[] | undefined,
    );
  }
  delete data.vnExpressions;
}
