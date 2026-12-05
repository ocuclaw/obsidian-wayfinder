/**
 * Map-complete celebration for the graph view. Light ignites at a finished map's
 * outermost tickets and flows down every dependency edge to the hub, which then
 * lets out a shockwave sized to the map: a few tickets give a little pop, a big
 * map a kaboom that shoves its neighbours (and shakes the view).
 *
 * The blast must leave the layout as it found it. Map hubs are always anchored,
 * so only tickets get thrown, and a "home" spring pulls every ticket back to
 * where it was when the blast began. The spring starts at zero, so the kick
 * plays out freely, and ramps up as the wave passes.
 *
 * No Obsidian imports, so the sizing and completion logic is unit-testable in
 * plain Node; the effects themselves only run in the view.
 */
import type { SimulationNodeDatum } from "d3-force";

const SVG_NS = "http://www.w3.org/2000/svg";
/** Delay per dependency layer as the light flows inward. */
const CASCADE_STEP = 230;
/** How long the home spring keeps holding after a wave ends. */
const SETTLE_MS = 3000;

export interface Shockwave {
  /** Reach = the map's own extent × reachScale + reachPad (world units). */
  reachScale: number;
  reachPad: number;
  /** Outward kick at the centre, falling off to kickMin at the edge of reach. */
  kick: number;
  kickMin: number;
  ms: number;
  /** Stroke width of the wavefront. */
  width: number;
  /** Radius of the hub's opening flash ring. */
  burst: number;
  /** Peak scale of the hub's pop. */
  hubPeak: number;
}

export interface BlastPlan {
  /** 0 for a 3-ticket map, 1 at 40 tickets, easing toward 1.1 past that. */
  magnitude: number;
  /** The main wave, plus a smaller echo for big maps. */
  waves: { delay: number; wave: Shockwave }[];
  /** Viewport shake for big maps. */
  shake: { amp: number; ms: number } | null;
}

/**
 * How big a blast a map of `tickets` tickets gets. Magnitude is log-scaled; the
 * linear terms size the wave to the map itself, the s² and s³ terms only kick in
 * for big maps and carry the wave well past the map's edge into its neighbours.
 */
export function blastPlan(tickets: number): BlastPlan {
  const raw = Math.max(0, Math.log(Math.max(tickets, 1) / 3) / Math.log(40 / 3));
  // Soft ceiling: huge maps get a bit more than a 40-ticket map, not a runaway.
  const s = raw <= 1 ? raw : 1 + 0.1 * Math.tanh((raw - 1) / 0.4);
  const waves = [
    {
      delay: 0,
      wave: {
        reachScale: 0.6 + 0.5 * s,
        reachPad: 15 + 105 * s + 650 * s ** 3,
        kick: 8 + 62 * s + 60 * s ** 2,
        kickMin: 3 + 12 * s + 15 * s ** 3,
        ms: 650 + 950 * s + 900 * s ** 3,
        width: 2.5 + 8 * s + 6 * s ** 3,
        burst: 30 + 70 * s + 60 * s ** 3,
        hubPeak: 1.2 + 0.45 * s + 0.25 * s ** 3,
      },
    },
  ];
  if (s > 0.5) {
    waves.push({
      delay: 200,
      wave: { reachScale: 0.5 * s, reachPad: 20, kick: 20 * s, kickMin: 4, ms: 900, width: 3, burst: 40, hubPeak: 1.2 },
    });
  }
  const shake = s > 0.3 ? { amp: 4 * s * s + 10 * s ** 4, ms: 500 + 600 * s ** 2 } : null;
  return { magnitude: s, waves, shake };
}

export interface MapProgress {
  resolved: number;
  total: number;
}

/**
 * Maps whose last ticket was resolved since `previous`. A map must have been on
 * the canvas before (one that first appears already complete isn't news), and
 * `previous` null means there is nothing to compare against yet.
 */
export function newlyCompleted(
  previous: ReadonlyMap<string, MapProgress> | null,
  current: ReadonlyMap<string, MapProgress>,
): string[] {
  if (!previous) return [];
  const done: string[] = [];
  for (const [id, now] of current) {
    const before = previous.get(id);
    if (!before) continue;
    if (now.total > 0 && now.resolved === now.total && before.resolved < before.total) done.push(id);
  }
  return done;
}

