import assert from "node:assert/strict";
import test from "node:test";
import { buildGraph, structureKey, topologyKey } from "../src/graph-model";
import type { MapTree, RawIssue, Ticket } from "../src/model";

const REPO = "owner/repo";

function issue(number: number, state: "open" | "closed" = "open"): RawIssue {
  return {
    number,
    title: `Issue ${number}`,
    state,
    body: null,
    labels: [],
    assignees: [],
    html_url: `https://github.test/issues/${number}`,
    updated_at: "2026-07-20T00:00:00Z",
  };
}

function ticket(
  number: number,
  blockedBy: number[] = [],
  options: { state?: "open" | "closed"; layer?: number; repo?: string } = {},
): Ticket {
  return {
    repo: options.repo ?? REPO,
    issue: issue(number, options.state),
    type: "task",
    mode: "either",
    parent: 1,
    blockers: blockedBy.map((n) => ({ number: n })),
    blockedBy,
    openBlockers: [],
    unverified: false,
    frontier: false,
    downstreamImpact: 0,
    layer: options.layer ?? 0,
  };
}

function map(number: number, tickets: Ticket[], repo = REPO): MapTree {
  return {
    repo,
    issue: issue(number),
    tickets,
    layers: [tickets],
    resolved: 0,
    total: tickets.length,
  };
}

const linkIds = (graph: ReturnType<typeof buildGraph>): Set<string> =>
  new Set(graph.links.map((link) => link.id));

test("map links to root tickets; blockers link to what they block", () => {
  const graph = buildGraph([map(1, [ticket(10), ticket(11), ticket(12, [10, 11])])], []);
  assert.deepEqual(linkIds(graph), new Set([
    "owner/repo#1>owner/repo#10",
    "owner/repo#1>owner/repo#11",
    "owner/repo#10>owner/repo#12",
    "owner/repo#11>owner/repo#12",
  ]));
  assert.deepEqual(
    graph.nodes.map((node) => [node.id, node.kind, node.mapId]),
    [
      ["owner/repo#1", "map", null],
      ["owner/repo#10", "ticket", "owner/repo#1"],
      ["owner/repo#11", "ticket", "owner/repo#1"],
      ["owner/repo#12", "ticket", "owner/repo#1"],
    ],
  );
});

test("blockers outside the map are ignored, making the ticket a root", () => {
  const graph = buildGraph(
    [map(1, [ticket(10, [99])]), map(2, [ticket(99)])],
    [],
  );
  assert.deepEqual(linkIds(graph), new Set(["owner/repo#1>owner/repo#10", "owner/repo#2>owner/repo#99"]));
});

test("a blocking cycle is anchored to its map by its shallowest ticket", () => {
  const graph = buildGraph(
    [map(1, [ticket(10, [11], { layer: 0 }), ticket(11, [10], { layer: 0 }), ticket(12, [11], { layer: 1 })])],
    [],
  );
  assert.deepEqual(linkIds(graph), new Set([
    "owner/repo#1>owner/repo#10",
    "owner/repo#10>owner/repo#11",
    "owner/repo#11>owner/repo#10",
    "owner/repo#11>owner/repo#12",
  ]));
});

test("orphans float free, linked only to orphan blockers", () => {
  const graph = buildGraph([], [ticket(20), ticket(21, [20, 5])]);
  assert.deepEqual(linkIds(graph), new Set(["owner/repo#20>owner/repo#21"]));
  assert.ok(graph.nodes.every((node) => node.mapId === null));
});

test("structureKey changes on close or new ticket, not on frontier or assignee", () => {
  const base = () => [ticket(10), ticket(11, [10])];
  const key = structureKey(buildGraph([map(1, base())], []));

  const restyled = base();
  restyled[1].frontier = true;
  restyled[1].issue.assignees = ["octo"];
  assert.equal(structureKey(buildGraph([map(1, restyled)], [])), key);

  const closed = base();
  closed[0].issue.state = "closed";
  assert.notEqual(structureKey(buildGraph([map(1, closed)], [])), key);

  assert.notEqual(structureKey(buildGraph([map(1, [...base(), ticket(12)])], [])), key);
});

test("topologyKey ignores close/reopen but changes on new ticket or dependency", () => {
  const base = () => [ticket(10), ticket(11)];
  const key = topologyKey(buildGraph([map(1, base())], []));

  const closed = base();
  closed[0].issue.state = "closed";
  assert.equal(topologyKey(buildGraph([map(1, closed)], [])), key);

  assert.notEqual(topologyKey(buildGraph([map(1, [...base(), ticket(12)])], [])), key);
  assert.notEqual(topologyKey(buildGraph([map(1, [ticket(10), ticket(11, [10])])], [])), key);
});
