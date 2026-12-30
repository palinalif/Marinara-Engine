import type { AvatarFrameInput, IkiAvatarData } from "@marinara-engine/shared";

function named(names: readonly string[], desired: string | null | undefined): string | null {
  if (!desired) return null;
  return (
    names.find((name) => name === desired) ?? names.find((name) => name.toLowerCase() === desired.toLowerCase()) ?? null
  );
}

export function resolveIkiExpression(data: IkiAvatarData, frame: AvatarFrameInput): string | null {
  const names = data.expressionNames ?? [];
  return (
    named(names, frame.label) ??
    named(names, frame.feeling) ??
    named(names, data.expressionMap[frame.emotion]?.target) ??
    named(names, data.expressionMap.neutral?.target)
  );
}

export function resolveIkiMotion(data: IkiAvatarData, frame: AvatarFrameInput): string | null {
  return named(data.motionNames ?? [], frame.motion?.name ?? frame.label);
}

export function ikiMouthWidth(viseme: AvatarFrameInput["viseme"]): number {
  return viseme === "ou" || viseme === "oh" ? -0.65 : viseme === "ih" || viseme === "ee" ? 0.65 : 0;
}