export interface FxNode extends SimulationNodeDatum {
  id: string;
  data: { kind: "map" | "ticket"; mapId: string | null; ticket: { layer: number } | null };
}

/** What the effects need from the canvas they play on. */
export interface FxHost<N extends FxNode> {
  nodes(): ReadonlyMap<string, N>;
  /** Links with source/target resolved to nodes (as d3's link force leaves them). */
  links(): readonly { source: N | string | number; target: N | string | number }[];
  /** Add (or with null remove) a named force on the layout simulation. */
  force(name: string, force: ((alpha: number) => void) | null): void;
  /** Wake the simulation up to at least `alpha`. */
  reheat(alpha: number): void;
  element(id: string): SVGGElement | undefined;
  /** The layer effect shapes are drawn into (in world coordinates). */
  layer(): SVGGElement | null;
  /** Where a node is drawn (its position plus any visual-only offset). */
  position(node: N): [number, number];
  /** Make sure frame() is called on the next animation frame. */
  requestFrames(): void;
}

const ease = {
  outCubic: (t: number): number => 1 - (1 - t) ** 3,
  inOut: (t: number): number => (t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2),
};

type Hook = (ms: number) => void;

export class Celebrations<N extends FxNode> {
  private hooks = new Set<Hook>();
  private timers = new Set<number>();
  private scales = new Map<string, number>();
  private shakeAmp = 0;
  private offset: [number, number] = [0, 0];
  /** Blasts in progress share one home spring; it goes when the last one settles. */
  private blasts = 0;
  private homes = new Map<N, [number, number]>();
  private homeStart = 0;
  private homeRamp = 1;

  constructor(private host: FxHost<N>) {}

  /** Something needs drawing every frame (scheduled effects ask for frames when they start). */
  get animating(): boolean {
    return this.hooks.size > 0;
  }

  /** Visual-only scale for a node (1 when it isn't popping). */
  scale(id: string): number {
    return this.scales.get(id) ?? 1;
  }

  /** Viewport shake offset for this frame, in screen pixels. */
  shake(): [number, number] {
    return this.offset;
  }

  /** Advance every running effect; the host calls this once per animation frame. */
  frame(ms: number): void {
    for (const hook of [...this.hooks]) hook(ms);
    const amp = this.shakeAmp;
    this.offset = amp ? [(Math.random() - 0.5) * 2 * amp, (Math.random() - 0.5) * 2 * amp] : [0, 0];
  }

  /** Play the celebration for the map whose hub is `mapId`, after `delay` ms. */
  celebrate(mapId: string, delay = 0): void {
    if (delay > 0) {
      this.later(delay, () => this.celebrate(mapId));
      return;
    }
    const parts = this.parts(mapId);
    if (!parts) return;
    const { tickets, maxLayer } = parts;
    const plan = blastPlan(tickets.length);
    for (const node of tickets) {
      const layer = node.data.ticket?.layer ?? 0;
      this.later((maxLayer - layer) * CASCADE_STEP, () => {
        this.flashClass(node.id, "wf-fx-ignite", 700);
        this.pop(node, 1.6, 500);
        for (const link of this.host.links()) {
          if (link.target === node && typeof link.source === "object") this.comet(node, link.source, CASCADE_STEP);
        }
      });
    }
    this.later((maxLayer + 1) * CASCADE_STEP, () => {
      for (const { delay, wave } of plan.waves) this.later(delay, () => this.shockwave(mapId, wave));
      const shake = plan.shake;
      if (shake) {
        this.shakeAmp = shake.amp;
        this.tween(
          shake.ms,
          (p) => (this.shakeAmp = shake.amp * (1 - p) ** 2),
          () => (this.shakeAmp = 0),
        );
      }
    });
  }

