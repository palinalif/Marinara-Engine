import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { startFakeProvider } from "../fixtures/fake-provider.js";
import { makeTempStore } from "../fixtures/temp-store.js";

const store = makeTempStore("iki-expression-generation");
process.env.NODE_ENV = "test";
process.env.MARINARA_LITE = "true";
process.env.LOG_LEVEL = "silent";
const requireServer = createRequire(new URL("../../../packages/server/package.json", import.meta.url));
const Fastify = requireServer("fastify") as typeof import("fastify").default;
const { getDB } = await import("../../../packages/server/src/db/connection.js");
const { generateRoutes } = await import("../../../packages/server/src/routes/generate.routes.js");
const { createChatsStorage } = await import("../../../packages/server/src/services/storage/chats.storage.js");
const { createCharactersStorage } = await import("../../../packages/server/src/services/storage/characters.storage.js");
const { createAgentsStorage } = await import("../../../packages/server/src/services/storage/agents.storage.js");
const { createConnectionsStorage } =
  await import("../../../packages/server/src/services/storage/connections.storage.js");
const { characterDataSchema, replaceBuiltInAgentDefinitions } = await import("../../../packages/shared/dist/index.js");
replaceBuiltInAgentDefinitions([
  {
    id: "expression",
    name: "Expression fixture",
    description: "Synthetic expression selection",
    phase: "post_processing",
    enabledByDefault: false,
    category: "misc",
    defaultTools: [],
    defaultPromptTemplate: "IKI_EXPRESSION_FIXTURE Return expressions as JSON.",
  },
]);
const spritePrompts: string[] = [];
let vnExpressions: unknown[] = [];
let expressionOutput: { characterId: string; expression: string }[] = [];
const provider = await startFakeProvider((_request, response, raw) => {
  const body = JSON.parse(raw);
  const prompt = JSON.stringify(body.messages);
  const expression = prompt.includes("IKI_EXPRESSION_FIXTURE");
  if (expression) spritePrompts.push(prompt);
  const content = expression
    ? JSON.stringify({ expressions: expressionOutput, vnExpressions })
    : "Alice smiles.\n\nBob frowns.";
  if (body.stream) {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
    );
  } else {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }] }),
    );
  }
});
const db = await getDB();
const chats = createChatsStorage(db);
const characters = createCharactersStorage(db);
const app = Fastify();
app.decorate("db", db);
app.decorate("activeGenerations", new Map());
await app.register(generateRoutes, { prefix: "/api/generate" });
try {
  const connection = await createConnectionsStorage(db).create({
    name: "Expression fixture",
    provider: "custom",
    baseUrl: `${provider.origin}/v1`,
    model: "fixture",
    apiKey: "fixture",
    maxContext: 32768,
    maxTokensOverride: 256,
  });
  const alice = await characters.create(characterDataSchema.parse({ name: "Alice" }));
  const spriteDir = join(store.dir, "sprites", alice.id);
  mkdirSync(spriteDir, { recursive: true });
  writeFileSync(join(spriteDir, "happy.png"), "fixture");
  await createAgentsStorage(db).create({
    type: "expression",
    name: "Expression fixture",
    phase: "post_processing",
    connectionId: connection.id,
    promptTemplate: "IKI_EXPRESSION_FIXTURE Return expressions as JSON.",
    settings: { resultType: "sprite_change" },
  });
  // A native animated model must not depend on a flat sprite being selected. Exercise the actual
  // model request and persisted result for both normal generation and an Expression Engine retry.
  const { capabilityPackageManager } =
    await import("../../../packages/server/src/services/capability-packages/package-manager.service.js");
  const { saveExtractedAvatar } = await import("../../../packages/server/src/services/avatars/storage.js");
  const ikiOwner = await characters.create(characterDataSchema.parse({ name: "Iki fixture" }));
  await saveExtractedAvatar(
    { ownerType: "character", ownerId: ikiOwner.id },
    {
      kind: "iki",
      files: [{ path: "iki/model.iki", bytes: new Uint8Array([123, 125]) }],
      data: {
        file: "iki/model.iki",
        expressionMap: {},
        expressionNames: ["Pouting", "Idol"],
        motionNames: ["Scene_Idol"],
      },
      detected: {},
      warnings: [],
    },
  );
  const originalInstalled = capabilityPackageManager.installed;
  capabilityPackageManager.installed = async () =>
    [{ id: "2d-avatars", status: "active" }] as Awaited<ReturnType<typeof originalInstalled>>;
  try {
    const ikiChat = await chats.create({
      name: "Native Iki cue generation",
      mode: "roleplay",
      characterIds: [ikiOwner.id, alice.id],
      connectionId: connection.id,
      promptPresetId: null,
    });
    await chats.patchMetadata(ikiChat.id, {
      enableAgents: true,
      activeAgentIds: ["expression", "2d-avatars"],
      enableTools: false,
      enableMemoryRecall: false,
      spriteCharacterIds: [alice.id],
      groupChatMode: "merged",
      roleplayDisplayStyle: "visual-novel",
    });
    await chats.createMessage({ chatId: ikiChat.id, role: "user", content: "The performer begins a show." });
    expressionOutput = [
      { characterId: ikiOwner.id, expression: "Scene_Idol" },
      { characterId: alice.id, expression: "happy" },
    ];
    vnExpressions = [
      { paragraph: 1, characterId: ikiOwner.id, expression: "Pouting" },
      { paragraph: 2, characterId: ikiOwner.id, expression: "Scene_Idol" },
      { paragraph: 99, characterId: ikiOwner.id, expression: "Pouting" },
      { paragraph: 1, characterId: "invalid-owner", expression: "Scene_Idol" },
      { paragraph: 2, characterId: alice.id, expression: "happy" },
    ];
    const generated = await app.inject({
      method: "POST",
      url: "/api/generate/",
      payload: { chatId: ikiChat.id },
    });
    assert.equal(generated.statusCode, 200, generated.body);
    assert(!generated.body.includes('"type":"error"'), generated.body);
    assert.equal(spritePrompts.length, 1, "one expression call for the entire VN response");
    const expressionPrompt = spritePrompts.at(-1)!;
    assert(
      expressionPrompt.includes(ikiOwner.id) &&
        expressionPrompt.includes("Scene_Idol") &&
        expressionPrompt.includes("Pouting"),
    );
    assert(expressionPrompt.includes("use neutral only when genuinely calm or unclear"));
    const latest = (await chats.listMessages(ikiChat.id)).at(-1)!;
    assert.equal(JSON.parse(latest.extra).spriteExpressions[ikiOwner.id], "Scene_Idol");
    assert(expressionPrompt.includes("vnExpressions"));
    assert.deepEqual(JSON.parse(latest.extra).vnExpressionCues, [
      { paragraph: 1, text: "Alice smiles.", expressions: { [ikiOwner.id]: "Pouting" } },
      { paragraph: 2, text: "Bob frowns.", expressions: { [ikiOwner.id]: "Scene_Idol" } },
    ]);
    expressionOutput = [
      { characterId: ikiOwner.id, expression: "Pouting" },
      { characterId: alice.id, expression: "happy" },
    ];
    vnExpressions = [{ paragraph: 2, characterId: ikiOwner.id, expression: "Pouting" }];
    const retried = await app.inject({
      method: "POST",
      url: "/api/generate/retry-agents",
      payload: { chatId: ikiChat.id, agentTypes: ["expression"], forMessageId: latest.id },
    });
    assert.equal(retried.statusCode, 200, retried.body);
    assert(!retried.body.includes('"type":"error"'), retried.body);
    assert.equal(spritePrompts.length, 2, "one additional call on explicit retry");
    assert(spritePrompts.at(-1)!.includes("Scene_Idol"));
    assert.equal(JSON.parse((await chats.getMessage(latest.id))!.extra).spriteExpressions[ikiOwner.id], "Pouting");
    assert.deepEqual(JSON.parse((await chats.getMessage(latest.id))!.extra).vnExpressionCues, [
      { paragraph: 2, text: "Bob frowns.", expressions: { [ikiOwner.id]: "Pouting" } },
    ]);
  } finally {
    capabilityPackageManager.installed = originalInstalled;
  }

  console.log("Native Iki custom cues reached actual generation and retry even when the sprite was hidden.");
} finally {
  await app.close();
  await provider.close();
  await store.remove();
}
