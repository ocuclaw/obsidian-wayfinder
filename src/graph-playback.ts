/**
 * Plays one sync's graph changes back one at a time instead of all at once. No
 * Obsidian imports so it is unit-testable in plain Node.
 *
 * planPlayback() splits the difference between the graph on screen and the
 * synced graph into steps, ordered so the graph builds the way the work flows:
 * new maps, new tickets (blockers before what they block), rewired dependencies,
 * claims, other updates, closes (inner rings first), removals. playbackFrame()
 * is the graph after some of those steps; after all of them it is the synced
 * graph. Nodes that only restyle as a side effect (a ticket becoming takeable
 * because its blocker closed, a map's progress ring) keep their old look until
 * the last frame, where everything lands on the synced graph.
 */
import type { GraphData, GraphLink, GraphNode } from "./graph-model";

export type Pulse = "changed" | "claimed";

export interface PlaybackStep {
  /** Change keys this step applies (see keyOf*); frames apply every key of every step played. */
  keys: string[];
  /** Nodes that pulse when this step lands. */
  pulses: Map<string, Pulse>;
  /** Nodes that appear in this step. */
  entering: string[];
}

const addKey = (id: string): string => `add:${id}`;
const changeKey = (id: string): string => `change:${id}`;
const removeKey = (id: string): string => `remove:${id}`;
const rewireKey = (target: string): string => `rewire:${target}`;

interface Draft extends PlaybackStep {
  order: number;
  layer: number;
  number: number;
}

/**
 * Steps from `prev` (on screen) to `next` (synced). `pulses` says which nodes
 * changed since the last sync and how; only those (plus added and removed nodes
 * and rewired dependencies) get a step of their own.
 */
export function planPlayback(prev: GraphData, next: GraphData, pulses: Map<string, Pulse>): PlaybackStep[] {
  const before = byId(prev.nodes);
  const after = byId(next.nodes);
  const drafts = new Map<string, Draft>();
  const draft = (id: string, node: GraphNode, order: number): Draft => {
    let d = drafts.get(id);
    if (!d) {
      d = { keys: [], pulses: new Map(), entering: [], order, layer: node.ticket?.layer ?? 0, number: node.number };
      drafts.set(id, d);
    }
    return d;
  };

  for (const node of next.nodes) {
    const old = before.get(node.id);
    if (!old) {
      const d = draft(node.id, node, node.kind === "map" ? 0 : 1);
      d.keys.push(addKey(node.id));
      d.entering.push(node.id);
      d.pulses.set(node.id, pulses.get(node.id) ?? "changed");
      continue;
    }
    const pulse = pulses.get(node.id);
    if (!pulse) continue;
    const closing = !old.closed && node.closed;
    const d = draft(node.id, node, pulse === "claimed" ? 3 : closing ? 5 : 4);
    d.keys.push(changeKey(node.id));
    d.pulses.set(node.id, pulse);
  }

  // Dependency changes between nodes on both sides, grouped by the ticket they point at,
  // so a ticket's new blocker and its lost root link swap in one step.
  const survives = (id: string): boolean => before.has(id) && after.has(id);
  const prevLinks = new Set(prev.links.map((link) => link.id));
  const nextLinks = new Set(next.links.map((link) => link.id));
  const rewired = new Set<string>();
  for (const link of next.links) {
    if (!prevLinks.has(link.id) && survives(link.source) && survives(link.target)) rewired.add(link.target);
  }
  for (const link of prev.links) {
    if (!nextLinks.has(link.id) && survives(link.source) && survives(link.target)) rewired.add(link.target);
  }
  for (const target of rewired) {
    const d = draft(target, after.get(target)!, 2);
    d.keys.push(rewireKey(target));
  }

  for (const node of prev.nodes) {
    if (after.has(node.id)) continue;
    // Tickets go before their map, outer rings first.
    const d = draft(node.id, node, node.kind === "map" ? 7 : 6);
    d.layer = -d.layer;
    d.keys.push(removeKey(node.id));
  }

  return [...drafts.values()]
    .sort((a, b) => a.order - b.order || a.layer - b.layer || a.number - b.number)
    .map(({ keys, pulses: p, entering }) => ({ keys, pulses: p, entering }));
}

/** The graph once every change in `applied` (keys from planned steps) has landed. */
export function playbackFrame(prev: GraphData, next: GraphData, applied: Set<string>): GraphData {
  const before = byId(prev.nodes);
  const after = byId(next.nodes);

  const nodes: GraphNode[] = [];
  for (const node of next.nodes) {
    const old = before.get(node.id);
    if (!old) {
      if (applied.has(addKey(node.id))) nodes.push(node);
    } else {
      nodes.push(applied.has(changeKey(node.id)) ? node : old);
    }
  }
  for (const node of prev.nodes) {
    if (!after.has(node.id) && !applied.has(removeKey(node.id))) nodes.push(node);
  }
  const present = new Set(nodes.map((node) => node.id));
  const survives = (id: string): boolean => before.has(id) && after.has(id);
  const between = (link: GraphLink): boolean => present.has(link.source) && present.has(link.target);
  const rewiredBetweenSurvivors = (link: GraphLink): boolean => survives(link.source) && survives(link.target);

  const prevLinks = new Set(prev.links.map((link) => link.id));
  const nextLinks = new Set(next.links.map((link) => link.id));
  const links: GraphLink[] = [];
  for (const link of next.links) {
    if (!between(link)) continue;
    if (prevLinks.has(link.id)) links.push(link);
    else if (!rewiredBetweenSurvivors(link) || applied.has(rewireKey(link.target))) links.push(link);
  }
  for (const link of prev.links) {
    if (nextLinks.has(link.id) || !between(link)) continue;
    if (!rewiredBetweenSurvivors(link) || !applied.has(rewireKey(link.target))) links.push(link);
  }
  return { nodes, links };
}

function byId(nodes: GraphNode[]): Map<string, GraphNode> {
  return new Map(nodes.map((node) => [node.id, node]));
}
