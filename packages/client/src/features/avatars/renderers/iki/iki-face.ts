import type { AvatarFrameInput, IkiAvatarData } from "@marinara-engine/shared";

function named(names: readonly string[], desired: string | null | undefined): string | null {
  if (!desired) return null;
  return (
    names.find((name) => name === desired) ?? names.find((name) => name.toLowerCase() === desired.toLowerCase()) ?? null
  );
}

function faceFromLabel(data: IkiAvatarData, label: string | null | undefined): string | null {
  const expressions = data.expressionNames ?? [];
  const direct = named(expressions, label);
  if (direct) return direct;
  // The Kanadeus scene naming convention links the exact expression to its motion.
  // Only recognize this alias if the model actually contains that motion and expression.
  const motion = named(data.motionNames ?? [], label);
  return motion && /^scene_/iu.test(motion) ? named(expressions, motion.slice(6)) : null;
}

export function resolveIkiExpression(data: IkiAvatarData, frame: AvatarFrameInput): string | null {
  const names = data.expressionNames ?? [];
  return (
    faceFromLabel(data, frame.label) ??
    named(names, frame.feeling) ??
    named(names, data.expressionMap[frame.emotion]?.target) ??
    named(names, data.expressionMap.neutral?.target)
  );
}

export function resolveIkiMotion(data: IkiAvatarData, frame: AvatarFrameInput): string | null {
  const motions = data.motionNames ?? [];
  // Preview commands remain exact. Stream classifier fluctuations alone select facial poses, not long one-shots.
  if (frame.motion) return named(motions, frame.motion.name);
  if (!frame.label || /^(?:idle|rest|neutral)(?:$|[ _.-])/iu.test(frame.label)) return null;
  const directMotion = named(motions, frame.label);
  if (directMotion) return directMotion;
  const face =
    faceFromLabel(data, frame.label) ??
    (frame.emotion !== "neutral" ? named(data.expressionNames ?? [], data.expressionMap[frame.emotion]?.target) : null);
  if (!face || /^(?:idle|rest|neutral)(?:$|[ _.-])/iu.test(face)) return null;
  return named(motions, face) ?? named(motions, `Scene_${face}`);
}

export function ikiMouthWidth(viseme: AvatarFrameInput["viseme"]): number {
  return viseme === "ou" || viseme === "oh" ? -0.65 : viseme === "ih" || viseme === "ee" ? 0.65 : 0;
}
