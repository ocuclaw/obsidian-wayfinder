import assert from "node:assert/strict";
import test from "node:test";
import { packCircles, type Circle } from "../src/map-packing";

const GAP = 30;

function circles(spots: Map<string, { x: number; y: number }>, radii: Record<string, number>): (Circle & { id: string })[] {
  return [...spots].map(([id, p]) => ({ id, ...p, r: radii[id]! }));
}

function assertNoOverlap(all: Circle[]): void {
  for (let i = 0; i < all.length; i++) {
    for (let j = i + 1; j < all.length; j++) {
      const a = all[i]!;
      const b = all[j]!;
      assert.ok(Math.hypot(a.x - b.x, a.y - b.y) >= a.r + b.r + GAP - 1e-3, `circles ${i} and ${j} overlap`);
    }
  }
}

test("the largest map goes in the middle and nothing overlaps", () => {
  const radii = { big: 400, mid: 200, a: 80, b: 60, c: 120, d: 50 };
  const spots = packCircles([], Object.entries(radii).map(([id, r]) => ({ id, r })), GAP);
  assert.deepEqual(spots.get("big"), { x: 0, y: 0 });
  assertNoOverlap(circles(spots, radii));
});

test("space follows size: small maps sit closer to the big one than a large map does", () => {
  const radii = { big: 400, large: 300, small: 50 };
  const spots = packCircles([], Object.entries(radii).map(([id, r]) => ({ id, r })), GAP);
  const dist = (id: string): number => Math.hypot(spots.get(id)!.x, spots.get(id)!.y);
  assert.ok(Math.abs(dist("large") - (400 + 300 + GAP)) < 1e-6, "large touches big");
  assert.ok(dist("small") < dist("large"), "small packs in closer");
});

test("packing is compact: every map touches the arrangement", () => {
  const radii: Record<string, number> = {};
  for (let i = 0; i < 10; i++) radii[`m${i}`] = 60 + ((i * 37) % 250);
  const spots = packCircles([], Object.entries(radii).map(([id, r]) => ({ id, r })), GAP);
  const all = circles(spots, radii);
  assertNoOverlap(all);
  for (const c of all) {
    if (all.length === 1) break;
    const nearest = Math.min(...all.filter((o) => o !== c).map((o) => Math.hypot(o.x - c.x, o.y - c.y) - o.r - c.r));
    assert.ok(nearest < GAP + 1, `${c.id} is floating ${nearest} away`);
  }
});

test("new maps pack around fixed ones without moving them or overlapping", () => {
  const fixed: Circle[] = [{ x: 500, y: 200, r: 250 }, { x: -100, y: 0, r: 150 }];
  const spots = packCircles(fixed, [{ id: "n1", r: 100 }, { id: "n2", r: 70 }], GAP);
  assertNoOverlap([...fixed, ...circles(spots, { n1: 100, n2: 70 })]);
});
