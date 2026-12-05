import assert from "node:assert/strict";
import test from "node:test";
import { blastPlan, newlyCompleted, type MapProgress } from "../src/graph-celebration";

const progress = (entries: [string, number, number][]): Map<string, MapProgress> =>
  new Map(entries.map(([id, resolved, total]) => [id, { resolved, total }]));

test("a map whose last ticket just closed is newly completed", () => {
  const before = progress([["a", 2, 3], ["b", 1, 4]]);
  const after = progress([["a", 3, 3], ["b", 2, 4]]);
  assert.deepEqual(newlyCompleted(before, after), ["a"]);
});

test("nothing to compare on the first render", () => {
  assert.deepEqual(newlyCompleted(null, progress([["a", 3, 3]])), []);
});

test("a map that was already complete, or first appears complete, isn't celebrated", () => {
  const before = progress([["a", 3, 3]]);
  const after = progress([["a", 3, 3], ["new", 2, 2]]);
  assert.deepEqual(newlyCompleted(before, after), []);
});

test("an empty map is never complete", () => {
  assert.deepEqual(newlyCompleted(progress([["a", 0, 1]]), progress([["a", 0, 0]])), []);
});

test("only a change from incomplete to complete counts, whatever the ticket count did", () => {
  assert.deepEqual(newlyCompleted(progress([["a", 3, 3]]), progress([["a", 4, 4]])), []);
  assert.deepEqual(newlyCompleted(progress([["a", 2, 3]]), progress([["a", 4, 4]])), ["a"]);
});

test("blasts grow with map size: a small pop, a big map's wave reaches far past its edge", () => {
  const small = blastPlan(4);
  const big = blastPlan(40);
  assert.ok(small.magnitude < 0.2 && big.magnitude === 1);
  assert.ok(big.waves[0]!.wave.reachPad > small.waves[0]!.wave.reachPad * 20);
  assert.ok(big.waves[0]!.wave.kick > small.waves[0]!.wave.kick * 4);
  assert.equal(small.shake, null);
  assert.equal(small.waves.length, 1);
  assert.ok(big.shake && big.waves.length === 2);
});

test("blast size eases off past 40 tickets instead of running away", () => {
  const xl = blastPlan(40).magnitude;
  const huge = blastPlan(1000).magnitude;
  assert.ok(blastPlan(120).magnitude > xl);
  assert.ok(huge <= 1.1);
  for (let n = 1; n < 300; n++) assert.ok(blastPlan(n + 1).magnitude >= blastPlan(n).magnitude);
});
