// Iki's v1 JSON format is MIT-licensed. Use the same pinned validator as the browser runtime,
// and impose import-specific constraints before a model can reach WebGL.
import { parseIkiModel, type IkiModel } from "@ikijs/format";
import {
  AVATAR_IMPORT_EXTENSIONS,
  AvatarImportError,
  detectSpriteEmotionBindings,
  type AvatarFormatImporter,
} from "@marinara-engine/shared";
import { sha256Hex } from "../../../utils/sha256.js";
import { readImageDimensionsFromBuffer } from "../../../utils/image-metadata.js";
import { isAllowedImageBuffer } from "../../../utils/security.js";
import { AVATAR_IMPORT_MAX_BYTES } from "../storage.js";

const MAX_TEXTURE_SIDE = 4096;
const MAX_TOTAL_PIXELS = 64 * 1024 * 1024;
const MAX_JSON_NODES = 2_000_000;
const MAX_JSON_DEPTH = 48;
const MAX_MESH_POINTS = 120_000;
const MAX_PARTS = 512;
const MAX_PARAMS = 512;
const MAX_TEXTURES = 128;
const MAX_NAMES = 256;
const PNG_OR_JPEG = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/u;

function invalid(message: string): never {
  throw new AvatarImportError("invalid-file", message);
}

function validateBudget(raw: unknown) {
  let remaining = MAX_JSON_NODES;
  // Bounded recursion: arrays of millions of mesh numbers do not create millions of stack entries.
  function visit(value: unknown, depth: number): void {
    if (--remaining < 0 || depth > MAX_JSON_DEPTH) invalid("This Iki model is too complex to render safely.");
    if (typeof value === "number" && (!Number.isFinite(value) || Math.abs(value) > 1e8))
      invalid("This Iki model contains an invalid numeric value.");
    if (value && typeof value === "object") {
      for (const key of Object.keys(value)) {
        if (key === "__proto__" || key === "constructor" || key === "prototype")
          invalid("This Iki model contains a forbidden property.");
        visit((value as Record<string, unknown>)[key], depth + 1);
      }
    }
  }
  visit(raw, 0);
}

function checkTextures(model: IkiModel) {
  const textures = model.textures ?? [];
  if (textures.length > MAX_TEXTURES) invalid("This Iki model has too many textures.");
  let pixels = 0;
  for (const texture of textures) {
    // No URLs or external references of any kind. Do not hand arbitrary image types to WebGL.
    const match = PNG_OR_JPEG.exec(texture.source);
    if (!match) invalid("Iki textures must be embedded PNG, JPEG or WebP images.");
    const mime = match[1]!;
    const encoded = match[2]!;
    const bytes = Buffer.from(encoded, "base64");
    if (bytes.toString("base64") !== encoded) invalid("This Iki model has an invalid base64 texture.");
    const ext = mime === "jpeg" ? ".jpg" : `.${mime}`;
    if (isAllowedImageBuffer(bytes, ext)?.mimeType !== `image/${mime}`)
      invalid("This Iki model contains a damaged or unsupported texture.");
    const dimensions = readImageDimensionsFromBuffer(bytes);
    if (
      !dimensions ||
      dimensions.width < 1 ||
      dimensions.height < 1 ||
      dimensions.width > MAX_TEXTURE_SIDE ||
      dimensions.height > MAX_TEXTURE_SIDE
    )
      invalid("An Iki texture exceeds the supported image dimensions or is damaged.");
    pixels += dimensions.width * dimensions.height;
    if (pixels > MAX_TOTAL_PIXELS) invalid("This Iki model contains too much decoded texture data.");
  }
}

function validateModel(bytes: Uint8Array): IkiModel {
  if (bytes.byteLength > Math.min(AVATAR_IMPORT_MAX_BYTES, 96 * 1024 * 1024)) invalid("This Iki model is too large.");
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    invalid("This file is not valid Iki JSON.");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) invalid("This file is not an Iki model.");
  const input = raw as Record<string, unknown>;
  for (const [key, maximum] of [
    ["parts", MAX_PARTS],
    ["parameters", MAX_PARAMS],
    ["textures", MAX_TEXTURES],
    ["deformers", MAX_PARTS],
    ["expressions", MAX_NAMES],
    ["physics", MAX_PARTS],
    ["physicsChains", MAX_PARTS],
  ] as const) {
    if (Array.isArray(input[key]) && input[key].length > maximum)
      invalid("This Iki model is too detailed to render safely.");
  }
  validateBudget(raw);
  let model: IkiModel;
  try {
    model = parseIkiModel(raw);
  } catch {
    invalid("This Iki model is invalid or uses an unsupported format version.");
  }
  if (
    model.canvas.width > 16384 ||
    model.canvas.height > 16384 ||
    model.parts.length > MAX_PARTS ||
    model.parameters.length > MAX_PARAMS ||
    model.parts.reduce((count, part) => count + (part.mesh?.vertices.length ?? 0) / 2, 0) > MAX_MESH_POINTS
  )
    invalid("This Iki model is too detailed to render safely.");
  checkTextures(model);
  // Names are configuration labels, not paths or code.
  const names = [...(model.expressions ?? []).map((e) => e.id), ...Object.keys(model.motions ?? {})];
  if (names.length > MAX_NAMES || names.some((name) => !name || name.length > 128 || /[\u0000-\u001f]/u.test(name)))
    invalid("This Iki model has too many expressions or invalid expression or motion names.");
  return model;
}

export const ikiImporter: AvatarFormatImporter<"iki", IkiModel> = {
  kind: "iki",
  extensions: AVATAR_IMPORT_EXTENSIONS.iki,
  detect({ filename, head }) {
    return /\.iki$/iu.test(filename) && new TextDecoder().decode(head).trimStart().startsWith("{");
  },
  async validate({ bytes }) {
    return validateModel(bytes);
  },
  async extract(model) {
    const bytes = Buffer.from(JSON.stringify(model));
    const file = `iki/model-${sha256Hex(bytes).slice(0, 12)}.iki`;
    const expressionNames = (model.expressions ?? []).map((entry) => entry.id);
    const motionNames = Object.keys(model.motions ?? {});
    const detected = detectSpriteEmotionBindings(expressionNames);
    // A pose such as Thinking is not the rig's resting state. Prefer an explicit rest face;
    // otherwise keep the model's authored defaults instead of assigning a gesture to neutral.
    const rest = ["neutral", "rest", "idle"]
      .map((label) => expressionNames.find((name) => name.toLowerCase() === label))
      .find((name) => name !== undefined);
    detected.neutral = rest
      ? { target: rest, source: "name-match", confidence: 1 }
      : { target: null, source: "missing", confidence: 0 };
    const warnings = expressionNames.length === 0 ? ["This Iki avatar has no named expressions."] : [];
    return {
      kind: "iki",
      files: [{ path: file, bytes }],
      data: { file, expressionMap: detected, expressionNames, motionNames },
      detected,
      warnings,
    };
  },
};
