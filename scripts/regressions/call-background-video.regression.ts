import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { startFakeProvider } from "./fixtures/fake-provider.js";
import { makeTempStore } from "./fixtures/temp-store.js";

const store = makeTempStore("call-background-video");
process.env.NODE_ENV = "test";
process.env.MARINARA_LITE = "true";
process.env.LOG_LEVEL = "silent";

const requireServer = createRequire(new URL("../../packages/server/package.json", import.meta.url));
const Fastify = requireServer("fastify") as typeof import("fastify").default;
const { getDB } = await import("../../packages/server/src/db/connection.js");
const { galleryRoutes } = await import("../../packages/server/src/routes/gallery.routes.js");
const { createChatsStorage } = await import("../../packages/server/src/services/storage/chats.storage.js");
const { createConnectionsStorage } = await import("../../packages/server/src/services/storage/connections.storage.js");
const { createGalleryStorage } = await import("../../packages/server/src/services/storage/gallery.storage.js");
const { createGameSceneVideosStorage } =
  await import("../../packages/server/src/services/storage/game-scene-videos.storage.js");
const { parseChatMetadata } = await import("../../packages/server/src/services/chats/chat-records.js");
const { openMediaStore } = await import("../../packages/server/src/platform/media-store.js");
const { buildAssetManifest } = await import("../../packages/server/src/services/game/asset-manifest.service.js");
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(12)]);
const prompts: string[] = [];
const provider = await startFakeProvider((request, response, body) => {
  const url = request.url ?? "";
  if (url.endsWith("/prompt")) {
    prompts.push(body);
    response.end(JSON.stringify({ prompt_id: "job-1" }));
  } else if (url.includes("/history/")) {
    response.end(
      JSON.stringify({
        "job-1": {
          status: { completed: true, status_str: "success" },
          outputs: { "9": { gifs: [{ filename: "clip.mp4", subfolder: "", type: "output" }] } },
        },
      }),
    );
  } else if (url.startsWith("/view")) {
    response.setHeader("content-type", "video/mp4");
    response.end(mp4);
  } else {
    response.statusCode = 404;
    response.end("unexpected provider endpoint");
  }
});
const db = await getDB();
const app = Fastify();
app.decorate("db", db);
await app.register(galleryRoutes, { prefix: "/api/gallery" });
try {
  const chats = createChatsStorage(db);
  const gallery = createGalleryStorage(db);
  const videos = createGameSceneVideosStorage(db);
  const chat = await chats.create({ name: "Call", mode: "conversation", characterIds: [], connectionId: null });
  const other = await chats.create({ name: "Other", mode: "conversation", characterIds: [], connectionId: null });
  const roleplay = await chats.create({ name: "Roleplay", mode: "roleplay", characterIds: [], connectionId: null });
  assert.ok(chat && other && roleplay);
  const path = "/api/gallery/call-background-video/";
  const status = () => app.inject({ method: "GET", url: path + chat.id });
  assert.equal((await status()).statusCode, 200);
  assert.equal((await status()).json().configured, false);
  const video = await createConnectionsStorage(db).create({
    name: "Fixture",
    provider: "video_generation",
    baseUrl: provider.origin,
    model: "fixture",
    videoService: "comfyui",
    videoGenerationSource: "comfyui",
    comfyuiWorkflow: JSON.stringify({ "1": { inputs: { text: "%prompt%", image: "%reference_image%" } } }),
    apiKey: "",
  });
  assert.ok(video);
  await chats.patchMetadata(chat.id, { sceneVideoConnectionId: video.id, sceneLastVideoId: "preserve-me" });
  await chats.patchMetadata(roleplay.id, { sceneVideoConnectionId: video.id });
  assert.equal((await status()).json().configured, true);
  await openMediaStore("gallery").write(chat.id + "/room.png", png);
  const image = await gallery.create({ chatId: chat.id, filePath: chat.id + "/room.png", prompt: "room" });
  assert.ok(image);
  await openMediaStore("gallery").write(other.id + "/private.png", png);
  const foreign = await gallery.create({ chatId: other.id, filePath: other.id + "/private.png", prompt: "other" });
  assert.ok(foreign);
  await chats.createMessage({ chatId: chat.id, role: "assistant", characterId: null, content: "Hi!", extra: {} });
  const originalMessages = await chats.listMessages(chat.id);
  const make = (chatId: string, kind: string, id: string) =>
    app.inject({ method: "POST", url: path + chatId, payload: { source: { kind, id } } });
  assert.equal((await make(chat.id, "gallery-image", foreign.id)).statusCode, 404);
  assert.equal((await make(roleplay.id, "gallery-image", image.id)).statusCode, 400);
  assert.equal((await make(chat.id, "image", "user:../secret.png")).statusCode, 404);
  assert.equal(prompts.length, 0);
  const result = await make(chat.id, "gallery-image", image.id);
  assert.equal(result.statusCode, 200, result.body);
  const saved = result.json().video;
  assert.equal(saved.chatId, chat.id);
  assert.match(saved.url, /^\/api\/gallery\/scene-videos\/file\//);
  assert.equal((await videos.listByChatId(chat.id)).length, 1);
  assert.deepEqual(await chats.listMessages(chat.id), originalMessages);
  assert.equal(parseChatMetadata((await chats.getById(chat.id))!.metadata).sceneLastVideoId, "preserve-me");
  assert.match(prompts[0]!, /fixed camera/i);
  assert.match(prompts[0]!, /no people/i);
  assert.ok(prompts[0]!.includes(png.toString("base64")));
  assert.equal((await app.inject({ method: "GET", url: saved.url })).statusCode, 200);

  await openMediaStore("backgrounds").write("library.png", png);
  const library = await make(chat.id, "image", "user:library.png");
  assert.equal(library.statusCode, 200, library.body);
  assert.equal((await gallery.listByChatId(chat.id)).length, 1, "do not copy the library image");
  assert.equal((await videos.listByChatId(chat.id)).length, 2);
  assert.deepEqual(await chats.listMessages(chat.id), originalMessages);
  assert.equal(parseChatMetadata((await chats.getById(chat.id))!.metadata).sceneLastVideoId, "preserve-me");
  await openMediaStore("gameAssets").write("backgrounds/hall.png", png);
  const asset = buildAssetManifest().byCategory.backgrounds?.find((entry) => entry.path === "backgrounds/hall.png");
  assert.ok(asset);
  const gameAsset = await make(chat.id, "image", `game:${asset.tag}`);
  assert.equal(gameAsset.statusCode, 200, gameAsset.body);
  assert.equal((await gallery.listByChatId(chat.id)).length, 1);
  assert.equal((await videos.listByChatId(chat.id)).length, 3);
  const textOnly = await createConnectionsStorage(db).create({
    name: "Text-to-video only",
    provider: "video_generation",
    baseUrl: provider.origin,
    model: "fixture",
    videoService: "comfyui",
    videoGenerationSource: "comfyui",
    comfyuiWorkflow: JSON.stringify({ "1": { inputs: { text: "%prompt%" } } }),
    apiKey: "",
  });
  await chats.patchMetadata(chat.id, { sceneVideoConnectionId: textOnly.id });
  assert.equal((await status()).json().configured, false);
  assert.equal((await make(chat.id, "gallery-image", image.id)).statusCode, 400);
  assert.equal(prompts.length, 3);
  await chats.patchMetadata(chat.id, { sceneVideoConnectionId: video.id });
  const regularVideo = await app.inject({
    method: "POST",
    url: "/api/gallery/generate-scene-video",
    payload: { chatId: chat.id, galleryImageId: image.id, promptOverride: "Ordinary scene video" },
  });
  assert.equal(regularVideo.statusCode, 200, regularVideo.body);
  assert.notEqual(regularVideo.json().messageId, null);
  assert.equal(
    parseChatMetadata((await chats.getById(chat.id))!.metadata).sceneLastVideoId,
    regularVideo.json().video.id,
  );
  console.log(
    "Call backdrop video route: selected gallery and library references, no other chat changes, provider output persisted.",
  );
} finally {
  await app.close();
  await provider.close();
  await store.remove();
}
