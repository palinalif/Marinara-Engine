// The native Iki runtime already drives blink/head/breath. An exported model without an
// authored Idle loop should also have gentle supported body motion, composed by IkiMotion
// beneath authored gestures and expressions, not a second animation or timer.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import {
  ikiReleasedMouthParameters,
  withIkiIdleLoop,
} from "../../../packages/client/src/features/avatars/renderers/iki/iki-idle.ts";

const requireClient = createRequire(new URL("../../../packages/client/package.json", import.meta.url));
const { IkiMotion, ParameterStore } = requireClient("@ikijs/engine");
type Model = Parameters<typeof withIkiIdleLoop>[0];
type Clip = NonNullable<Model["motions"]>[string][number];

const parameter = (id: string, min: number, max: number, rest = 0) => ({ id, min, max, default: rest });
const bodyX = "ParamBodyAngleX";
const bodyY = "ParamBodyAngleY";
const bodyZ = "ParamBodyAngleZ";
const tail = "ParamDetail_TailSway";
const loopClip = (id: string, value: number): Clip => ({
  description: "An authored pose",
  duration: 2,
  fadeIn: 0.1,
  fadeOut: 0.2,
  curves: [
    {
      parameter: id,
      keys: [
        [0, value],
        [2, value],
      ],
    },
  ],
});
const model: Model = {
  version: 1,
  name: "Idle regression",
  canvas: { width: 32, height: 32 },
  parts: [],
  parameters: [
    parameter(bodyX, -30, 30),
    parameter(bodyY, -0.3, 0.4, 0.1),
    parameter(bodyZ, -10, 10, 1),
    parameter("ParamStance", -1, 1),
    parameter(tail, -1, 1),
    parameter("ParamBreath", 0, 1),
    parameter("ParamMouthOpenY", 0, 1),
    parameter("ParamUnrelated", -1, 1),
  ],
  motions: {
    Rehearsal: [loopClip(bodyZ, -8)],
    Wave: [{ ...loopClip(bodyZ, 9), duration: 2, fadeIn: 0, fadeOut: 0.2 }],
  },
  expressions: [
    {
      id: "Tilt",
      description: "Authored expression",
      fadeIn: 0,
      fadeOut: 0.1,
      parameters: [{ parameter: bodyZ, blend: "overwrite", value: -7 }],
    },
  ],
};

const prepared = withIkiIdleLoop(model, true);
assert.notEqual(prepared, model, "fallback is only an in-memory motion model");
assert.equal(model.loops, undefined, "the on-disk model is not modified");
assert.equal(prepared.motions, model.motions, "one-shots are left as authored");
const idle = prepared.loops?.Idle?.[0];
assert.ok(idle, "a loopless body rig gets an idle loop");
assert.deepEqual(
  new Set(idle.curves.map((curve) => curve.parameter)),
  new Set([bodyX, bodyY, bodyZ, "ParamStance", tail]),
  "only known, declared body and tail controls are driven; breath, mouth, arbitrary controls remain native",
);
for (const curve of idle.curves) {
  const param = model.parameters.find((p) => p.id === curve.parameter)!;
  assert.deepEqual(curve.keys[0], [0, param.default], "idle starts at its authored rest");
  assert.deepEqual(curve.keys.at(-1), [idle.duration, param.default], "idle has a seamless rest-to-rest seam");
  assert.ok(
    curve.keys.every(([, value]) => value >= param.min && value <= param.max),
    "keys remain inside bounds",
  );
  assert.ok(
    curve.keys.some(([, value]) => value !== param.default),
    "supported controls actually move",
  );
}

