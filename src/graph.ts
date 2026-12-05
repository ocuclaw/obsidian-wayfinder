/**
 * Force-directed dependency graph (Gource-style): every map and ticket is a
 * colour-coded circle; map hubs anchor their tickets, blockers link outward to
 * what they block. The canvas outlives individual renders — the view rebuilds
 * its DOM on every data change, so node positions, pins and the viewport are
 * kept here and re-applied on each mount.
 */
import { Menu, Platform, getIcon, type App } from "obsidian";
import {
  forceLink,
  forceManyBody,
  forceSimulation,
  forceX,
  forceY,
  type Simulation,
  type SimulationLinkDatum,
  type SimulationNodeDatum,
} from "d3-force";
import {
  buildGraph,
  structureKey,
  topologyKey,
  type GraphData,
  type GraphLink,
  type GraphNode,
} from "./graph-model";
import { Celebrations, newlyCompleted, type MapProgress } from "./graph-celebration";
import { planPlayback, playbackFrame, type PlaybackStep, type Pulse } from "./graph-playback";
import type { HoverCards } from "./hover";
import { packCircles } from "./map-packing";
import { mapSeparation } from "./map-separation";
import type WayfinderPlugin from "./main";
import { TicketModal } from "./modal";
import type { MapTree, Ticket } from "./model";

const SVG_NS = "http://www.w3.org/2000/svg";
const WAVE_AMP = 1.6;
const R_MAP = 20;
const R_OPEN = 9;
const R_CLOSED = 5;
/** Radial layering: a ticket's ring around its hub is RING_BASE + layer × RING_STEP. */
const RING_BASE = 110;
const RING_STEP = 85;
/** Map disc margin past its outermost ring, for dots, labels and ring spread. */
const DISC_PAD = 60;
const CHARGE_REACH = 450;
/** Repulsion reach while tickets relax after their maps are packed, so maps don't shove each other. */
const CHARGE_REACH_SETTLE = 160;
/** Clear space between packed maps' discs. */
const MAP_GAP = 30;
/**
 * Share of a map's extent its measured disc covers. Below 1, a long tail (a
 * chain of tickets) may reach into the gaps between packed maps instead of
 * inflating the whole disc.
 */
const DISC_COVER = 0.85;
const ZOOM_MIN = 0.15;
const ZOOM_MAX = 4;
const DRAG_THRESHOLD = 4;
const HOVER_CTA = "Click for details + comments · right-click for actions";
/** Let the last ticket's close pulse land before a map's celebration starts. */
const CELEBRATE_DELAY = 600;
/** A sync's changes play back one at a time, this far apart (animation on). */
const STEP_GAP = 100;
/** How long a newly created node is watched for leaving the view while the layout places it. */
const OFFSCREEN_WATCH = 2000;
/** Margin kept around the graph when fitting, in graph units. */
const FIT_PAD = 16;
const FIT_TWEEN = 650;

interface SimNode extends SimulationNodeDatum {
  id: string;
  data: GraphNode;
  r: number;
}

interface Box {
  l: number;
  r: number;
  t: number;
  b: number;
}

/** Bounding box (relative to the node centre) covering the dot AND its label. */
function nodeBox(node: SimNode): Box {
  const pad = 4;
  if (node.data.kind === "map") {
    const half = (`#${node.data.number}`.length * 6.6) / 2 + pad;
    return { l: -half, r: half, t: -node.r - pad, b: node.r + 22 + 6 + pad };
  }
  const width = `#${node.data.number}`.length * 6.2;
  const h = Math.max(node.r, 7) + pad;
  return { l: -node.r - pad, r: node.r + 4 + width + pad, t: -h, b: h };
}

/** Rectangular collision force so labels repel each other and other nodes. */
function boxCollide(): ((alpha: number) => void) & { initialize: (nodes: SimNode[]) => void } {
  let nodes: SimNode[] = [];
  let boxes: Box[] = [];
  const force = (alpha: number): void => {
    boxes = nodes.map(nodeBox);
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const a = nodes[i];
        const b = nodes[j];
        const ba = boxes[i];
        const bb = boxes[j];
        const ax = (a.x ?? 0), ay = (a.y ?? 0), bx = (b.x ?? 0), by = (b.y ?? 0);
        const ox = Math.min(ax + ba.r, bx + bb.r) - Math.max(ax + ba.l, bx + bb.l);
        const oy = Math.min(ay + ba.b, by + bb.b) - Math.max(ay + ba.t, by + bb.t);
        if (ox <= 0 || oy <= 0) continue;
        const aFixed = a.fx != null;
        const bFixed = b.fx != null;
        if (aFixed && bFixed) continue;
        const share = aFixed || bFixed ? 1 : 0.5;
        const k = Math.max(0.3, alpha) * 0.9;
        if (ox < oy) {
          const dir = (ax + (ba.l + ba.r) / 2) <= (bx + (bb.l + bb.r) / 2) ? -1 : 1;
          const push = ox * share * k;
          if (!aFixed) a.vx = (a.vx ?? 0) + dir * push;
          if (!bFixed) b.vx = (b.vx ?? 0) - dir * push;
        } else {
          const dir = (ay + (ba.t + ba.b) / 2) <= (by + (bb.t + bb.b) / 2) ? -1 : 1;
          const push = oy * share * k;
          if (!aFixed) a.vy = (a.vy ?? 0) + dir * push;
          if (!bFixed) b.vy = (b.vy ?? 0) - dir * push;
        }
      }
    }
  };
  force.initialize = (n: SimNode[]): void => {
    nodes = n;
  };
  return force;
}

/**
 * Radial layering: each ticket is pulled to a ring around its map hub whose
 * radius grows with its dependency layer, so blockers sit inside what they
 * block and chains fan outward instead of folding back through the hub.
 */
