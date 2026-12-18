import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const panel = readFileSync(new URL("../after-effects/AfterEffectsMCP.jsx", import.meta.url), "utf8");

// Exercise the actual panel helpers without booting ScriptUI or a live project.
function panelFunctions(names: string[], entry: string, dependencies: Record<string, unknown>) {
  const source = names.map((name) => {
    const start = panel.indexOf(`  function ${name}(`);
    assert.notEqual(start, -1, `Missing panel function ${name}`);
    const end = panel.indexOf("\n  function ", start + 1);
    return panel.slice(start, end === -1 ? undefined : end);
  }).join("\n");
  return new Function(...Object.keys(dependencies), `${source}\nreturn ${entry};`)(...Object.values(dependencies));
}

function inspectionFixture() {
  let parameterReads = 0;
  const layers = Array.from({ length: 25 }, (_, i) => ({
    index: i + 1,
    name: `Square ${i + 1}`,
    property: () => ({
      numProperties: 1,
      property: () => ({ name: "Slider Control", matchName: "ADBE Slider Control", enabled: true })
    })
  }));
  const list = panelFunctions(["listEffects", "inspectLayerEffects"], "listEffects", {
    findComposition: () => ({ name: "Scratch", id: 42 }),
    findLayer: (_comp: unknown, index: number) => {
      if (!layers[index - 1]) throw new Error("Missing layer");
      return layers[index - 1];
    },
    effectPropertyInfo: (_effect: unknown, _path: unknown, output: unknown[]) => {
      parameterReads++;
      output.push({ name: "Slider", path: ["ADBE Slider Control-0001"], value: 0 });
    }
  });
  return { list, parameterReads: () => parameterReads };
}

test("batch effect inspection reads 25 layers without repeating parameter trees", () => {
  const fixture = inspectionFixture();
  const result = fixture.list({ compositionName: "Scratch", layerIndices: Array.from({ length: 25 }, (_, i) => i + 1) });
  assert.equal(result.compositionId, 42);
  assert.equal(result.layerCount, 25);
  assert.equal(result.layers[24].layerName, "Square 25");
  assert.equal(result.layers[24].effects[0].matchName, "ADBE Slider Control");
  assert.equal(result.layers[24].effects[0].enabled, true);
  assert.equal("parameters" in result.layers[0].effects[0], false);
  assert.equal(fixture.parameterReads(), 0);
});

test("single-layer effect reads preserve parameters and batch reads can opt in", () => {
  const fixture = inspectionFixture();
  const single = fixture.list({ compositionName: "Scratch", layerIndex: 1 });
  assert.equal(single.layerIndex, 1);
  assert.equal(single.effects[0].parameters[0].name, "Slider");
  const batch = fixture.list({ compositionName: "Scratch", layerIndices: [1, 2], includeParameters: true });
  assert.equal(batch.layers[1].effects[0].parameters[0].value, 0);
  assert.equal(fixture.parameterReads(), 3);
});

test("effect inspection rejects ambiguous selectors, duplicates, and oversized lists", () => {
  const { list } = inspectionFixture();
  assert.throws(() => list({ layerIndex: 1, layerIndices: [1] }), /exactly one/);
  assert.throws(() => list({}), /exactly one/);
  assert.throws(() => list({ layerIndices: [1, 1] }), /duplicate/);
  assert.throws(() => list({ layerIndices: [] }), /between 1 and 200/);
  assert.throws(() => list({ layerIndices: Array(201).fill(1) }), /between 1 and 200/);
  assert.throws(() => list({ layerIndices: [1.5] }), /positive integers/);
});

test("multi-instance removal reacquires effect references after each indexed-group mutation", () => {
  const effects = ["Target", "Keep", "Target", "Target"];
  let generation = 0;
  const removedIndices: number[] = [];
  const layer = {
    name: "Square",
    property: () => ({
      numProperties: effects.length,
      property: (index: number) => {
        const referenceGeneration = generation;
        return {
          matchName: effects[index - 1],
          remove: () => {
            if (referenceGeneration !== generation) throw new Error("Invalidated Property reference");
            effects.splice(index - 1, 1);
            removedIndices.push(index);
            generation++;
          }
        };
      }
    })
  };
  const remove = panelFunctions(["removeEffectsByMatchName"], "removeEffectsByMatchName", {});
  assert.throws(() => remove(layer, "Target", 2), /expected 2/);
  assert.equal(generation, 0, "Count mismatch must not remove anything");
  assert.deepEqual(remove(layer, "Target", 3), { removedCount: 3, effectMatchName: "Target" });
  assert.deepEqual(removedIndices, [4, 3, 1]);
  assert.deepEqual(effects, ["Keep"]);
});