const authored: Model = { ...model, loops: { Idle: [loopClip(bodyZ, 3)] } };
assert.equal(withIkiIdleLoop(authored, true), authored, "native authored Idle is not replaced");
const lowerCase: Model = { ...model, loops: { idle: [loopClip(bodyZ, 3)], Dance: [loopClip(bodyZ, 8)] } };
const alias = withIkiIdleLoop(lowerCase, true);
assert.equal(alias.loops?.Idle, lowerCase.loops?.idle, "explicit lower-case Idle is recognized");
assert.equal(alias.loops?.Dance, lowerCase.loops?.Dance, "other loop groups remain available");
const conventional: Model = {
  ...model,
  loops: { Dance: [loopClip(bodyZ, 8)], Idle_Quiet: [loopClip(bodyZ, 4)] },
};
assert.equal(
  withIkiIdleLoop(conventional, true).loops?.Idle,
  conventional.loops?.Idle_Quiet,
  "an explicitly named Idle variant in authored loop groups takes precedence over fallback",
);
const dancing: Model = { ...model, loops: { Dance: [loopClip(bodyZ, 8)] } };
assert.notEqual(withIkiIdleLoop(dancing, true).loops?.Idle, dancing.loops?.Dance, "arbitrary choreography is not idle");
const tiny: Model = { ...model, parameters: [parameter("ParamMouthOpenY", 0, 1)] };
assert.equal(withIkiIdleLoop(tiny, true), tiny, "a model lacking body controls retains SDK idle only");
const still = withIkiIdleLoop(authored, false);
assert.equal(still.loops, undefined, "do not even advance authored loops in reduced/disabled idle mode");
assert.equal(still.motions, model.motions, "the idle toggle does not rewrite the authored data");
const physics: Model = {
  ...model,
  physics: [
    {
      id: "driver",
      input: { parameter: bodyX, weight: 1, mode: "lag" },
      output: { parameter: tail, scale: 1 },
      mass: 1,
      stiffness: 1,
      damping: 1,
    },
  ],
};
assert.ok(
  withIkiIdleLoop(physics, true).loops?.Idle?.[0]?.curves.every((curve) => curve.parameter !== tail),
  "fallback does not compete with a physics output",
);

function runtime(m: Model) {
  const store = new ParameterStore(m.parameters);
  const player = new IkiMotion(
    m,
    (id: string) => store.get(id),
    (id: string, value: number) => store.set(id, value),
  );
  let time = 0;
  player.update(time);
  return {
    store,
    player,
    step(ms: number) {
      // Match actual stage cadence instead of skipping a time that the SDK caps.
      for (let i = 0; i < ms; i += 25) player.update((time += 25));
    },
  };
}
const first = runtime(prepared);
const second = runtime(prepared);
assert.equal(first.player.activeLoop(), "Idle");
assert.equal(first.store.get(bodyZ), 1, "the first frame starts from the neutral authored value");
const values = [];
for (let i = 0; i < 12; i++) {
  first.step(1000);
  values.push(first.store.get(bodyZ));
}
assert.ok(Math.max(...values) - Math.min(...values) > 1, "body sway is visible over the loop");
assert.equal(first.player.activeMotion(), null, "ambient idle is not a repeated one-shot");
assert.equal(second.store.get(bodyZ), 1, "each avatar has its own idle clock; paused/unstepped avatars hold");
first.player.playExpression("Tilt");
first.step(1000);
assert.equal(first.store.get(bodyZ), -7, "the exact authored expression wins over the idle");
first.player.stopExpression();
first.step(1000);
assert.notEqual(first.store.get(bodyZ), -7, "body motion resumes when expression releases");
first.player.playMotion("Wave", 0);
first.step(500);
assert.equal(first.store.get(bodyZ), 9, "an explicit one-shot wins over the idle");
first.step(2500);
assert.equal(first.player.activeMotion(), null, "one-shot really finished");
assert.ok(first.store.get(bodyZ) !== 9, "idle resumes after the one-shot");
const rest = runtime(still);
rest.step(12000);
assert.equal(rest.store.get(bodyZ), 1, "idle disabled: authored body stays at default");

const mouthOpen = "ParamMouthOpenY";
const mouthWidth = "ParamMouthWidth";
const audioModel: Model = {
  ...model,
  motions: { ...model.motions, Singing: [loopClip(mouthOpen, 0.2)] },
};
assert.deepEqual(
  ikiReleasedMouthParameters(audioModel, new Set([mouthOpen]), new Set(), { group: "Wave", index: 0 }),
  [mouthOpen, mouthWidth],
  "speech ending during a gesture releases the mouth instead of retaining its last viseme; the pending face is not playing",
);
assert.deepEqual(
  ikiReleasedMouthParameters(audioModel, new Set(), new Set(), { group: "Singing", index: 0 }),
  [mouthWidth],
  "an authored one-shot mouth remains owned by that clip",
);
assert.deepEqual(
  ikiReleasedMouthParameters(audioModel, new Set([mouthWidth]), new Set([mouthOpen]), null),
  [],
  "authored idle and current expression mouths reclaim their controls when speech stops",
);
console.log("Iki idle motion regression passed");
