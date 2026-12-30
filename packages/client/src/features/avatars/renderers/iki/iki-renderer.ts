import { IkiMotion, IkiPlayer } from "@ikijs/engine";
import { DEFAULT_LOOP, loadIkiModel, StandardParameter, type IkiModel } from "@ikijs/format";
import { avatarModelFilePath, type AvatarFrameInput } from "@marinara-engine/shared";
import { api } from "../../../../lib/api-client";
import type { AvatarRenderer, AvatarRendererMountOptions } from "../../contract";
import { ikiMouthWidth, resolveIkiExpression, resolveIkiMotion } from "./iki-face";
import { ikiReleasedMouthParameters, withIkiIdleLoop } from "./iki-idle";

// Like mesh-avatar, all Iki avatars share one detached, stencil-enabled WebGL context.
// renderFrame() explicitly binds its player program; the director controls timing.
interface SharedContext {
  canvas: HTMLCanvasElement;
  gl: WebGL2RenderingContext;
  users: Map<() => void, { width: number; height: number }>;
  width: number;
  height: number;
}
let sharedContext: SharedContext | null = null;
function acquire(onLost: () => void, size: { width: number; height: number }): SharedContext | null {
  if (!sharedContext) {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl2", { alpha: true, premultipliedAlpha: true, stencil: true });
    if (!gl) return null;
    const context: SharedContext = { canvas, gl, users: new Map(), width: 1, height: 1 };
    // Iki 0.17 derives device size from clientWidth * devicePixelRatio; honor the stage's capped
    // device dimensions on the detached canvas without ever creating an extra animation loop.
    Object.defineProperty(canvas, "clientWidth", {
      get: () => (context.width + 0.01) / (window.devicePixelRatio || 1),
    });
    Object.defineProperty(canvas, "clientHeight", {
      get: () => (context.height + 0.01) / (window.devicePixelRatio || 1),
    });
    canvas.addEventListener("webglcontextlost", () => {
      if (sharedContext === context) sharedContext = null;
      const callbacks = [...context.users.keys()];
      context.users.clear();
      for (const callback of callbacks) callback();
    });
    sharedContext = context;
  }
  sharedContext.users.set(onLost, size);
  return sharedContext;
}
function release(context: SharedContext, onLost: () => void) {
  context.users.delete(onLost);
  if (context.users.size || context !== sharedContext) return;
  sharedContext = null;
  context.gl.getExtension("WEBGL_lose_context")?.loseContext();
}