function radialLayers(byId: () => Map<string, SimNode>): ((alpha: number) => void) & {
  initialize: (nodes: SimNode[]) => void;
} {
  let nodes: SimNode[] = [];
  const force = (alpha: number): void => {
    const all = byId();
    for (const node of nodes) {
      const { data } = node;
      if (data.kind !== "ticket" || !data.ticket || data.mapId === null) continue;
      const hub = all.get(data.mapId);
      if (!hub) continue;
      const hx = hub.x ?? 0;
      const hy = hub.y ?? 0;
      const dx = (node.x ?? 0) - hx;
      const dy = (node.y ?? 0) - hy;
      const dist = Math.hypot(dx, dy) || 1;
      const target = RING_BASE + data.ticket.layer * RING_STEP;
      const pull = (target - dist) * 0.12 * alpha;
      node.vx = (node.vx ?? 0) + (dx / dist) * pull;
      node.vy = (node.vy ?? 0) + (dy / dist) * pull;
    }
  };
  force.initialize = (n: SimNode[]): void => {
    nodes = n;
  };
  return force;
}

interface SimLink extends SimulationLinkDatum<SimNode> {
  data: GraphLink;
}

export interface GraphMountOptions {
  app: App;
  plugin: WayfinderPlugin;
  hoverCards: HoverCards;
  selectionMode: boolean;
  /** Wave motion and map-complete celebrations on/off (CSS glow animations are toggled by the view). */
  animate: boolean;
  /**
   * This render brings in a sync's new data: its changes play back one at a time
   * (animation on), and new nodes that land outside the view re-fit it.
   */
  fromSync: boolean;
  selected(ticket: Ticket): boolean;
  changed(node: GraphNode): boolean;
  /** Takeable at the previous render, claimed now. */
  claimedSinceLastRender(ticket: Ticket): boolean;
  select(ticket: Ticket): void;
}

interface Gesture {
  pointerId: number;
  startX: number;
  startY: number;
  moved: boolean;
  node: SimNode | null;
  origin: { x: number; y: number };
}

export class GraphCanvas {
  private simNodes = new Map<string, SimNode>();
  private waveTime = 0;
  private waving = false;
  /** One animation-frame loop serves both wave motion and celebrations. */
  private frameId: number | null = null;
  /** Each map's resolved/total at the last mount, to spot maps that just completed. */
  private mapProgress: Map<string, MapProgress> | null = null;
  private fxGroup: SVGGElement | null = null;
  private fx = new Celebrations<SimNode>({
    nodes: () => this.simNodes,
    links: () => this.links,
    force: (name, force) => void this.sim.force(name, force),
    reheat: (alpha) => void this.sim.alpha(Math.max(this.sim.alpha(), alpha)).restart(),
    element: (id) => this.nodeEls.get(id),
    layer: () => this.fxGroup,
    position: (node) => {
      const [ox, oy] = this.wobble(node);
      return [(node.x ?? 0) + ox, (node.y ?? 0) + oy];
    },
    requestFrames: () => this.requestFrame(),
  });
  /** Tickets the user dragged into place. Map hubs are never in here: see mapAnchors. */
  private pinned = new Set<string>();
  /**
   * Where each map hub is held. Hubs are always fixed so maps don't drift while
   * idle: a new map is placed by the first layout it appears in and then
   * anchored; dragging a hub moves its anchor. Kept for maps that drop out of the
   * data, so one that comes back returns to the same spot.
   */
  private mapAnchors = new Map<string, { x: number; y: number }>();
  private sim: Simulation<SimNode, SimLink> = forceSimulation<SimNode, SimLink>()
    .stop()
    .on("tick", () => this.draw());
  private view = { x: 0, y: 0, k: 1 };
  /** Viewport has been placed (fit or user-moved) at least once. */
  private placed = false;
  /** User panned/zoomed since the last fit — don't auto-refit on resize. */
  private userMoved = false;
  private lastKey: string | null = null;
  private lastTopology: string | null = null;
  private lastMapIds = "";
  /** Host size at the last resize notification — re-fit only when it really changes. */
  private lastSize = { width: -1, height: -1 };

  private host: HTMLElement | null = null;
  private svg: SVGSVGElement | null = null;
  private viewport: SVGGElement | null = null;
  private nodeEls = new Map<string, SVGGElement>();
  /** Markup each node element was built with; unchanged nodes are kept across mounts. */
  private nodeSigs = new Map<string, string>();
  private edgesGroup: SVGGElement | null = null;
  private nodesGroup: SVGGElement | null = null;
  private edgeEls: { link: SimLink; el: SVGLineElement }[] = [];
  private links: SimLink[] = [];
  private resizeObserver: ResizeObserver | null = null;
  private gesture: Gesture | null = null;
  private options: GraphMountOptions | null = null;
  /** The graph on screen: the synced graph, or a frame part-way through a playback. */
  private shown: GraphData | null = null;
  /** Each map as of the latest sync: discs are sized for where a playback is heading. */
  private targetMaps = new Map<string, MapTree>();
  /** Each map's disc radius as measured at the last layout (see measureDiscs). */
  private chargeForce = forceManyBody<SimNode>().strength(-340).distanceMax(CHARGE_REACH);
  private measuredDiscs = new Map<string, { r: number; dx: number; dy: number }>();
  private playback: {
    from: GraphData;
    to: GraphData;
    steps: PlaybackStep[];
    played: number;
    applied: Set<string>;
    timer: number;
  } | null = null;
  /** Newly created nodes being watched for leaving the view, until the given time. */
  private offscreenWatch = new Map<string, number>();
  /** An eased re-fit in progress; its target is recomputed each frame as nodes settle. */
  private tween: { from: { x: number; y: number; k: number }; start: number } | null = null;

  /** Render `maps`/`orphans` into `host`, keeping layout state from earlier mounts. */
  mount(host: HTMLElement, maps: MapTree[], orphans: Ticket[], options: GraphMountOptions): void {
    this.options = options;
    const graph = buildGraph(maps, orphans);
    this.targetMaps = new Map(graph.nodes.flatMap((node) => (node.kind === "map" && node.map ? [[node.id, node.map]] : [])));
    // Pulses are read now: the view's "changed since last render" moves on right after this call.
    const pulses = this.pulsesFor(graph);
    // A sync landing mid-playback carries the unplayed steps' pulses into the new one.
    const pending = this.stopPlayback();
    for (const [id, pulse] of pending) if (!pulses.has(id)) pulses.set(id, pulse);

    // Same host still on screen: update in place so unchanged nodes keep their
    // running CSS animations and the view doesn't flash or re-fit.
    if (host !== this.host || !this.svg?.isConnected) this.buildScaffold(host);
    const motion = options.animate && !prefersReducedMotion();
    if (motion) this.startWaves();
    else {
      this.stopWaves();
      this.fx.stop();
      this.tween = null;
      this.waveTime = 0;
    }

    const from = this.shown;
    if (options.fromSync && from) {
      const steps = planPlayback(from, graph, pulses);
      if (motion && steps.length > 1) {
        this.startPlayback(from, graph, steps);
        return;
      }
      const entering = steps.flatMap((step) => step.entering);
      this.render(graph, pulses, entering, { smoothFit: motion });
      return;
    }
    this.render(graph, pulses, [], { smoothFit: false });
  }

