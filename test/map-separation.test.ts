import assert from "node:assert/strict";
import test from "node:test";
import { forceLink, forceManyBody, forceSimulation, forceX, forceY } from "d3-force";
import { mapSeparation, type SeparationNode } from "../src/map-separation";

interface N extends SeparationNode {
  id: string;
  map: string | null;
  hub: boolean;
}

const membership = (n: N) => (n.map === null ? null : { map: n.map, hub: n.hub });

function cluster(map: string, cx: number, cy: number, tickets: number, radius: number): N[] {
  radii.set(map, radius + 24);
  const nodes: N[] = [{ id: map, map, hub: true, x: cx, y: cy, vx: 0, vy: 0 }];
  for (let i = 0; i < tickets; i++) {
    const a = (i / tickets) * Math.PI * 2;
    nodes.push({ id: `${map}-${i}`, map, hub: false, x: cx + Math.cos(a) * radius, y: cy + Math.sin(a) * radius, vx: 0, vy: 0 });
  }
  return nodes;
}

// Disc radius = the cluster's ticket radius (tests build clusters as rings).
const radii = new Map<string, number>();
const discRadius = (hub: N): number => radii.get(hub.map!) ?? 0;

function apply(nodes: N[], alpha = 1): void {
  const force = mapSeparation<N>(membership, discRadius);
  force.initialize(nodes);
  force(alpha);
}

test("overlapping maps' hubs are pushed apart; tickets are left to follow", () => {
  const big = cluster("big", 0, 0, 30, 300);
  const small = cluster("small", 100, 0, 3, 60);
  apply([...big, ...small]);
  assert.ok((small[0]!.vx ?? 0) > 0, "small hub moves away (+x)");
  assert.ok((big[0]!.vx ?? 0) < 0, "big hub moves away (-x)");
  for (const n of [...big.slice(1), ...small.slice(1)]) assert.equal(n.vx, 0);
});

test("the heavier map moves less", () => {
  const big = cluster("big", 0, 0, 30, 300);
  const small = cluster("small", 100, 0, 3, 60);
  apply([...big, ...small]);
  assert.ok(Math.abs(small[0]!.vx!) > Math.abs(big[0]!.vx!) * 5);
});

test("maps that already clear each other are left alone", () => {
  const a = cluster("a", 0, 0, 5, 100);
  const b = cluster("b", 1000, 0, 5, 100);
  apply([...a, ...b]);
  for (const n of [...a, ...b]) assert.equal(n.vx, 0);
});

test("a loose (orphan) node inside a map's disc is pushed out", () => {
  const big = cluster("big", 0, 0, 10, 200);
  const orphan: N = { id: "o", map: null, hub: false, x: 50, y: 0, vx: 0, vy: 0 };
  apply([...big, orphan]);
  assert.ok((orphan.vx ?? 0) > 0);
});

test("a pinned map hub holds still and the other map takes the whole push", () => {
  const big = cluster("big", 0, 0, 30, 300);
  big[0]!.fx = 0;
  big[0]!.fy = 0;
  const small = cluster("small", 100, 0, 3, 60);
  apply([...big, ...small]);
  for (const n of big) assert.equal(n.vx, 0);
  assert.ok((small[0]!.vx ?? 0) > 0);
});

// The layout bug this force exists for: hubs are held near the origin and charge
// only reaches 450 units, so small maps' hubs settled inside a huge map's tickets.
// Mirrors graph.ts: maps seeded on a circle, tickets seeded at their hub and chained
// blocker → blocked, a radial pull to a ring per dependency layer, hub-only gravity.
function layeredMap(map: string, count: number, cx: number, cy: number, rand: () => number) {
  const width = Math.max(2, Math.round(Math.sqrt(count) * 1.2));
  const nodes: (N & { layer: number })[] = [{ id: map, map, hub: true, x: cx, y: cy, vx: 0, vy: 0, layer: -1 }];
  const links: { source: string; target: string }[] = [];
  for (let i = 0; i < count; i++) {
    const layer = Math.floor(i / width);
    const id = `${map}-${i}`;
    nodes.push({ id, map, hub: false, x: cx + (rand() - 0.5) * 40, y: cy + (rand() - 0.5) * 40, vx: 0, vy: 0, layer });
    if (layer === 0) links.push({ source: map, target: id });
    else links.push({ source: `${map}-${(layer - 1) * width + Math.floor(rand() * width)}`, target: id });
  }
  return { nodes, links };
}