const STANDARD_IDS = new Set<string>(Object.values(StandardParameter));
export function createAvatarRenderer(): AvatarRenderer {
  const size = { width: 1, height: 1 };
  let shared: SharedContext | null = null;
  let options: AvatarRendererMountOptions | null = null;
  let copy: CanvasRenderingContext2D | null = null;
  let player: IkiPlayer | null = null;
  let motion: IkiMotion | null = null;
  let model: IkiModel | null = null;
  let fallback: AvatarRenderer | null = null;
  let fallingBack = false;
  let disposed = false;
  let paused = false;
  let lastSize: [number, number, number] | null = null;
  let clock = 0;
  let face: string | null = null;
  let lastMotionKey = "";
  let lastFrame: AvatarFrameInput | null = null;
  let playing = false;
  let wasTalking = false;
  const defaults = new Map<string, number>();
  const idleParams = new Set<string>();

  const onLost = () => void showSprites("the WebGL context was lost");
  function teardown() {
    player?.destroy();
    player = null;
    motion = null;
    model = null;
    if (shared) release(shared, onLost);
    shared = null;
  }
  async function showSprites(reason: string, error?: unknown) {
    if (disposed || fallingBack || !options) return;
    fallingBack = true;
    teardown();
    console.warn(`[avatars] Showing sprites instead of Iki: ${reason}`, error ?? "");
    const mounted = options;
    try {
      const { createAvatarRenderer: createSpriteRenderer } = await import("../pngtuber/pngtuber-renderer");
      if (disposed || mounted.signal.aborted) return;
      const next = createSpriteRenderer();
      await next.mount(mounted);
      if (disposed || mounted.signal.aborted) {
        next.dispose();
        return;
      }
      if (lastSize) next.resize(...lastSize);
      next.setPaused(paused);
      fallback = next;
    } catch (fallbackError) {
      console.warn("[avatars] Iki sprite fallback unavailable", fallbackError);
    }
  }
  function draw() {
    if (!player || !shared || !options || !copy || paused) return;
    shared.width = size.width;
    shared.height = size.height;
    player.renderFrame();
    copy.clearRect(0, 0, size.width, size.height);
    copy.drawImage(shared.canvas, 0, 0, size.width, size.height);
  }
  function setRestingFace(next: string | null) {
    if (!motion) return;
    if (next) motion.playExpression(next);
    else motion.stopExpression();
  }
  function apply(frame: AvatarFrameInput, elapsedMs: number) {
    if (!motion || !player || !options || !model) return;
    const data = options.config.kinds.iki!;
    const features = options.config.features;
    const still = options.reducedMotion || !features.idleMotion;
    clock += Math.min(250, Math.max(0, elapsedMs));
    const nextFace = resolveIkiExpression(data, frame);
    const changedFace = face !== nextFace;
    face = nextFace;
    const command = resolveIkiMotion(data, frame);
    const key = command ? `${command}:${frame.motion?.sequence ?? ""}` : "";
    if (key !== lastMotionKey) {
      lastMotionKey = key;
      // A named motion is an explicit one-shot; do not compose a static expression over its curves.
      if (command && !still && motion.playMotion(command, 0)) {
        motion.stopExpression();
        playing = true;
      }
    }
    if (!playing && changedFace) setRestingFace(nextFace);
    if (frame.lookAt && !still) motion.setGazeTarget(frame.lookAt.x, frame.lookAt.y);
    else motion.clearGazeTarget();
    motion.update(clock);
    if (playing && !motion.activeMotion()) {
      playing = false;
      setRestingFace(face);
    }
    const expression = model.expressions?.find((entry) => entry.id === face);
    const expressionParams = new Set(expression?.parameters.map((entry) => entry.parameter) ?? []);
    if (still) {
      for (const [id, value] of defaults) {
        if (
          !expressionParams.has(id) &&
          !(features.blink && (id === StandardParameter.EyeOpenLeft || id === StandardParameter.EyeOpenRight))
        )
          player.setParameter(id, value);
      }
    }
    // Keep a named expression's closed or smiling eyes when automatic blinking is disabled.
    if ((!features.blink || frame.blink !== undefined) && !playing) {
      for (const id of [StandardParameter.EyeOpenLeft, StandardParameter.EyeOpenRight]) {
        const param = expression?.parameters.find((p) => p.parameter === id);
        const base = defaults.get(id) ?? 1;
        const opening =
          param?.blend === "multiply"
            ? base * param.value
            : param?.blend === "add"
              ? base + param.value
              : (param?.value ?? base);
        player.setParameter(id, opening * (features.blink ? 1 - (frame.blink ?? 0) : 1));
      }
    }
    const talking = features.lipSync && (frame.state === "talking" || frame.mouthOpen > 0);
    if (talking) {
      // Models may add separate painted expression mouths; let the standard animated mouth take
      // over during speech, without losing the named expression for the rest of the face.
      for (const id of expressionParams) {
        if (id.startsWith("ParamMouth") && !STANDARD_IDS.has(id)) player.setParameter(id, defaults.get(id) ?? 0);
      }
      // Authored idle loops can hold painted mouth variants too. Do not let those mask live lip-sync;
      // the runtime reapplies the resting loop automatically when speech ends.
      for (const id of idleParams) {
        if (id.startsWith("ParamMouth") && !STANDARD_IDS.has(id)) player.setParameter(id, defaults.get(id) ?? 0);
      }
      player.setParameter(StandardParameter.MouthOpen, frame.mouthOpen);
      player.setParameter(StandardParameter.MouthWidth, ikiMouthWidth(frame.viseme));
    } else if (wasTalking) {
      // A gesture may still be playing when speech ends. If its curves do not drive the
      // standard mouth, the last host viseme would otherwise remain stuck open indefinitely.
      for (const id of ikiReleasedMouthParameters(model, expressionParams, idleParams, motion.activeMotion())) {
        player.setParameter(id, defaults.get(id) ?? 0);
      }
    }
    wasTalking = talking;
  }

  return {
    kind: "iki",
    async mount(mountOptions) {
      options = mountOptions;
      const data = mountOptions.config.kinds.iki;
      if (!data) return showSprites("no Iki model has been imported");
      copy = mountOptions.canvas.getContext("2d");
      shared = acquire(onLost, size);
      if (!shared || !copy) return showSprites("WebGL2 is not available");
      try {
        const result = await api.raw(avatarModelFilePath(mountOptions.owner, data.file));
        if (!result.ok) throw new Error(`HTTP ${result.status}`);
        const loaded = loadIkiModel(await result.text());
        if (disposed || mountOptions.signal.aborted || !shared) return;
        // Server validation already rejects remote textures, but keep the renderer fail-closed.
        if ((loaded.textures ?? []).some((t) => !/^data:image\/(png|jpeg|webp);base64,/u.test(t.source)))
          throw new Error("Untrusted texture source");
        const next = new IkiPlayer(shared.canvas);
        player = next;
        const status = await next.load(loaded);
        if (disposed || mountOptions.signal.aborted || !shared) {
          next.destroy();
          return;
        }
        if (status.failedTextures.length || status.superseded) throw new Error("Iki textures could not be loaded");
        model = loaded;
        for (const p of loaded.parameters) defaults.set(p.id, p.default);
        const motionModel = withIkiIdleLoop(
          loaded,
          mountOptions.config.features.idleMotion && !mountOptions.reducedMotion,
        );
        for (const clip of motionModel.loops?.[DEFAULT_LOOP] ?? []) {
          for (const curve of clip.curves) idleParams.add(curve.parameter);
        }
        motion = new IkiMotion(
          motionModel,
          (id) => next.getParameter(id),
          (id, value) => next.setParameter(id, value),
        );
        if (lastFrame) apply(lastFrame, 0);
        draw();
      } catch (error) {
        if (!disposed && !mountOptions.signal.aborted) await showSprites("model could not be loaded", error);
      }
    },
    update(frame, dtMs) {
      lastFrame = frame;
      if (fallback) return fallback.update(frame, dtMs);
      if (disposed || paused || !motion || !player) return;
      try {
        apply(frame, dtMs);
        draw();
      } catch (error) {
        void showSprites("model could not be drawn", error);
      }
    },
    resize(width, height, dpr) {
      lastSize = [width, height, dpr];
      if (fallback) return fallback.resize(width, height, dpr);
      size.width = Math.max(1, Math.round(width * dpr));
      size.height = Math.max(1, Math.round(height * dpr));
      if (!options) return;
      if (options.canvas.width !== size.width || options.canvas.height !== size.height) {
        options.canvas.width = size.width;
        options.canvas.height = size.height;
      }
      draw();
    },
    setPaused(value) {
      paused = value;
      fallback?.setPaused(value);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      fallback?.dispose();
      fallback = null;
      teardown();
    },
  };
}
