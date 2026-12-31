import { bytesToBase64 } from "@marinara-engine/shared";
import type { DB } from "../../db/connection.js";
import { openMediaStore, type MediaStore } from "../../platform/media-store.js";
import { logger } from "../../lib/logger.js";
import { isAllowedImageBuffer } from "../../utils/security.js";
import { parseChatMetadata } from "../chats/chat-records.js";
import { getAssetManifest } from "../game/asset-manifest.service.js";
import { findGalleryImageFile } from "../image/gallery-image-path.js";
import { createChatsStorage } from "../storage/chats.storage.js";
import { createGalleryStorage } from "../storage/gallery.storage.js";
import {
  ChatVideoError,
  generateAndSaveChatVideo,
  resolveChatVideoSetup,
  toVideoReferenceImage,
} from "../video/chat-video-generation.js";
import { videoConnectionTakesReferencePicture } from "../video/video-generation.js";
import { isValidChatId } from "./gallery-chat-assets.js";

export type CallBackgroundSource = { kind: "gallery-image" | "image"; id: string };

const BACKGROUND_VIDEO_PROMPT =
  "Seamless looping background scenery, fixed camera and unchanged composition. " +
  "Keep the same environment, lighting, colors and art style as the source image. " +
  "Only subtle natural environmental motion where appropriate, such as leaves, curtains or light reflections. " +
  "No people, characters, faces, animals, new foreground objects, text, camera motion or scene changes. " +
  "Return smoothly to the starting frame.";

const MAX_REFERENCE_BYTES = 20 * 1024 * 1024;

async function resolveCallChat(db: DB, chatId: string) {
  if (!isValidChatId(chatId)) throw new ChatVideoError(400, "Invalid chatId");
  const chat = await createChatsStorage(db).getById(chatId);
  if (!chat) throw new ChatVideoError(404, "Chat not found");
  if (chat.mode !== "conversation") throw new ChatVideoError(400, "Call backgrounds require a Conversation chat.");
  return chat;
}

async function backgroundSetup(db: DB, chatId: string) {
  const chat = await resolveCallChat(db, chatId);
  const setup = await resolveChatVideoSetup(db, parseChatMetadata(chat.metadata));
  if (!videoConnectionTakesReferencePicture(setup.runtime)) {
    throw new ChatVideoError(400, "Choose an image-to-video workflow with a reference image input.");
  }
  return setup;
}

export async function callBackgroundVideoStatus(db: DB, chatId: string) {
  await resolveCallChat(db, chatId);
  try {
    await backgroundSetup(db, chatId);
    return { configured: true };
  } catch (error) {
    if (error instanceof ChatVideoError) return { configured: false, reason: error.message };
    throw error;
  }
}

async function readBackgroundReference(store: MediaStore, path: string) {
  const file = await store.openInRealFolder(path);
  if (!file) throw new ChatVideoError(404, "Selected background image not found.");
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > MAX_REFERENCE_BYTES) {
      throw new ChatVideoError(400, "The selected background must be an image no larger than 20 MiB.");
    }
    const bytes = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== stat.size || !isAllowedImageBuffer(bytes.subarray(0, bytesRead))) {
      throw new ChatVideoError(400, "The selected background is not a supported raster image.");
    }
    return await toVideoReferenceImage(bytesToBase64(bytes.subarray(0, bytesRead)));
  } finally {
    await file.close();
  }
}

async function resolveBackgroundSource(db: DB, chatId: string, source: CallBackgroundSource) {
  if (source.kind === "gallery-image") {
    const image = await createGalleryStorage(db).getById(source.id, chatId);
    const file = image?.chatId === chatId ? findGalleryImageFile(image) : null;
    if (!image || !file) throw new ChatVideoError(404, "Selected gallery image not found.");
    return {
      referenceImage: await readBackgroundReference(openMediaStore("gallery"), file),
      sourceTag: `gallery:${image.id}`,
      sourcePath: `gallery/${image.filePath.replace(/\\/g, "/")}`,
    };
  }
  if (source.id.startsWith("user:")) {
    const filename = source.id.slice("user:".length);
    if (!filename || filename.includes("..") || /[/\\\u0000-\u001f\u007f]/u.test(filename)) {
      throw new ChatVideoError(404, "Selected background image not found.");
    }
    return {
      referenceImage: await readBackgroundReference(openMediaStore("backgrounds"), filename),
      sourceTag: `call-background:${source.id}`,
      sourcePath: null,
    };
  }
  if (source.id.startsWith("game:")) {
    const tag = source.id.slice("game:".length);
    const asset = (getAssetManifest().byCategory.backgrounds ?? []).find(
      (entry) => entry.tag === tag && !entry.path.startsWith("__user_bg__/"),
    );
    if (asset) {
      return {
        referenceImage: await readBackgroundReference(openMediaStore("gameAssets"), asset.path),
        sourceTag: `call-background:${source.id}`,
        sourcePath: null,
      };
    }
  }
  throw new ChatVideoError(404, "Selected background image not found.");
}

export async function generateCallBackgroundVideo(
  db: DB,
  chatId: string,
  source: CallBackgroundSource,
  signal: AbortSignal,
) {
  const setup = await backgroundSetup(db, chatId);
  const reference = await resolveBackgroundSource(db, chatId, source);
  try {
    const video = await generateAndSaveChatVideo(db, setup, {
      chatId,
      prompt: BACKGROUND_VIDEO_PROMPT,
      ...reference,
      queue: true,
      signal,
      loopReference: true,
      updateSceneLastVideo: false,
    });
    return { video };
  } catch (error) {
    logger.warn(error, "[gallery/call-background-video] Generation failed for chat %s", chatId);
    throw new ChatVideoError(502, error instanceof Error ? error.message : "Call background video generation failed.");
  }
}
