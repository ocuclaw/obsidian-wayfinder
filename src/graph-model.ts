/**
 * Pure graph projection for the force-directed view — no Obsidian imports so
 * it is unit-testable in plain Node.
 *
 * Shape: each map is a hub. The map links to its root tickets (tickets with no
 * blocker inside the same map), and every in-map blocker links to the ticket
 * it blocks. Edges never cross maps or repos. Orphan tickets (not attached to
 * any map) become free-floating nodes, linked only to orphan blockers in the
 * same repo.
 */
import { issueKey, type MapTree, type Ticket } from "./model";

export interface GraphNode {
  id: string;
  kind: "map" | "ticket";
  repo: string;
  number: number;
  /** Owning map's node id; null for a map node itself and for orphans. */
  mapId: string | null;
  ticket: Ticket | null;
  map: MapTree | null;
  closed: boolean;
}

export interface GraphLink {
  id: string;
  source: string;
  target: string;
  /** "root" = map → root ticket; "block" = blocker → blocked ticket. */
  kind: "root" | "block";
}

export interface GraphData {
  nodes: GraphNode[];
  links: GraphLink[];
}

export function buildGraph(maps: MapTree[], orphans: Ticket[]): GraphData {
  const nodes: GraphNode[] = [];
  const links: GraphLink[] = [];

  for (const map of maps) {
    const mapId = issueKey(map.repo, map.issue.number);
    nodes.push({
      id: mapId,
      kind: "map",
      repo: map.repo,
      number: map.issue.number,
      mapId: null,
      ticket: null,
      map,
      closed: map.issue.state === "closed",
    });
    for (const ticket of map.tickets) nodes.push(ticketNode(ticket, mapId, map));
    links.push(...mapLinks(map, mapId));
  }

  for (const ticket of orphans) nodes.push(ticketNode(ticket, null, null));
  links.push(...blockLinks(orphans));

  return { nodes, links };
}

/**
 * Identity of the graph's shape, including node sizes: closing or reopening a
 * ticket counts, because it changes the node's radius. Anything else (frontier,
 * assignee, title) only restyles nodes.
 */
export function structureKey(graph: GraphData): string {
  const nodes = graph.nodes.map((node) => `${node.id}:${node.closed ? 1 : 0}`).sort();
  const links = graph.links.map((link) => link.id).sort();
  return `${nodes.join(",")}|${links.join(",")}`;
}

/**
 * Which nodes and links exist, ignoring their size. A change here (a ticket or
 * dependency added or removed) re-settles the layout; a change only in
 * structureKey (a ticket closed or reopened) just nudges it.
 */
export function topologyKey(graph: GraphData): string {
  const nodes = graph.nodes.map((node) => node.id).sort();
  const links = graph.links.map((link) => link.id).sort();
  return `${nodes.join(",")}|${links.join(",")}`;
}

function ticketNode(ticket: Ticket, mapId: string | null, map: MapTree | null): GraphNode {
  return {
    id: issueKey(ticket.repo, ticket.issue.number),
    kind: "ticket",
    repo: ticket.repo,
    number: ticket.issue.number,
    mapId,
    ticket,
    map,
    closed: ticket.issue.state === "closed",
  };
}

/** Blocker → blocked links among the given tickets (same repo only). */
function blockLinks(tickets: Ticket[]): GraphLink[] {
  const present = new Set(tickets.map((ticket) => issueKey(ticket.repo, ticket.issue.number)));
  const links: GraphLink[] = [];
  for (const ticket of tickets) {
    const target = issueKey(ticket.repo, ticket.issue.number);
    for (const blocker of new Set(ticket.blockedBy)) {
      const source = issueKey(ticket.repo, blocker);
      if (source === target || !present.has(source)) continue;
      links.push({ id: `${source}>${target}`, source, target, kind: "block" });
    }
  }
  return links;
}

function mapLinks(map: MapTree, mapId: string): GraphLink[] {
  const links = blockLinks(map.tickets);
  const hasInMapBlocker = new Set(links.map((link) => link.target));
  const rootLink = (ticket: Ticket): GraphLink => {
    const target = issueKey(ticket.repo, ticket.issue.number);
    return { id: `${mapId}>${target}`, source: mapId, target, kind: "root" };
  };
  for (const ticket of map.tickets) {
    if (!hasInMapBlocker.has(issueKey(ticket.repo, ticket.issue.number))) {
      links.push(rootLink(ticket));
    }
  }

  // A blocking cycle has no root, so it would float free of its map. Anchor
  // each unreachable group by its shallowest tickets until everything hangs
  // off the hub.
  for (;;) {
    const reached = reachable(mapId, links);
    const stranded = map.tickets.filter(
      (ticket) => !reached.has(issueKey(ticket.repo, ticket.issue.number)),
    );
    if (stranded.length === 0) break;
    const shallowest = Math.min(...stranded.map((ticket) => ticket.layer));
    const anchor = stranded
      .filter((ticket) => ticket.layer === shallowest)
      .sort((a, b) => a.issue.number - b.issue.number)[0];
    links.push(rootLink(anchor));
  }
  return links;
}

function reachable(from: string, links: GraphLink[]): Set<string> {
  const out = new Map<string, string[]>();
  for (const link of links) {
    let targets = out.get(link.source);
    if (!targets) out.set(link.source, (targets = []));
    targets.push(link.target);
  }
  const seen = new Set<string>([from]);
  const queue = [from];
  for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
    for (const next of out.get(id) ?? []) {
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(next);
    }
  }
  return seen;
}
