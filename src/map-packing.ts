/**
 * Where to put map hubs so each map gets room in proportion to its size. No
 * Obsidian imports so it is unit-testable in plain Node.
 *
 * Every map is a circle as wide as its whole graph. Circles are placed largest
 * first, each touching one or two already placed and as close to the middle of
 * the arrangement as it can get without overlapping anything: a compact cluster
 * where a big map takes a big share and a small one tucks into a gap. Circles
 * already on screen (anchored maps) stay where they are and are packed around.
 */

export interface Circle {
  x: number;
  y: number;
  r: number;
}

export interface PackItem {
  id: string;
  r: number;
}

/**
 * Centres for `items`, packed around `fixed` circles (which do not move) with
 * at least `gap` between any two circles. With nothing fixed, the first (largest)
 * circle goes at the origin.
 */
export function packCircles(fixed: Circle[], items: PackItem[], gap: number): Map<string, { x: number; y: number }> {
  const placed: Circle[] = fixed.map((c) => ({ ...c }));
  const out = new Map<string, { x: number; y: number }>();
  const order = [...items].sort((a, b) => b.r - a.r || (a.id < b.id ? -1 : 1));
  for (const item of order) {
    const pos = placed.length === 0 ? { x: 0, y: 0 } : bestSpot(placed, item.r, gap);
    placed.push({ ...pos, r: item.r });
    out.set(item.id, pos);
  }
  return out;
}

/** The free spot for a circle of radius `r` closest to the area-weighted centre of `placed`. */
function bestSpot(placed: Circle[], r: number, gap: number): { x: number; y: number } {
  let weight = 0;
  let cx = 0;
  let cy = 0;
  for (const c of placed) {
    const w = c.r * c.r;
    weight += w;
    cx += c.x * w;
    cy += c.y * w;
  }
  cx /= weight || 1;
  cy /= weight || 1;

  const candidates: { x: number; y: number }[] = [];
  for (let i = 0; i < placed.length; i++) {
    const a = placed[i];
    const da = a.r + r + gap;
    // Touching `a` alone, on the side facing the centre and at a spread of angles.
    const toward = Math.atan2(cy - a.y, cx - a.x);
    for (let k = 0; k < 12; k++) {
      const angle = toward + (k * Math.PI) / 6;
      candidates.push({ x: a.x + Math.cos(angle) * da, y: a.y + Math.sin(angle) * da });
    }
    // Touching both `a` and `b`: the two intersections of their offset circles.
    for (let j = i + 1; j < placed.length; j++) {
      const b = placed[j];
      const db = b.r + r + gap;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const d = Math.hypot(dx, dy);
      if (d === 0 || d > da + db || d < Math.abs(da - db)) continue;
      const along = (da * da - db * db + d * d) / (2 * d);
      const h = Math.sqrt(Math.max(0, da * da - along * along));
      const mx = a.x + (dx * along) / d;
      const my = a.y + (dy * along) / d;
      candidates.push({ x: mx + (-dy * h) / d, y: my + (dx * h) / d });
      candidates.push({ x: mx - (-dy * h) / d, y: my - (dx * h) / d });
    }
  }

  let best: { x: number; y: number } | null = null;
  let bestDist = Infinity;
  for (const p of candidates) {
    const free = placed.every((c) => Math.hypot(p.x - c.x, p.y - c.y) >= c.r + r + gap - 1e-6);
    if (!free) continue;
    const dist = Math.hypot(p.x - cx, p.y - cy);
    if (dist < bestDist) {
      bestDist = dist;
      best = p;
    }
  }
  // Every candidate blocked can't happen (the far side of the outermost circle is free), but stay safe.
  if (best) return best;
  const outer = Math.max(...placed.map((c) => Math.hypot(c.x - cx, c.y - cy) + c.r));
  return { x: cx + outer + r + gap, y: cy };
}
