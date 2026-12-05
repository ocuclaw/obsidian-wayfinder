/**
 * Keeps maps from settling inside each other in the force-directed graph. No
 * Obsidian imports so it is unit-testable in plain Node.
 *
 * Map hubs are held near the origin and charge only reaches a few hundred units,
 * so a large map's tickets could fan out around a small map's hub. This force
 * treats each map as a disc around its hub and pushes overlapping hubs apart;
 * the heavier map moves less and a pinned hub doesn't move. Loose nodes
 * (orphans) inside a disc are pushed out of it.
 *
 * Only hubs are pushed — their tickets follow through the layout's own pull to
 * their hub — and the disc radius comes from the caller (the layout's intended
 * extent), not the live ticket spread. Both avoid a feedback loop: only hubs feel
 * gravity, so pushing whole clusters stretched them, which grew a measured disc,
 * which grew the push.
 */

export interface SeparationNode {
  x?: number;
  y?: number;
  vx?: number;
  vy?: number;
  fx?: number | null;
  fy?: number | null;
}

/** Which map a node belongs to, and whether it is that map's hub; null for loose nodes. */
export type Membership<N> = (node: N) => { map: string; hub: boolean } | null;
/** Intended radius of the map whose hub is `hub`, covering its tickets and labels. */
export type DiscRadius<N> = (hub: N) => number;

const GAP = 40;
const STRENGTH = 0.5;

interface Group<N> {
  hub: N;
  members: N[];
  r: number;
  mass: number;
}

export function mapSeparation<N extends SeparationNode>(
  membership: Membership<N>,
  radius: DiscRadius<N>,
): ((alpha: number) => void) & { initialize: (nodes: N[]) => void } {
  let nodes: N[] = [];

  const force = (): void => {
    const groups = new Map<string, { hub: N | null; members: N[] }>();
    const loose: N[] = [];
    for (const node of nodes) {
      const m = membership(node);
      if (!m) {
        loose.push(node);
        continue;
      }
      let g = groups.get(m.map);
      if (!g) groups.set(m.map, (g = { hub: null, members: [] }));
      g.members.push(node);
      if (m.hub) g.hub = node;
    }

    const discs: Group<N>[] = [];
    for (const g of groups.values()) {
      const hub = g.hub;
      if (!hub) continue;
      // A pinned hub is immovable: the other map takes the whole push.
      discs.push({ hub, members: g.members, r: radius(hub), mass: hub.fx != null ? Infinity : g.members.length });
    }

    for (let i = 0; i < discs.length; i++) {
      for (let j = i + 1; j < discs.length; j++) {
        const a = discs[i]!;
        const b = discs[j]!;
        if (a.mass === Infinity && b.mass === Infinity) continue;
        let dx = (b.hub.x ?? 0) - (a.hub.x ?? 0);
        let dy = (b.hub.y ?? 0) - (a.hub.y ?? 0);
        let d = Math.hypot(dx, dy);
        const overlap = a.r + b.r + GAP - d;
        if (overlap <= 0) continue;
        if (d < 1e-6) {
          dx = 1;
          dy = 0;
          d = 1;
        }
        const push = overlap * STRENGTH;
        const shareA = a.mass === Infinity ? 0 : b.mass === Infinity ? 1 : b.mass / (a.mass + b.mass);
        nudge(a.hub, (-dx / d) * push * shareA, (-dy / d) * push * shareA);
        nudge(b.hub, (dx / d) * push * (1 - shareA), (dy / d) * push * (1 - shareA));
      }
    }

    for (const node of loose) {
      for (const disc of discs) {
        let dx = (node.x ?? 0) - (disc.hub.x ?? 0);
        let dy = (node.y ?? 0) - (disc.hub.y ?? 0);
        let d = Math.hypot(dx, dy);
        const overlap = disc.r + GAP / 2 - d;
        if (overlap <= 0) continue;
        if (d < 1e-6) {
          dx = 1;
          dy = 0;
          d = 1;
        }
        nudge(node, (dx / d) * overlap * STRENGTH, (dy / d) * overlap * STRENGTH);
      }
    }
  };

  force.initialize = (n: N[]): void => {
    nodes = n;
  };
  return force;
}

function nudge<N extends SeparationNode>(node: N, dvx: number, dvy: number): void {
  node.vx = (node.vx ?? 0) + dvx;
  node.vy = (node.vy ?? 0) + dvy;
}
