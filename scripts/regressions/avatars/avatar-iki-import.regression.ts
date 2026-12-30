import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import type { IkiAvatarData } from "../../../packages/shared/src/types/avatars.js";
import { isAvatarFilePath, AVATAR_IMPORT_EXTENSIONS } from "../../../packages/shared/src/types/avatars.js";
assert.ok(
  Object.values(AVATAR_IMPORT_EXTENSIONS).some((extensions) => extensions.includes(".iki")),
  "Iki is available as a native import",
);
const dir = mkdtempSync(join(tmpdir(), "marinara-iki-models-"));
process.env.DATA_DIR = dir;
process.env.FILE_STORAGE_DIR = join(dir, "storage");
process.env.NODE_ENV = "test";
process.env.MARINARA_LITE = "true";
process.env.LOG_LEVEL = "silent";
const { findAvatarImporter } = await import("../../../packages/server/src/services/avatars/formats/registry.js");
const { avatarKindDataSchema } = await import("../../../packages/shared/src/index.js");
const { paintPng, solid } = await import("../fixtures/avatar-2d-fixtures.js");

const png = await paintPng(4, 4, solid(200, 40, 60));
const model = {
  version: 1,
  name: "Synthetic test avatar",
  canvas: { width: 16, height: 16 },
  parameters: [{ id: "ParamMouthOpenY", min: 0, max: 1, default: 0 }],
  parts: [
    {
      id: "card",
      order: 0,
      width: 4,
      height: 4,
      texture: { index: 0, uv: { x: 0, y: 0, width: 1, height: 1 } },
      transform: { x: 0, y: 0 },
      bindings: [],
      color: [1, 1, 1, 1],
    },
  ],
  textures: [{ source: "data:image/png;base64," + Buffer.from(png).toString("base64") }],
  expressions: [
    {
      id: "Thinking",
      description: "Not a resting pose",
      parameters: [{ parameter: "ParamMouthOpenY", value: 0.2, blend: "overwrite" }],
    },
    {
      id: "Happy",
      description: "Synthetic happy pose",
      parameters: [{ parameter: "ParamMouthOpenY", value: 0.5, blend: "overwrite" }],
    },
  ],
  motions: {
    Scene_Happy: [
      {
        description: "Synthetic motion",
        duration: 1,
        curves: [
          {
            parameter: "ParamMouthOpenY",
            interpolation: "linear",
            keys: [
              [0, 0],
              [1, 1],
            ],
          },
        ],
      },
    ],
  },
};
const owner = { ownerType: "character", ownerId: "fixture" } as const;
const bytes = Buffer.from(JSON.stringify(model));
const importer = findAvatarImporter({ filename: "test.iki", head: bytes });
assert.equal(importer?.kind, "iki", "plain .iki file claimed by Iki importer");
assert.ok(isAvatarFilePath("iki/model.iki"));
assert.ok(importer);
const input = { owner, filename: "test.iki", bytes };
const extracted = await importer.extract((await importer.validate(input)) as never, input);
assert.equal(extracted.kind, "iki");
assert.equal(extracted.files.length, 1);
assert.ok(avatarKindDataSchema.safeParse({ iki: extracted.data }).success);
assert.equal(extracted.detected.happy?.target, "Happy");
assert.equal(extracted.detected.neutral?.target, null, "an authored gesture is not auto-bound as the resting pose");
const restInput = {
  ...input,
  bytes: Buffer.from(
    JSON.stringify({
      ...model,
      expressions: [
        {
          id: "Rest",
          description: "Resting pose",
          parameters: [{ parameter: "ParamMouthOpenY", value: 0, blend: "overwrite" }],
        },
        ...model.expressions,
      ],
    }),
  ),
};
const resting = await importer.extract((await importer.validate(restInput)) as never, restInput);
assert.equal(resting.detected.neutral?.target, "Rest");
assert.equal(findAvatarImporter({ filename: "test.kanadeus", head: bytes }), null);
for (const texture of [
  "https://example.com/evil.png",
  "file:///tmp/evil.png",
  "data:image/svg+xml;base64,PHN2Zz4=",
  "data:image/png;base64,AAAA",
  "data:image/jpeg;base64," + Buffer.from(png).toString("base64"),
]) {
  const bad = { ...input, bytes: Buffer.from(JSON.stringify({ ...model, textures: [{ source: texture }] })) };
  await assert.rejects(() => importer.validate(bad), { code: "invalid-file" }, texture);
}
const { resolveIkiExpression, resolveIkiMotion } =
  await import("../../../packages/client/src/features/avatars/renderers/iki/iki-face.js");