  /** Cancel everything and put the canvas back as it was. */
  stop(): void {
    for (const id of this.timers) window.clearTimeout(id);
    this.timers.clear();
    this.hooks.clear();
    this.scales.clear();
    this.shakeAmp = 0;
    this.offset = [0, 0];
    this.blasts = 0;
    this.host.force("wf-home", null);
    this.homes.clear();
    this.host.layer()?.replaceChildren();
    const svgRoot = this.host.layer()?.ownerSVGElement;
    for (const el of svgRoot ? Array.from(svgRoot.querySelectorAll(".wf-gnode")) : []) {
      for (const cls of Array.from(el.classList)) if (cls.startsWith("wf-fx-")) el.classList.remove(cls);
    }
  }

  // ── effects ──────────────────────────────────────────────────────────────

  private parts(mapId: string): { hub: N; tickets: N[]; maxLayer: number } | null {
    const nodes = this.host.nodes();
    const hub = nodes.get(mapId);
    if (!hub) return null;
    const tickets = [...nodes.values()].filter((node) => node.data.mapId === mapId);
    const maxLayer = Math.max(0, ...tickets.map((node) => node.data.ticket?.layer ?? 0));
    return { hub, tickets, maxLayer };
  }

  private shockwave(mapId: string, wave: Shockwave): void {
    const parts = this.parts(mapId);
    const layer = this.host.layer();
    if (!parts || !layer) return;
    const { hub, tickets } = parts;
    this.holdHome(wave.ms);
    this.later(wave.ms + SETTLE_MS, () => this.releaseHome());
    const extent = Math.max(
      0,
      ...tickets.map((node) => Math.hypot((node.x ?? 0) - (hub.x ?? 0), (node.y ?? 0) - (hub.y ?? 0))),
    );
    const reach = extent * wave.reachScale + wave.reachPad;
    this.pop(hub, wave.hubPeak, 500);
    this.flashClass(hub.id, "wf-fx-flare", 1600);
    this.ring(hub, 22, wave.burst, 350, wave.width + 3, "wf-fx-ring wf-fx-ring-burst");

    const hit = new Set([hub.id]);
    const front = svg(layer, "circle", "wf-fx-ring");
    const wake = svg(layer, "circle", "wf-fx-ring");
    this.tween(
      wave.ms,
      (p) => {
        const q = ease.outCubic(p);
        const r = 22 + (reach - 22) * q;
        const hx = hub.x ?? 0;
        const hy = hub.y ?? 0;
        for (const c of [front, wake]) {
          c.setAttribute("cx", fmt(hx));
          c.setAttribute("cy", fmt(hy));
        }
        front.setAttribute("r", fmt(r));
        front.setAttribute("stroke-width", fmt(wave.width * (1 - q) + 0.6));
        front.setAttribute("opacity", fmt(1 - p * p));
        wake.setAttribute("r", fmt(Math.max(0, r - 26)));
        wake.setAttribute("stroke-width", fmt(wave.width * 2.3 * (1 - q)));
        wake.setAttribute("opacity", fmt(0.3 * (1 - p)));
        for (const node of this.host.nodes().values()) {
          if (hit.has(node.id)) continue;
          const dx = (node.x ?? 0) - hx;
          const dy = (node.y ?? 0) - hy;
          const d = Math.hypot(dx, dy) || 1;
          if (d > r) continue;
          hit.add(node.id);
          const kick = wave.kick * Math.max(0, 1 - d / reach) + wave.kickMin;
          node.vx = (node.vx ?? 0) + (dx / d) * kick;
          node.vy = (node.vy ?? 0) + (dy / d) * kick;
          this.flashClass(node.id, "wf-fx-flash", 500);
          this.pop(node, 1.5, 400);
        }
        this.host.reheat(0.3);
      },
      () => {
        front.remove();
        wake.remove();
      },
    );
  }

