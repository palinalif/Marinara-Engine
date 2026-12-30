import { DEFAULT_LOOP, StandardParameter, type IkiModel, type IkiMotionCurve } from "@ikijs/format";

// Iki's own procedural idle already handles breath, gaze, blink, head and declared arm controls.
// Models that rely on their body and stance controls (rather than the SDK's standard arms)
// otherwise stand rigidly. Add only supported ambient controls as a lowest-priority loop.
// Standard body angles are in degrees; the two named optional controls are normalized rig axes.
const PERIOD = 12;
const BODY_IDLE = [
  {
    id: StandardParameter.BodyAngleX,
    cap: 5.5,
    points: [
      [0, 0],
      [2.8, 0.82],
      [6, -0.62],
      [9.2, 0.42],
      [PERIOD, 0],
    ],
  },
  {
    id: StandardParameter.BodyAngleY,
    cap: 2.5,
    points: [
      [0, 0],
      [1.6, 0.25],
      [4.5, -0.7],
      [7.6, 0.48],
      [9.5, -0.25],
      [PERIOD, 0],
    ],
  },
  {
    id: StandardParameter.BodyAngleZ,
    cap: 4,
    points: [
      [0, 0],
      [3.2, 0.85],
      [7.2, -0.75],
      [10, 0.25],
      [PERIOD, 0],
    ],
  },
  {
    id: "ParamStance",
    cap: 0.22,
    points: [
      [0, 0],
      [3.8, 0.8],
      [7.8, -1],
      [10.6, 0.25],
      [PERIOD, 0],
    ],
  },
  {
    id: "ParamDetail_TailSway",
    cap: 0.25,
    points: [
      [0, 0],
      [1.5, 0.8],
      [3.5, -1],
      [5.4, 0.85],
      [7, -0.6],
      [9, 0.85],
      [10.8, -0.5],
      [PERIOD, 0],
    ],
  },
] as const;

/**
 * The SDK layers Idle -> one-shots -> named expressions -> physics. Give it an authored
 * Idle loop if present, or a gentle rest-to-rest fallback, without touching the stored model.
 * A rehearsal or another ordinary one-shot is never treated as idle.
 */
export function withIkiIdleLoop(model: IkiModel, enabled: boolean): IkiModel {
  if (!enabled) return model.loops ? { ...model, loops: undefined } : model;
  const loops = model.loops ?? {};
  if (loops[DEFAULT_LOOP]?.length) return model;

  // Keep a model author's explicit resting loop, including a conventional named idle variant.
  // Only inspect loops: a similarly named one-shot is never implicitly replayed.
  const names = Object.keys(loops);
  const restingName =
    names.find((name) => ["idle", "rest", "neutral"].includes(name.toLowerCase())) ??
    names.find((name) => /^idle[_ -]/i.test(name));
  if (restingName) return { ...model, loops: { ...loops, [DEFAULT_LOOP]: loops[restingName]! } };

  const physicsOutputs = new Set([
    ...(model.physics ?? []).map((rig) => rig.output.parameter),
    ...(model.physicsChains ?? []).flatMap((chain) => chain.segments.map((segment) => segment.output.parameter)),
  ]);
  const curves: IkiMotionCurve[] = [];
  for (const { id, cap, points } of BODY_IDLE) {
    if (physicsOutputs.has(id)) continue;
    const param = model.parameters.find((parameter) => parameter.id === id);
    if (!param || param.max <= param.min) continue;
    const rest = Math.max(param.min, Math.min(param.max, param.default));
    const amplitude = Math.min(cap, (param.max - param.min) * 0.22);
    const keys: IkiMotionCurve["keys"] = points.map(([time, gain]) => [
      time,
      Math.max(param.min, Math.min(param.max, rest + gain * amplitude)),
    ]);
    if (keys.some(([, value]) => value !== rest)) curves.push({ parameter: id, keys, interpolation: "smooth" });
  }
  if (!curves.length) return model;
  return {
    ...model,
    loops: {
      ...model.loops,
      [DEFAULT_LOOP]: [{ description: "Gentle weight shift and sway", duration: PERIOD, curves }],
    },
  };
}

/** After host speech stops, only reset viseme controls the active SDK layers don't own. */
export function ikiReleasedMouthParameters(
  model: IkiModel,
  expressionParams: ReadonlySet<string>,
  idleParams: ReadonlySet<string>,
  activeMotion: { group: string; index: number } | null,
): string[] {
  const clipParams = activeMotion
    ? new Set(model.motions?.[activeMotion.group]?.[activeMotion.index]?.curves.map((curve) => curve.parameter))
    : expressionParams;
  return [StandardParameter.MouthOpen, StandardParameter.MouthWidth].filter(
    (id) => !idleParams.has(id) && !clipParams.has(id),
  );
}
