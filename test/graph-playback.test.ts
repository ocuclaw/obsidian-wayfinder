import assert from "node:assert/strict";
import test from "node:test";
import type { GraphData, GraphLink, GraphNode } from "../src/graph-model";
import { planPlayback, playbackFrame, type Pulse } from "../src/graph-playback";
import type { Ticket } from "../src/model";

function map(id: string): GraphNode {
  return { id, kind: "map", repo: "r", number: Number(id.slice(1)), mapId: null, ticket: null, map: null, closed: false };
}

function tkt(id: string, mapId: string, layer = 0, closed = false): GraphNode {
  const ticket = { layer } as Ticket;
  return { id, kind: "ticket", repo: "r", number: Number(id.slice(1)), mapId, ticket, map: null, closed };
}

function link(source: string, target: string, kind: GraphLink["kind"] = "block"): GraphLink {
  return { id: `${source}>${target}`, source, target, kind };
}

const ids = (graph: GraphData): string[] => graph.nodes.map((node) => node.id).sort();
const linkIds = (graph: GraphData): string[] => graph.links.map((l) => l.id).sort();

/** Play every step and collect the frames. */
function frames(prev: GraphData, next: GraphData, pulses = new Map<string, Pulse>()): GraphData[] {
  const steps = planPlayback(prev, next, pulses);
  const applied = new Set<string>();
  return steps.map((step) => {
    for (const key of step.keys) applied.add(key);
    return playbackFrame(prev, next, applied);
  });
}

test("new tickets arrive one at a time, blockers before what they block, each with its links", () => {
  const prev: GraphData = { nodes: [map("m1")], links: [] };
  const next: GraphData = {
    nodes: [map("m1"), tkt("t3", "m1", 1), tkt("t2", "m1", 0)],
    links: [link("m1", "t2", "root"), link("t2", "t3")],
  };
  const steps = planPlayback(prev, next, new Map());
  assert.deepEqual(steps.map((s) => s.entering), [["t2"], ["t3"]]);
  const [first, second] = frames(prev, next);
  assert.deepEqual(ids(first!), ["m1", "t2"]);
  assert.deepEqual(linkIds(first!), ["m1>t2"]);
  assert.deepEqual(ids(second!), ["m1", "t2", "t3"]);
  assert.deepEqual(linkIds(second!), linkIds(next));
});

test("a new map comes before its tickets", () => {
  const prev: GraphData = { nodes: [map("m1")], links: [] };
  const next: GraphData = {
    nodes: [map("m1"), map("m2"), tkt("t5", "m2")],
    links: [link("m2", "t5", "root")],
  };
  const steps = planPlayback(prev, next, new Map());
  assert.deepEqual(steps.map((s) => s.entering), [["m2"], ["t5"]]);
});

test("only pulsed nodes change; others keep their old data until the end", () => {
  const prev: GraphData = { nodes: [map("m1"), tkt("t1", "m1"), tkt("t2", "m1", 1)], links: [] };
  const t1Closed = tkt("t1", "m1", 0, true);
  const t2Restyled = tkt("t2", "m1", 1);
  const next: GraphData = { nodes: [map("m1"), t1Closed, t2Restyled], links: [] };
  const steps = planPlayback(prev, next, new Map([["t1", "changed" as Pulse]]));
  assert.equal(steps.length, 1);
  const frame = playbackFrame(prev, next, new Set(steps[0]!.keys));
  assert.equal(frame.nodes.find((n) => n.id === "t1"), t1Closed);
  assert.equal(frame.nodes.find((n) => n.id === "t2"), prev.nodes[2]);
});

test("claims play before updates, updates before closes, closes inner ring first", () => {
  const prev: GraphData = {
    nodes: [map("m1"), tkt("t1", "m1", 0), tkt("t2", "m1", 2), tkt("t3", "m1", 1), tkt("t4", "m1")],
    links: [],
  };
  const next: GraphData = {
    nodes: [map("m1"), tkt("t1", "m1", 0), tkt("t2", "m1", 2, true), tkt("t3", "m1", 1, true), tkt("t4", "m1")],
    links: [],
  };
  const pulses = new Map<string, Pulse>([["t2", "changed"], ["t3", "changed"], ["t1", "changed"], ["t4", "claimed"]]);
  const order = planPlayback(prev, next, pulses).map((s) => [...s.pulses.keys()][0]);
  assert.deepEqual(order, ["t4", "t1", "t3", "t2"]);
});

test("a rewired ticket swaps its old link for its new one in one step", () => {
  const prev: GraphData = {
    nodes: [map("m1"), tkt("t1", "m1"), tkt("t2", "m1")],
    links: [link("m1", "t1", "root"), link("m1", "t2", "root")],
  };
  const next: GraphData = {
    nodes: [map("m1"), tkt("t1", "m1"), tkt("t2", "m1", 1)],
    links: [link("m1", "t1", "root"), link("t1", "t2")],
  };
  const steps = planPlayback(prev, next, new Map());
  assert.equal(steps.length, 1);
  assert.deepEqual(linkIds(playbackFrame(prev, next, new Set())), ["m1>t1", "m1>t2"]);
  assert.deepEqual(linkIds(playbackFrame(prev, next, new Set(steps[0]!.keys))), ["m1>t1", "t1>t2"]);
});

test("removed tickets leave last, outer ring first, taking their links", () => {
  const prev: GraphData = {
    nodes: [map("m1"), tkt("t1", "m1", 0), tkt("t2", "m1", 1), tkt("t9", "m1")],
    links: [link("m1", "t1", "root"), link("t1", "t2")],
  };
  const next: GraphData = { nodes: [map("m1"), tkt("t9", "m1")], links: [] };
  const steps = planPlayback(prev, next, new Map([["t9", "changed" as Pulse]]));
  assert.deepEqual(steps.map((s) => s.keys[0]), ["change:t9", "remove:t2", "remove:t1"]);
  const all = frames(prev, next, new Map([["t9", "changed" as Pulse]]));
  assert.deepEqual(linkIds(all[1]!), ["m1>t1"]);
  assert.deepEqual(ids(all[2]!), ["m1", "t9"]);
});

test("the final frame has the synced graph's nodes and links", () => {
  const prev: GraphData = {
    nodes: [map("m1"), tkt("t1", "m1"), tkt("t2", "m1")],
    links: [link("m1", "t1", "root"), link("m1", "t2", "root")],
  };
  const next: GraphData = {
    nodes: [map("m1"), map("m2"), tkt("t1", "m1", 0, true), tkt("t3", "m1", 1), tkt("t4", "m2")],
    links: [link("m1", "t1", "root"), link("t1", "t3"), link("m2", "t4", "root")],
  };
  const last = frames(prev, next, new Map([["t1", "changed" as Pulse]])).at(-1)!;
  assert.deepEqual(ids(last), ids(next));
  assert.deepEqual(linkIds(last), linkIds(next));
});