  /** How each node pulses on this render, per the view's change tracking. */
  private pulsesFor(graph: GraphData): Map<string, Pulse> {
    const options = this.options!;
    const pulses = new Map<string, Pulse>();
    for (const node of graph.nodes) {
      const ticket = node.ticket;
      // A claim also bumps updated_at, so it gets the green claim pulse instead of the generic one.
      if (ticket && options.claimedSinceLastRender(ticket)) pulses.set(node.id, "claimed");
      else if (options.changed(node)) pulses.set(node.id, "changed");
    }
    return pulses;
  }

  private startPlayback(from: GraphData, to: GraphData, steps: PlaybackStep[]): void {
    const playback = { from, to, steps, played: 0, applied: new Set<string>(), timer: 0 };
    this.playback = playback;
    const playNext = (): void => {
      const step = steps[playback.played++];
      for (const key of step.keys) playback.applied.add(key);
      const last = playback.played === steps.length;
      if (last) this.playback = null;
      else playback.timer = window.setTimeout(playNext, STEP_GAP);
      // The last frame is exactly the synced graph, side-effect restyles included.
      const frame = last ? to : playbackFrame(from, to, playback.applied);
      this.render(frame, step.pulses, step.entering, { smoothFit: true });
    };
    playNext();
  }

  /** Cancel a running playback where it is; returns the pulses its unplayed steps still owed. */
  private stopPlayback(): Map<string, Pulse> {
    const pending = new Map<string, Pulse>();
    const playback = this.playback;
    if (!playback) return pending;
    window.clearTimeout(playback.timer);
    for (const step of playback.steps.slice(playback.played)) {
      for (const [id, pulse] of step.pulses) pending.set(id, pulse);
    }
    this.playback = null;
    return pending;
  }

  /**
   * Show `graph`: reconcile the layout, update the DOM in place and re-settle as
   * much as the change needs. `entering` nodes grow in and, when this render comes
   * from a sync, are watched for leaving the view.
   */
  private render(
    graph: GraphData,
    pulses: Map<string, Pulse>,
    entering: string[],
    { smoothFit, forceLayout = false }: { smoothFit: boolean; forceLayout?: boolean },
  ): void {
    const options = this.options!;
    this.shown = graph;
    const key = structureKey(graph);
    const mapIds = graph.nodes
      .filter((node) => node.kind === "map")
      .map((node) => node.id)
      .join(",");
    const topology = topologyKey(graph);
    const initial = this.lastKey === null;
    const firstLayout = initial || forceLayout || mapIds !== this.lastMapIds;
    // Tickets or dependencies added/removed: re-settle. Only sizes changed (a ticket
    // closed or reopened): nudge, so the rest of the graph stays where it is.
    const reshaped = !firstLayout && topology !== this.lastTopology;
    const resized = !firstLayout && !reshaped && key !== this.lastKey;
    this.lastKey = key;
    this.lastTopology = topology;
    this.lastMapIds = mapIds;

    this.reconcile(graph);
    this.updateDom(graph, pulses, new Set(entering));
    if (options.fromSync) {
      const until = performance.now() + OFFSCREEN_WATCH;
      for (const id of entering) this.offscreenWatch.set(id, until);
    }
    this.draw();
    const motion = options.animate && !prefersReducedMotion();
    const completed = this.trackProgress(graph);

    if (firstLayout) {
      // Pre-settle so the first paint is already close to its final shape,
      // then anchor any newly placed maps and let the tickets' tail run live.
      // Maps being placed are packed by size and held there while their tickets
      // settle; then packed again by the spread their tickets actually took.
      const fresh = [...this.simNodes.values()].filter(
        (node) => node.data.kind === "map" && !this.mapAnchors.has(node.id),
      );
      this.packMaps(fresh);
      this.sim.alpha(1);
      for (let i = 0; i < 160; i++) this.sim.tick();
      if (fresh.length > 0) {
        this.measureDiscs();
        this.packMaps(fresh);
        // Let tickets relax after the move; short-reach repulsion so maps don't shove each other.
        this.chargeForce.distanceMax(CHARGE_REACH_SETTLE);
        this.sim.alpha(0.3);
        for (let i = 0; i < 80; i++) this.sim.tick();
        this.chargeForce.distanceMax(CHARGE_REACH);
      }
      this.anchorNewMaps();
      if (smoothFit && !initial) this.smoothFit();
      else this.fit();
      this.sim.restart();
    } else if (reshaped) {
      this.sim.alpha(0.3).restart();
    } else if (resized) {
      this.sim.alpha(0.08).restart();
    }
    if (motion) for (const id of completed) this.fx.celebrate(id, CELEBRATE_DELAY);
  }

  /**
   * Lay the visible maps out again the way a cold load does: their hubs lose
   * their anchors (where the user dragged them) and every node not pinned by the
   * user is re-seeded around them.
   */
  respread(): void {
    if (!this.options || !this.shown) return;
    // Finish a running playback first, so the layout is for the synced graph.
    const graph = this.playback?.to ?? this.shown;
    this.stopPlayback();
    for (const node of graph.nodes) {
      if (node.kind !== "map") continue;
      this.mapAnchors.delete(node.id);
      this.measuredDiscs.delete(node.id);
    }
    this.simNodes = new Map([...this.simNodes].filter(([id]) => this.pinned.has(id)));
    this.render(graph, new Map(), [], { smoothFit: this.options.animate && !prefersReducedMotion(), forceLayout: true });
  }