function settle(separate: boolean): { gap: number; smallSpread: number } {
  let seed = 7;
  const rand = (): number => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const maps = [
    layeredMap("big", 120, -260, 0, rand),
    layeredMap("s1", 7, 130, 225, rand),
    layeredMap("s2", 5, 130, -225, rand),
  ];
  const nodes = maps.flatMap((m) => m.nodes);
  const links = maps.flatMap((m) => m.links);
  const hubOf = new Map(nodes.filter((n) => n.hub).map((n) => [n.map, n]));
  const radial = (alpha: number): void => {
    for (const n of nodes) {
      if (n.hub) continue;
      const hub = hubOf.get(n.map)!;
      const dx = n.x! - hub.x!, dy = n.y! - hub.y!, d = Math.hypot(dx, dy) || 1;
      const pull = (110 + n.layer * 85 - d) * 0.12 * alpha;
      n.vx! += (dx / d) * pull;
      n.vy! += (dy / d) * pull;
    }
  };
  const sim = forceSimulation(nodes)
    .stop()
    .force("link", forceLink<N, { source: string; target: string }>(links).id((n) => n.id).distance(65))
    .force("radial", radial)
    .force("charge", forceManyBody<N>().strength(-340).distanceMax(450))
    .force("x", forceX<N>(0).strength((n) => (n.hub ? 0.16 : 0)))
    .force("y", forceY<N>(0).strength((n) => (n.hub ? 0.16 : 0)));
  const layerRadius = (hub: N): number =>
    110 + Math.max(...nodes.filter((n) => n.map === hub.map && !n.hub).map((n) => n.layer)) * 85 + 60;
  if (separate) sim.force("separate", mapSeparation<N>(membership, layerRadius));
  for (let i = 0; i < 400; i++) sim.tick();
  const big = maps[0]!.nodes;
  const hub = big[0]!;
  const extent = Math.max(...big.map((n) => Math.hypot(n.x! - hub.x!, n.y! - hub.y!)));
  const gaps = maps.slice(1).map((m) => Math.hypot(m.nodes[0]!.x! - hub.x!, m.nodes[0]!.y! - hub.y!) - extent);
  const spread = (m: { nodes: N[] }): number =>
    Math.max(...m.nodes.map((n) => Math.hypot(n.x! - m.nodes[0]!.x!, n.y! - m.nodes[0]!.y!)));
  return { gap: Math.min(...gaps), smallSpread: Math.max(...maps.slice(1).map(spread)) };
}

test("without separation a small map's hub sinks inside a huge map (the bug)", () => {
  assert.ok(settle(false).gap < 0);
});

test("with separation the small maps settle outside the huge map without stretching", () => {
  const without = settle(false);
  const withIt = settle(true);
  assert.ok(withIt.gap > 0);
  assert.ok(withIt.smallSpread < without.smallSpread * 1.2, "small maps keep their own shape");
});

test("a disc offset from its hub separates by where its tickets are, not where the hub is", () => {
  // Hubs 300 apart; both maps fan out towards each other, so their offset discs overlap.
  const a: N = { id: "a", map: "a", hub: true, x: 0, y: 0, vx: 0, vy: 0 };
  const b: N = { id: "b", map: "b", hub: true, x: 300, y: 0, vx: 0, vy: 0 };
  const offsets = new Map([["a", 100], ["b", -100]]);
  const run = (disc: (hub: N) => number | { r: number; dx: number; dy: number }): number => {
    const nodes = [{ ...a }, { ...b }];
    const force = mapSeparation<N>(membership, disc);
    force.initialize(nodes);
    force(1);
    return (nodes[1]!.vx ?? 0) - (nodes[0]!.vx ?? 0);
  };
  assert.equal(run(() => 100), 0, "centred discs 300 apart with r=100 don't touch");
  assert.ok(run((hub) => ({ r: 100, dx: offsets.get(hub.id)!, dy: 0 })) > 0, "offset discs overlap and push apart");
});