  /** A bright dot with a short tail travelling from `from` to `to`. */
  private comet(from: N, to: N, ms: number): void {
    const layer = this.host.layer();
    if (!layer) return;
    const tail = svg(layer, "line", "wf-fx-comet-tail");
    const head = svg(layer, "circle", "wf-fx-comet");
    head.setAttribute("r", "3.2");
    this.tween(
      ms,
      (p) => {
        const [x1, y1] = this.host.position(from);
        const [x2, y2] = this.host.position(to);
        const q = ease.inOut(p);
        const q0 = ease.inOut(Math.max(0, p - 0.25));
        const hx = x1 + (x2 - x1) * q;
        const hy = y1 + (y2 - y1) * q;
        head.setAttribute("cx", fmt(hx));
        head.setAttribute("cy", fmt(hy));
        tail.setAttribute("x1", fmt(x1 + (x2 - x1) * q0));
        tail.setAttribute("y1", fmt(y1 + (y2 - y1) * q0));
        tail.setAttribute("x2", fmt(hx));
        tail.setAttribute("y2", fmt(hy));
      },
      () => {
        head.remove();
        tail.remove();
      },
    );
  }

  private ring(at: N, from: number, to: number, ms: number, width: number, cls: string): void {
    const layer = this.host.layer();
    if (!layer) return;
    const c = svg(layer, "circle", cls);
    this.tween(
      ms,
      (p) => {
        const [x, y] = this.host.position(at);
        const q = ease.outCubic(p);
        c.setAttribute("cx", fmt(x));
        c.setAttribute("cy", fmt(y));
        c.setAttribute("r", fmt(from + (to - from) * q));
        c.setAttribute("stroke-width", fmt(width * (1 - q) + 0.5));
        c.setAttribute("opacity", fmt(1 - p));
      },
      () => c.remove(),
    );
  }

  /** Swell a node and settle it back. */
  private pop(node: N, peak: number, ms: number): void {
    this.tween(
      ms,
      (p) => this.scales.set(node.id, 1 + (peak - 1) * Math.sin(Math.PI * Math.min(1, p * 2)) * (1 - p)),
      () => this.scales.delete(node.id),
    );
  }

  /** (Re)start a one-shot CSS animation class on a node, removing it when done. */
  private flashClass(id: string, cls: string, ms: number): void {
    const el = this.host.element(id);
    if (!el) return;
    el.classList.remove(cls);
    // Force a style flush so re-adding the class restarts the animation.
    void el.getBoundingClientRect();
    el.classList.add(cls);
    this.later(ms, () => this.host.element(id)?.classList.remove(cls));
  }

  // ── the home spring ──────────────────────────────────────────────────────

  private holdHome(ms: number): void {
    if (this.blasts++ > 0) return;
    this.homes.clear();
    for (const node of this.host.nodes().values()) {
      if (node.data.kind !== "map") this.homes.set(node, [node.x ?? 0, node.y ?? 0]);
    }
    this.homeStart = performance.now();
    this.homeRamp = ms;
    this.host.force("wf-home", () => {
      const t = Math.min(1, (performance.now() - this.homeStart) / this.homeRamp);
      const k = 0.08 * t * t;
      if (k === 0) return;
      for (const [node, [hx, hy]] of this.homes) {
        node.vx = (node.vx ?? 0) + (hx - (node.x ?? 0)) * k;
        node.vy = (node.vy ?? 0) + (hy - (node.y ?? 0)) * k;
      }
    });
  }

  private releaseHome(): void {
    if (this.blasts === 0 || --this.blasts > 0) return;
    this.host.force("wf-home", null);
    this.homes.clear();
  }

  // ── scheduling ───────────────────────────────────────────────────────────

  private later(ms: number, fn: () => void): void {
    const id = window.setTimeout(() => {
      this.timers.delete(id);
      fn();
    }, ms);
    this.timers.add(id);
  }

  /** Call `fn(progress 0..1)` every frame for `ms`, then `done`. */
  private tween(ms: number, fn: (p: number) => void, done?: () => void): void {
    let start: number | null = null;
    const hook: Hook = (now) => {
      if (start === null) start = now;
      const p = Math.min(1, (now - start) / ms);
      fn(p);
      if (p >= 1) {
        this.hooks.delete(hook);
        done?.();
      }
    };
    this.hooks.add(hook);
    this.host.requestFrames();
  }
}

function svg<K extends keyof SVGElementTagNameMap>(parent: Element, tag: K, cls: string): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  el.setAttribute("class", cls);
  parent.appendChild(el);
  return el;
}

function fmt(value: number): string {
  return (Math.round(value * 10) / 10).toString();
}