  /**
   * Freeze each map's disc at the spread its tickets (dots and labels) actually
   * settled to. Taken once per layout, never live, so the disc can't feed back
   * into the spread. Maps still missing tickets (part-way through a playback)
   * keep the depth-based estimate.
   */
  private measureDiscs(): void {
    const members = new Map<string, SimNode[]>();
    for (const node of this.simNodes.values()) {
      if (node.data.mapId === null) continue;
      let list = members.get(node.data.mapId);
      if (!list) members.set(node.data.mapId, (list = []));
      list.push(node);
    }
    for (const hub of this.simNodes.values()) {
      if (hub.data.kind !== "map") continue;
      const tickets = members.get(hub.id) ?? [];
      const expected = (this.targetMaps.get(hub.id) ?? hub.data.map)?.tickets.length ?? 0;
      if (tickets.length === 0 || tickets.length < expected) continue;
      // Centre the disc on the map's bounding box, not its hub: tickets often fan out to one side.
      // Its radius reaches most of the map's dot and label corners (see DISC_COVER).
      const hx = hub.x ?? 0;
      const hy = hub.y ?? 0;
      const corners: [number, number][] = [];
      for (const node of [hub, ...tickets]) {
        const box = nodeBox(node);
        const x = (node.x ?? 0) - hx;
        const y = (node.y ?? 0) - hy;
        corners.push([x + box.l, y + box.t], [x + box.r, y + box.t], [x + box.l, y + box.b], [x + box.r, y + box.b]);
      }
      const xs = corners.map(([x]) => x);
      const ys = corners.map(([, y]) => y);
      const dx = (Math.min(...xs) + Math.max(...xs)) / 2;
      const dy = (Math.min(...ys) + Math.max(...ys)) / 2;
      const reach = corners.map(([x, y]) => Math.hypot(x - dx, y - dy)).sort((a, b) => a - b);
      const r = reach[Math.floor(DISC_COVER * (reach.length - 1))];
      this.measuredDiscs.set(hub.id, { r, dx, dy });
    }
  }

  /** A map's disc: as measured at the last layout, else estimated from its dependency depth. */
  private discOf(hub: SimNode): { r: number; dx: number; dy: number } {
    const measured = this.measuredDiscs.get(hub.id);
    if (measured) return measured;
    // Sized for the synced map, so a map filling in during a playback isn't crowded.
    const tickets = (this.targetMaps.get(hub.id) ?? hub.data.map)?.tickets ?? [];
    const r = tickets.length === 0 ? R_MAP + DISC_PAD : RING_BASE + Math.max(...tickets.map((t) => t.layer)) * RING_STEP + DISC_PAD;
    return { r, dx: 0, dy: 0 };
  }

  /**
   * Place `hubs` by packing every map's disc (see map-packing.ts) around the maps
   * already anchored, and hold them there. Each map moves whole: its tickets
   * shift with the hub, except ones the user pinned.
   */
  private packMaps(hubs: SimNode[]): void {
    if (hubs.length === 0) return;
    const moving = new Set(hubs.map((hub) => hub.id));
    const fixed = [...this.simNodes.values()]
      .filter((node) => node.data.kind === "map" && !moving.has(node.id))
      .map((hub) => {
        const disc = this.discOf(hub);
        return { x: (hub.x ?? 0) + disc.dx, y: (hub.y ?? 0) + disc.dy, r: disc.r };
      });
    const spots = packCircles(fixed, hubs.map((hub) => ({ id: hub.id, r: this.discOf(hub).r })), MAP_GAP);
    const shift = new Map<string, [number, number]>();
    for (const hub of hubs) {
      const spot = spots.get(hub.id);
      if (!spot) continue;
      const disc = this.discOf(hub);
      const x = spot.x - disc.dx;
      const y = spot.y - disc.dy;
      shift.set(hub.id, [x - (hub.x ?? 0), y - (hub.y ?? 0)]);
      hub.x = hub.fx = x;
      hub.y = hub.fy = y;
      hub.vx = hub.vy = 0;
    }
    for (const node of this.simNodes.values()) {
      const delta = node.data.mapId !== null ? shift.get(node.data.mapId) : undefined;
      if (!delta || this.pinned.has(node.id)) continue;
      node.x = (node.x ?? 0) + delta[0];
      node.y = (node.y ?? 0) + delta[1];
      node.vx = node.vy = 0;
    }
  }

  /** Record each map's progress; returns the maps whose last ticket closed since the last mount. */
  private trackProgress(graph: GraphData): string[] {
    const progress = new Map<string, MapProgress>();
    for (const node of graph.nodes) {
      if (node.map && node.kind === "map") progress.set(node.id, { resolved: node.map.resolved, total: node.map.total });
    }
    const completed = newlyCompleted(this.mapProgress, progress);
    this.mapProgress = progress;
    return completed;
  }

  /** Fix every map hub that has no anchor yet where the layout just put it. */
  private anchorNewMaps(): void {
    for (const node of this.simNodes.values()) {
      if (node.data.kind !== "map" || this.mapAnchors.has(node.id)) continue;
      const x = node.x ?? 0;
      const y = node.y ?? 0;
      this.mapAnchors.set(node.id, { x, y });
      node.fx = x;
      node.fy = y;
    }
  }

  destroy(): void {
    this.stopPlayback();
    this.tween = null;
    this.stopWaves();
    this.fx.stop();
    if (this.frameId !== null) window.cancelAnimationFrame(this.frameId);
    this.frameId = null;
    this.sim.stop();
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
  }

  zoomBy(factor: number): void {
    const rect = this.svg?.getBoundingClientRect();
    if (!rect) return;
    this.zoomAround(rect.width / 2, rect.height / 2, factor);
  }

  /** Scale and centre so every node is visible. */
  fit(): void {
    const target = this.fitTarget();
    if (!target) return;
    this.tween = null;
    this.view = target;
    this.placed = true;
    this.userMoved = false;
    this.applyView();
  }