function expressionFixture(existingEffect = true, canSetExpression = true) {
  class MockProperty {
    name = "Slider";
    canSetExpression = canSetExpression;
    expression = "";
    expressionError = "";
    get expressionEnabled() { return this.expression.length > 0; }
  }
  const parameter = new MockProperty();
  const createEffect = () => ({
    matchName: "ADBE Slider Control",
    name: "Slider Control",
    property: (name: string) => name === "Slider" || name === "ADBE Slider Control-0001" ? parameter : null
  });
  const effects = existingEffect ? [createEffect()] : [];
  const parade = {
    matchName: "ADBE Effect Parade",
    get numProperties() { return effects.length; },
    property: (key: string | number) => typeof key === "number" ? effects[key - 1] : effects.find((effect) => effect.name === key || effect.matchName === key)
  };
  const layer = { index: 1, name: "Square", locked: false, property: (name: string) => name === "Effects" || name === "ADBE Effect Parade" ? parade : null };
  const comp = { name: "Scratch", id: 42 };
  let undoGroups = 0;
  const edit = panelFunctions([
    "editLayers", "validateBatchExpressionTarget", "validateExpressionTarget", "resolvePropertyPath", "setExpressionOnLayer"
  ], "editLayers", {
    Property: MockProperty,
    requireSavedProject: () => {},
    findCompositionById: () => comp,
    findLayer: () => layer,
    currentLayerIndex: () => 1,
    withUndoGroup: (_name: string, callback: () => unknown) => { undoGroups++; return callback(); },
    applyEffectToLayer: () => { effects.push(createEffect()); return { effectName: "Slider Control" }; }
  });
  return {
    run: (operations: unknown[]) => edit({ compositionName: "Scratch", expectedCompositionId: 42, targets: [{ layerIndex: 1, expectedLayerName: "Square" }], operations }),
    undoGroups: () => undoGroups,
    parameter
  };
}

test("batch rejects an expression on an earlier-removed effect before any Undo group or mutation", () => {
  const fixture = expressionFixture();
  assert.throws(() => fixture.run([
    { type: "removeEffect", effectMatchName: "ADBE Slider Control", expectedCountPerLayer: 1 },
    { type: "setExpression", property: "Effects/Slider Control/Slider", expression: "time" }
  ]), /earlier-removed/);
  assert.equal(fixture.undoGroups(), 0);
  assert.equal(fixture.parameter.expression, "");
});

test("batch rejects properties that cannot accept expressions before any mutation", () => {
  const fixture = expressionFixture(true, false);
  assert.throws(() => fixture.run([
    { type: "setExpression", property: "Effects/Slider Control/Slider", expression: "time" }
  ]), /does not allow an expression/);
  assert.equal(fixture.undoGroups(), 0);
});

test("apply then expression uses exact match-name paths in one batch Undo group", () => {
  const fixture = expressionFixture(false);
  const result = fixture.run([
    { type: "applyEffect", effectMatchName: "ADBE Slider Control" },
    { type: "setExpression", property: "ADBE Effect Parade/ADBE Slider Control/ADBE Slider Control-0001", expression: "time * 2" }
  ]);
  assert.equal(fixture.undoGroups(), 1);
  assert.equal(result.completedOperationCount, 2);
  assert.equal(fixture.parameter.expression, "time * 2");
  assert.equal(result.layers[0].operations[1].result.expressionEnabled, true);
});

test("batch rejects expression paths made ambiguous by an earlier apply operation", () => {
  const fixture = expressionFixture();
  assert.throws(() => fixture.run([
    { type: "applyEffect", effectMatchName: "ADBE Slider Control" },
    { type: "setExpression", property: "Effects/Slider Control/Slider", expression: "time" }
  ]), /ambiguous/);
  assert.equal(fixture.undoGroups(), 0);
});