const data = extracted.data as IkiAvatarData;
const frame = { emotion: "neutral", emotionWeight: 1, viseme: null, mouthOpen: 0, state: "idle" } as const;
assert.equal(resolveIkiExpression(data, { ...frame, label: "happy" }), "Happy");
assert.equal(resolveIkiExpression(data, { ...frame, emotion: "happy" }), "Happy");
assert.equal(resolveIkiExpression(data, { ...frame, label: "unknown" }), null);
assert.equal(resolveIkiMotion(data, { ...frame, motion: { name: "scene_happy", sequence: 1 } }), "Scene_Happy");
assert.equal(resolveIkiMotion(data, { ...frame, label: "happy" }), "Scene_Happy");
assert.equal(resolveIkiExpression(data, { ...frame, label: "scene_happy" }), "Happy");
assert.equal(
  resolveIkiMotion(data, { ...frame, emotion: "happy" }),
  null,
  "classifier fluctuations alone don't start long authored scenes",
);
assert.equal(resolveIkiMotion(data, { ...frame, label: "unknown" }), null);
assert.equal(resolveIkiMotion(data, { ...frame, label: "neutral" }), null);

const badCanvas = {
  ...input,
  bytes: Buffer.from(JSON.stringify({ ...model, canvas: { width: 100000, height: 100000 } })),
};
await assert.rejects(() => importer.validate(badCanvas), { code: "invalid-file" });

// Actual production multipart route, storage, config round-trip, refusal without replacing the valid model.
const requireServer = createRequire(new URL("../../../packages/server/package.json", import.meta.url));
const Fastify = requireServer("fastify") as typeof import("fastify").default;
const multipart = requireServer("@fastify/multipart") as typeof import("@fastify/multipart").default;
const { getDB, closeDB } = await import("../../../packages/server/src/db/connection.js");
const { createCharactersStorage } = await import("../../../packages/server/src/services/storage/characters.storage.js");
const { avatarModelsRoutes } = await import("../../../packages/server/src/routes/avatar-models.routes.js");
const { characterDataSchema } = await import("../../../packages/shared/src/index.js");
const db = await getDB();
const characters = createCharactersStorage(db);
const app = Fastify();
app.decorate("db", db);
await app.register(multipart, { limits: { fileSize: 256 * 1024 * 1024 } });
await app.register(avatarModelsRoutes, { prefix: "/api/avatar-models" });
await app.ready();
try {
  const character = await characters.create(characterDataSchema.parse({ name: "Iki synthetic" }));
  const url = `/api/avatar-models/character/${character.id}`;
  const boundary = "----avatar-iki-test";
  const upload = (content: Buffer) =>
    app.inject({
      method: "POST",
      url: url + "/import",
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      payload: Buffer.concat([
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="kind"\r\n\r\niki\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="test.iki"\r\nContent-Type: application/octet-stream\r\n\r\n`,
        ),
        content,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]),
    });
  const imported = await upload(bytes);
  assert.equal(imported.statusCode, 200, imported.body);
  const config = imported.json().config;
  assert.equal(config.activeKind, "iki");
  const saved = await app.inject({ method: "GET", url });
  assert.deepEqual(saved.json(), config);
  const file = await app.inject({ method: "GET", url: url + "/files/" + config.kinds.iki.file });
  assert.equal(file.statusCode, 200, file.body);
  assert.match(String(file.headers["content-type"]), /^application\/json/u);
  assert.equal(JSON.parse(file.payload).name, model.name);
  assert.equal((await upload(Buffer.from('{"textures": []}'))).statusCode, 400);
  assert.deepEqual((await app.inject({ method: "GET", url })).json(), config);
  assert.equal((await app.inject({ method: "DELETE", url: url + "/kinds/iki" })).statusCode, 200);
  assert.equal((await app.inject({ method: "GET", url: url + "/files/" + config.kinds.iki.file })).statusCode, 404);
} finally {
  await app.close();
  closeDB();
  rmSync(dir, { recursive: true, force: true });
}
console.log("Iki import, embedded-image security, expression selection and real route storage checks passed");