  /** The view that shows every node's dot and label. */
  private fitTarget(): { x: number; y: number; k: number } | null {
    const svg = this.svg;
    if (!svg || this.simNodes.size === 0) return null;
    const { width, height } = svg.getBoundingClientRect();
    if (width === 0 || height === 0) return null;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const node of this.simNodes.values()) {
      const box = nodeBox(node);
      const x = node.x ?? 0;
      const y = node.y ?? 0;
      minX = Math.min(minX, x + box.l - FIT_PAD);
      maxX = Math.max(maxX, x + box.r + FIT_PAD);
      minY = Math.min(minY, y + box.t - FIT_PAD);
      maxY = Math.max(maxY, y + box.b + FIT_PAD);
    }
    const k = clamp(Math.min(width / (maxX - minX), height / (maxY - minY), 2), ZOOM_MIN, ZOOM_MAX);
    return { k, x: width / 2 - ((minX + maxX) / 2) * k, y: height / 2 - ((minY + maxY) / 2) * k };
  }

  /** Ease into the fit (instant without animation); the target follows nodes still settling. */
  private smoothFit(): void {
    if (!this.options?.animate || prefersReducedMotion()) {
      this.fit();
      return;
    }
    this.tween = { from: { ...this.view }, start: performance.now() };
    this.placed = true;
    this.userMoved = false;
    this.requestFrame();
  }

  private stepTween(ms: number): void {
    const tween = this.tween;
    const target = this.fitTarget();
    const rect = this.svg?.getBoundingClientRect();
    if (!tween || !target || !rect) {
      this.tween = null;
      return;
    }
    const p = Math.min(1, Math.max(0, (ms - tween.start) / FIT_TWEEN));
    const e = 1 - Math.pow(1 - p, 3);
    // Ease the world point at the centre and the zoom (geometrically), not the raw translate.
    const cx = (v: { x: number; y: number; k: number }): number => (rect.width / 2 - v.x) / v.k;
    const cy = (v: { x: number; y: number; k: number }): number => (rect.height / 2 - v.y) / v.k;
    const k = tween.from.k * Math.pow(target.k / tween.from.k, e);
    const x = cx(tween.from) + (cx(target) - cx(tween.from)) * e;
    const y = cy(tween.from) + (cy(target) - cy(tween.from)) * e;
    this.view = { k, x: rect.width / 2 - x * k, y: rect.height / 2 - y * k };
    if (p >= 1) this.tween = null;
  }

  /** Re-fit when a node created by a sync has strayed outside the view. */
  private checkOffscreen(): void {
    if (this.offscreenWatch.size === 0 || this.tween || this.gesture) return;
    const rect = this.svg?.getBoundingClientRect();
    if (!rect || rect.width === 0) return;
    const now = performance.now();
    const { x, y, k } = this.view;
    for (const [id, until] of this.offscreenWatch) {
      const node = this.simNodes.get(id);
      if (!node || now > until) {
        this.offscreenWatch.delete(id);
        continue;
      }
      const box = nodeBox(node);
      const nx = node.x ?? 0;
      const ny = node.y ?? 0;
      const outside =
        x + (nx + box.l) * k < -1 ||
        y + (ny + box.t) * k < -1 ||
        x + (nx + box.r) * k > rect.width + 1 ||
        y + (ny + box.b) * k > rect.height + 1;
      if (outside) {
        this.smoothFit();
        return;
      }
    }
  }

  // ── layout state ─────────────────────────────────────────────────────────

  private reconcile(graph: GraphData): void {
    const previous = this.simNodes;
    const next = new Map<string, SimNode>();
    const parentOf = new Map<string, string>();
    for (const link of graph.links) if (!parentOf.has(link.target)) parentOf.set(link.target, link.source);

    const mapNodes = graph.nodes.filter((node) => node.kind === "map");
    const singleMap = mapNodes.length === 1;
    const spread = 150 * Math.sqrt(mapNodes.length);

    // Maps first so their tickets can be seeded around them.
    const ordered = [...mapNodes, ...graph.nodes.filter((node) => node.kind !== "map")];
    ordered.forEach((data) => {
      let node = previous.get(data.id);
      if (!node) {
        node = { id: data.id, data, r: 0 };
        const anchor = next.get(parentOf.get(data.id) ?? "") ?? next.get(data.mapId ?? "");
        if (data.kind === "map") {
          const index = mapNodes.indexOf(data);
          const angle = (index / mapNodes.length) * Math.PI * 2;
          node.x = singleMap ? 0 : Math.cos(angle) * spread;
          node.y = singleMap ? 0 : Math.sin(angle) * spread;
        } else if (anchor) {
          node.x = (anchor.x ?? 0) + jitter(40);
          node.y = (anchor.y ?? 0) + jitter(40);
        } else {
          node.x = jitter(spread + 200);
          node.y = jitter(spread + 200);
        }
      }
      node.data = data;
      node.r = data.kind === "map" ? R_MAP : data.closed ? R_CLOSED : R_OPEN;
      const anchor = data.kind === "map" ? this.mapAnchors.get(data.id) : undefined;
      if (anchor) {
        node.fx = anchor.x;
        node.fy = anchor.y;
      } else if (this.pinned.has(data.id)) {
        node.fx = node.fx ?? node.x;
        node.fy = node.fy ?? node.y;
      } else if (data.kind === "map" && singleMap) {
        node.fx = 0;
        node.fy = 0;
      } else {
        node.fx = null;
        node.fy = null;
      }
      next.set(data.id, node);
    });
    for (const id of this.pinned) if (!next.has(id)) this.pinned.delete(id);
    this.simNodes = next;

    this.links = graph.links.map((data) => ({ data, source: data.source, target: data.target }));
    const hold = (node: SimNode): number =>
      node.data.kind === "map" ? 0.16 : node.data.mapId === null ? 0.03 : 0;
    this.sim
      .nodes([...next.values()])
      .force(
        "link",
        forceLink<SimNode, SimLink>(this.links)
          .id((node) => node.id)
          .distance((link) => (link.data.kind === "root" ? 70 : 60)),
      )
      .force("radial", radialLayers(() => this.simNodes))
      .force("charge", this.chargeForce)
      .force(
        "collide",
        boxCollide(),
      )
      // Keep each map's ticket cluster out of every other map's (and orphans out of maps).
      .force(
        "separate",
        mapSeparation<SimNode>(
          (node) =>
            node.data.kind === "map"
              ? { map: node.id, hub: true }
              : node.data.mapId !== null
                ? { map: node.data.mapId, hub: false }
                : null,
          (hub) => this.discOf(hub),
        ),
      )
      // Unanchored maps (only during their first layout) and orphans are held near the
      // origin; tickets have no gravity.
      .force("x", forceX<SimNode>(0).strength(hold))
      .force("y", forceY<SimNode>(0).strength(hold));
  }

  // ── DOM ──────────────────────────────────────────────────────────────────

  /** A fresh, empty canvas in `host`. */
  private buildScaffold(host: HTMLElement): void {
    this.resizeObserver?.disconnect();
    this.fx.stop();
    this.host = host;
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.addClass("wf-graph-svg");
    host.appendChild(svg);
    this.svg = svg;
    const viewport = svgEl(svg, "g", "wf-graph-viewport");
    this.viewport = viewport;
    this.edgesGroup = svgEl(viewport, "g", "wf-graph-edges");
    this.nodesGroup = svgEl(viewport, "g", "wf-graph-nodes");
    this.fxGroup = svgEl(viewport, "g", "wf-graph-fx");
    this.nodeEls = new Map();
    this.nodeSigs = new Map();

    this.registerGestures(svg);
    this.applyView();
    // A new observer always reports once; only an actual size change re-fits.
    this.resizeObserver = new ResizeObserver((entries) => {
      const box = entries[entries.length - 1]?.contentRect;
      if (!box) return;
      const sameSize = box.width === this.lastSize.width && box.height === this.lastSize.height;
      this.lastSize = { width: box.width, height: box.height };
      if (sameSize && this.placed) return;
      if (!this.placed || !this.userMoved) this.fit();
    });
    this.resizeObserver.observe(host);
  }

  /** Bring the canvas in line with `graph`, replacing only nodes whose markup changed. */
  private updateDom(graph: GraphData, pulses: Map<string, Pulse>, entering: Set<string>): void {
    const edges = this.edgesGroup;
    const nodes = this.nodesGroup;
    if (!edges || !nodes) return;
    const byId = this.simNodes;

    // Edges carry no animation state: rebuild them outright.
    const oldLinks = new Set(this.edgeEls.map(({ link }) => link.data.id));
    const hadEdges = this.edgeEls.length > 0 || this.nodeEls.size > 0;
    edges.replaceChildren();
    this.edgeEls = this.links.map((link) => {
      const el = svgEl(edges, "line", edgeClass(link.data, byId));
      if (hadEdges && !oldLinks.has(link.data.id)) el.addClass("wf-gedge-enter");
      return { link, el };
    });

    const nextEls = new Map<string, SVGGElement>();
    const nextSigs = new Map<string, string>();
    // Draw maps last so hubs sit on top of their spokes.
    const order = [...graph.nodes].sort(
      (a, b) => Number(a.kind === "map") - Number(b.kind === "map") || Number(b.closed) - Number(a.closed),
    );
    for (const data of order) {
      const node = byId.get(data.id);
      if (!node) continue;
      const fresh = this.buildNode(node);
      const sig = fresh.outerHTML;
      const existing = this.nodeEls.get(data.id);
      let el: SVGGElement;
      if (existing && this.nodeSigs.get(data.id) === sig) {
        el = existing;
      } else {
        if (existing) existing.replaceWith(fresh);
        else if (data.kind === "map") nodes.appendChild(fresh);
        else nodes.insertBefore(fresh, nodes.querySelector(":scope > .wf-gnode-map"));
        this.attachNodeHandlers(fresh, node);
        el = fresh;
      }
      el.toggleClass("wf-gnode-pinned", this.pinned.has(data.id));
      if (entering.has(data.id)) el.addClass("wf-gnode-enter");
      const pulse = pulses.get(data.id);
      if (pulse) this.addPulse(el, node, pulse);
      nextEls.set(data.id, el);
      nextSigs.set(data.id, sig);
    }
    for (const [id, el] of this.nodeEls) if (!nextEls.has(id)) el.remove();
    this.nodeEls = nextEls;
    this.nodeSigs = nextSigs;
    this.options?.hoverCards.clearIfDetached();
  }

  /** Restart a node's pulse ring. */
  private addPulse(el: SVGGElement, node: SimNode, kind: Pulse): void {
    el.querySelector(":scope > .wf-gnode-pulse")?.remove();
    const pulse = document.createElementNS(SVG_NS, "circle");
    pulse.setAttribute("class", kind === "claimed" ? "wf-gnode-pulse wf-gnode-pulse-claimed" : "wf-gnode-pulse");
    pulse.setAttribute("r", String(node.r + 2));
    el.insertBefore(pulse, el.querySelector(":scope > .wf-gnode-dot"));
  }

  /**
   * A node's markup, without event handlers, pin state or pulse: those are applied
   * separately so the markup alone says whether an existing element is still current.
   */
  private buildNode(node: SimNode): SVGGElement {
    const options = this.options!;
    const data = node.data;
    const ticket = data.ticket;
    const classes = ["wf-gnode", `wf-t-${ticket ? ticket.type : "map"}`];
    if (data.kind === "map") classes.push("wf-gnode-map");
    if (data.closed) classes.push("wf-gnode-closed");
    if (ticket?.frontier) classes.push("wf-gnode-frontier");
    if (!data.closed) classes.push("wf-gnode-open");
    if (ticket && !data.closed && (ticket.openBlockers.length > 0 || ticket.unverified)) {
      classes.push("wf-gnode-blocked");
    }
    const selected = options.selectionMode && ticket?.frontier && options.selected(ticket);
    if (selected) classes.push("wf-gnode-selected");

    const g = document.createElementNS(SVG_NS, "g");
    g.setAttribute("class", classes.join(" "));
    g.dataset.id = data.id;
    g.setAttr("tabindex", "0");
    g.setAttr("role", "button");
    const issue = ticket ? ticket.issue : data.map?.issue;
    g.setAttr("aria-label", `#${data.number} ${issue?.title ?? ""}`);

    if (data.kind === "map" && data.map) {
      const ringR = node.r + 5;
      svgEl(g, "circle", "wf-gnode-track").setAttr("r", String(ringR));
      const progress = svgEl(g, "circle", "wf-gnode-progress");
      progress.setAttr("r", String(ringR));
      const circumference = 2 * Math.PI * ringR;
      const pct = data.map.total ? data.map.resolved / data.map.total : 0;
      progress.setAttr("stroke-dasharray", `${circumference * pct} ${circumference}`);
      progress.setAttr("transform", "rotate(-90)");
    }
    if (ticket?.frontier || data.kind === "ticket") {
      svgEl(g, "circle", "wf-gnode-halo").setAttr("r", String(node.r + 3));
    }
    if (selected) svgEl(g, "circle", "wf-gnode-sel").setAttr("r", String(node.r + 6));
    svgEl(g, "circle", "wf-gnode-dot").setAttr("r", String(node.r));
    if (ticket && !data.closed && ticket.issue.assignees.length > 0) {
      const icon = getIcon("user");
      if (icon) {
        const size = node.r * 1.3;
        // Obsidian's .svg-icon sizes icons via CSS, which would override these attributes.
        icon.removeClass("svg-icon");
        icon.addClass("wf-gnode-claimed");
        icon.setAttr("x", String(-size / 2));
        icon.setAttr("y", String(-size / 2));
        icon.setAttr("width", String(size));
        icon.setAttr("height", String(size));
        g.appendChild(icon);
      }
    }

    const label = svgEl(g, "text", "wf-gnode-label");
    if (data.kind === "map") {
      label.textContent = `#${data.number}`;
      label.setAttr("text-anchor", "middle");
      label.setAttr("y", String(node.r + 22));
    } else {
      label.textContent = `#${data.number}`;
      label.setAttr("x", String(node.r + 4));
      label.setAttr("dy", "0.35em");
    }

    return g;
  }

  private attachNodeHandlers(g: SVGGElement, node: SimNode): void {
    const options = this.options!;
    if (!Platform.isMobile) {
      // Live lookup: a kept element must show the latest data, not what it was built with.
      options.hoverCards.attachLive(
        g,
        () => ({ ticket: node.data.ticket ?? null, map: node.data.map ?? null }),
        HOVER_CTA,
      );
    }
    g.addEventListener("keydown", (event: KeyboardEvent) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      this.activate(node);
    });
    g.addEventListener("contextmenu", (event: MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      options.hoverCards.clear();
      this.showMenu(event, node);
    });
  }

  /** Visual-only "liquid" offset: slow travelling waves; the simulation never sees it. */
  private wobble(node: SimNode): [number, number] {
    if (!this.waving) return [0, 0];
    const x = node.x ?? 0;
    const y = node.y ?? 0;
    const t = this.waveTime;
    const a = x * 0.011 + y * 0.007 - t * 0.9;
    const b = y * 0.013 - x * 0.006 - t * 0.65;
    return [WAVE_AMP * (Math.sin(a) + 0.5 * Math.sin(b + 1.7)), WAVE_AMP * (Math.cos(b) + 0.5 * Math.cos(a + 0.9))];
  }

  private startWaves(): void {
    this.waving = true;
    this.svg?.addClass("is-waving");
    this.requestFrame();
  }

  private stopWaves(): void {
    this.waving = false;
    this.svg?.removeClass("is-waving");
  }

  private requestFrame(): void {
    if (this.frameId === null) this.frameId = window.requestAnimationFrame((ms) => this.onFrame(ms));
  }

  private onFrame(ms: number): void {
    this.frameId = null;
    if (this.waving) this.waveTime = ms / 1000;
    const celebrating = this.fx.animating;
    if (celebrating) this.fx.frame(ms);
    const tweening = this.tween !== null;
    if (tweening) this.stepTween(ms);
    this.draw();
    // Shake rides on the viewport; also re-apply once after it ends to settle it.
    if (celebrating || this.fx.animating || tweening) this.applyView();
    if (this.waving || this.fx.animating || this.tween) this.requestFrame();
  }

  private draw(): void {
    for (const [id, el] of this.nodeEls) {
      const node = this.simNodes.get(id);
      if (!node) continue;
      const [ox, oy] = this.wobble(node);
      const scale = this.fx.scale(id);
      el.setAttr(
        "transform",
        `translate(${round((node.x ?? 0) + ox)},${round((node.y ?? 0) + oy)})${scale !== 1 ? ` scale(${scale.toFixed(3)})` : ""}`,
      );
    }
    for (const { link, el } of this.edgeEls) {
      const source = link.source as SimNode;
      const target = link.target as SimNode;
      if (typeof source !== "object" || typeof target !== "object") continue;
      const [sx, sy] = this.wobble(source);
      const [tx, ty] = this.wobble(target);
      el.setAttr("x1", String(round((source.x ?? 0) + sx)));
      el.setAttr("y1", String(round((source.y ?? 0) + sy)));
      el.setAttr("x2", String(round((target.x ?? 0) + tx)));
      el.setAttr("y2", String(round((target.y ?? 0) + ty)));
    }
    this.checkOffscreen();
  }

  private applyView(): void {
    const [sx, sy] = this.fx.shake();
    this.viewport?.setAttr(
      "transform",
      `translate(${round(this.view.x + sx)},${round(this.view.y + sy)}) scale(${this.view.k})`,
    );
  }

  private zoomAround(px: number, py: number, factor: number): void {
    const k = clamp(this.view.k * factor, ZOOM_MIN, ZOOM_MAX);
    const ratio = k / this.view.k;
    this.view = { k, x: px - (px - this.view.x) * ratio, y: py - (py - this.view.y) * ratio };
    this.placed = true;
    this.userMoved = true;
    this.applyView();
  }

  // ── interaction ──────────────────────────────────────────────────────────

  private registerGestures(svg: SVGSVGElement): void {
    svg.addEventListener(
      "wheel",
      (event: WheelEvent) => {
        event.preventDefault();
        event.stopPropagation();
        this.tween = null;
        const rect = svg.getBoundingClientRect();
        // Trackpad pinch arrives as ctrl+wheel with small deltas.
        const speed = event.ctrlKey ? 0.01 : 0.0015;
        this.zoomAround(event.clientX - rect.left, event.clientY - rect.top, Math.exp(-event.deltaY * speed));
      },
      { passive: false },
    );

    svg.addEventListener("pointerdown", (event: PointerEvent) => {
      if (event.button !== 0) return;
      const nodeEl = (event.target as Element).closest<SVGGElement>(".wf-gnode");
      const node = nodeEl ? this.simNodes.get(nodeEl.dataset.id ?? "") ?? null : null;
      this.tween = null;
      this.gesture = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        moved: false,
        node,
        origin: { x: this.view.x, y: this.view.y },
      };
      svg.setPointerCapture(event.pointerId);
    });

    svg.addEventListener("pointermove", (event: PointerEvent) => {
      const gesture = this.gesture;
      if (!gesture || gesture.pointerId !== event.pointerId) return;
      const dx = event.clientX - gesture.startX;
      const dy = event.clientY - gesture.startY;
      if (!gesture.moved) {
        if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
        gesture.moved = true;
        this.options?.hoverCards.clear();
        svg.addClass("is-dragging");
        if (gesture.node) this.sim.alphaTarget(0.25).restart();
      }
      if (gesture.node) {
        const rect = svg.getBoundingClientRect();
        gesture.node.fx = (event.clientX - rect.left - this.view.x) / this.view.k;
        gesture.node.fy = (event.clientY - rect.top - this.view.y) / this.view.k;
      } else {
        this.view = { ...this.view, x: gesture.origin.x + dx, y: gesture.origin.y + dy };
        this.placed = true;
        this.userMoved = true;
        this.applyView();
      }
    });

    const end = (event: PointerEvent, cancelled: boolean): void => {
      const gesture = this.gesture;
      if (!gesture || gesture.pointerId !== event.pointerId) return;
      this.gesture = null;
      svg.removeClass("is-dragging");
      if (gesture.node && gesture.moved) {
        const node = gesture.node;
        if (node.data.kind === "map") {
          // Hubs are always held; dragging just moves where.
          this.mapAnchors.set(node.id, { x: node.fx ?? node.x ?? 0, y: node.fy ?? node.y ?? 0 });
        } else {
          this.pinned.add(node.id);
          this.nodeEls.get(node.id)?.addClass("wf-gnode-pinned");
        }
        this.sim.alphaTarget(0);
      } else if (gesture.node && !cancelled) {
        this.activate(gesture.node);
      }
    };
    svg.addEventListener("pointerup", (event: PointerEvent) => end(event, false));
    svg.addEventListener("pointercancel", (event: PointerEvent) => end(event, true));
  }

  private activate(node: SimNode): void {
    const options = this.options;
    if (!options) return;
    options.hoverCards.clear();
    const { ticket, map } = node.data;
    if (ticket) {
      if (options.selectionMode && ticket.frontier) {
        options.select(ticket);
        return;
      }
      new TicketModal(options.app, options.plugin, ticket, map).open();
    } else if (map) {
      new TicketModal(options.app, options.plugin, null, map).open();
    }
  }

  private showMenu(event: MouseEvent, node: SimNode): void {
    const options = this.options;
    if (!options) return;
    const { plugin } = options;
    const { ticket, map, repo, number } = node.data;
    const issue = ticket ? ticket.issue : map?.issue;
    if (!issue) return;
    const guarded = (action: () => void, overrideLabel?: string): void => {
      if (ticket?.frontier) void plugin.guardedAction(repo, number, action, overrideLabel);
      else action();
    };

    const menu = new Menu();
    menu.addItem((item) =>
      item
        .setTitle("Copy /wayfinder command")
        .setIcon("copy")
        .onClick(() => guarded(() => plugin.copyCommand(issue.html_url), "Copy anyway")),
    );
    menu.addItem((item) =>
      item
        .setTitle("Open on GitHub")
        .setIcon("external-link")
        .onClick(() =>
          guarded(() => {
            window.open(issue.html_url, "_blank");
          }, "Open anyway"),
        ),
    );
    if (map && node.data.kind === "map" && map.total > 0 && map.resolved === map.total && this.options?.animate) {
      menu.addItem((item) =>
        item
          .setTitle("Celebrate again")
          .setIcon("party-popper")
          .onClick(() => {
            if (!prefersReducedMotion()) this.fx.celebrate(node.id);
          }),
      );
    }
    if (this.pinned.size > 0) menu.addSeparator();
    if (this.pinned.has(node.id)) {
      menu.addItem((item) => item.setTitle("Unpin").setIcon("pin-off").onClick(() => this.unpin([node.id])));
    }
    if (this.pinned.size > 0) {
      menu.addItem((item) =>
        item.setTitle("Unpin all").setIcon("pin-off").onClick(() => this.unpin([...this.pinned])),
      );
    }
    menu.showAtMouseEvent(event);
  }

  /** Release dragged tickets; map hubs stay anchored. */
  private unpin(ids: string[]): void {
    for (const id of ids) {
      this.pinned.delete(id);
      this.nodeEls.get(id)?.removeClass("wf-gnode-pinned");
      const node = this.simNodes.get(id);
      if (!node || node.data.kind === "map") continue;
      node.fx = null;
      node.fy = null;
    }
    this.sim.alpha(0.4).restart();
  }
}

function edgeClass(link: GraphLink, nodes: Map<string, SimNode>): string {
  const source = nodes.get(link.source)?.data;
  const target = nodes.get(link.target)?.data;
  const classes = ["wf-gedge"];
  if (link.kind === "root") {
    classes.push("wf-gedge-root");
  } else if (source && !source.closed) {
    classes.push("wf-gedge-blocking");
  }
  if (target?.ticket?.frontier) classes.push("wf-gedge-frontier");
  else if (source?.closed && target?.closed) classes.push("wf-gedge-closed");
  else classes.push("wf-gedge-open");
  return classes.join(" ");
}

function svgEl<K extends keyof SVGElementTagNameMap>(
  parent: Element,
  tag: K,
  cls: string,
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  el.setAttribute("class", cls);
  parent.appendChild(el);
  return el;
}

function prefersReducedMotion(): boolean {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function jitter(spread: number): number {
  return (Math.random() - 0.5) * spread;
}

function round(value: number | undefined): number {
  return Math.round((value ?? 0) * 10) / 10;
}
