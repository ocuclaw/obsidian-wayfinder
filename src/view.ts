import { ItemView, Notice, Platform, WorkspaceLeaf, setIcon } from "obsidian";
import { addIconActions, type TicketCardOptions } from "./cards";
import { HoverCards, relativeTime } from "./hover";
import { renderList } from "./list";
import type WayfinderPlugin from "./main";
import type { TakeableVerification } from "./main";
import { TicketModal } from "./modal";
import {
  buildModel,
  issueKey,
  mergeModels,
  type MapTree,
  type Model,
  type RawIssue,
  type Ticket,
} from "./model";
import { renderToolbar, type MapChoice, type ToolbarControls } from "./toolbar";
import { GraphCanvas } from "./graph";
import { drawAllEdges, renderTree } from "./tree";
import { isGraphMode, parseViewMode, projectView, type ViewMode } from "./view-state";

export const VIEW_TYPE_WAYFINDER = "wayfinder-maps-view";

const MODE_KEY = "wayfinder-view-mode";
const GRAPH_ANIMATE_KEY = "wayfinder-graph-animate";
const ZOOM_KEY = "wayfinder-zoom";
const HIDDEN_REPOS_KEY = "wayfinder-hidden-repos";
const SELECTED_MAP_KEY = "wayfinder-selected-map";
const SHOW_COMPLETED_MAPS_KEY = "wayfinder-show-completed-maps";
const INCOMPLETE_TICKETS_ONLY_KEY = "wayfinder-incomplete-tickets-only";
/** One-time switch of existing desktop installs to the graph view. */
const ZOOM_MIN = 0.5;
const ZOOM_MAX = 2;

export class WayfinderView extends ItemView {
  /** Per-map collapse override; default is expanded for open maps, collapsed for closed. */
  private collapsedOverride = new Map<string, boolean>();
  /** View-local delegation selection; never persisted. */
  private selectionMode = false;
  private selectedIssues = new Set<string>();

  /**
   * Per-device (localStorage, not synced): phones default to list, desktops to
   * tree. Graph and hybrid are desktop-only, so phones fall back to list.
   */
  private get mode(): ViewMode {
    const stored = parseViewMode(window.localStorage.getItem(MODE_KEY));
    if (Platform.isMobile) return stored && !isGraphMode(stored) ? stored : "list";
    return stored ?? "tree";
  }

  /** Per-device: graph wave motion and glow animations (off unless explicitly enabled). */
  private get graphAnimate(): boolean {
    return window.localStorage.getItem(GRAPH_ANIMATE_KEY) === "true";
  }

  private get graphMode(): boolean {
    return isGraphMode(this.mode);
  }

  private set mode(m: ViewMode) {
    window.localStorage.setItem(MODE_KEY, m);
  }

  private get selectedMapKey(): string | null {
    return window.localStorage.getItem(SELECTED_MAP_KEY) || null;
  }

  private get showCompletedMaps(): boolean {
    return storedBoolean(SHOW_COMPLETED_MAPS_KEY, true);
  }

  private get incompleteTicketsOnly(): boolean {
    return storedBoolean(INCOMPLETE_TICKETS_ONLY_KEY, false);
  }

  /** Per-device zoom factor for the map area (CSS zoom, so layout reflows). */
  private get zoom(): number {
    const v = parseFloat(window.localStorage.getItem(ZOOM_KEY) ?? "");
    return Number.isFinite(v) ? Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, v)) : 1;
  }

  private setZoom(z: number): void {
    if (this.graphMode) return;
    const clamped = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(z * 100) / 100));
    window.localStorage.setItem(ZOOM_KEY, String(clamped));
    const wrap = this.contentEl.querySelector<HTMLElement>(".wf-zoom");
    if (wrap) wrap.setCssStyles({ zoom: String(clamped) });
    const label = this.contentEl.querySelector<HTMLElement>(".wf-zoom-label");
    if (label) label.setText(`${Math.round(clamped * 100)}%`);
    this.scheduleEdges();
  }
  private hoverCards = new HoverCards();
  private graph = new GraphCanvas();
  private resizeObserver: ResizeObserver | null = null;

  constructor(leaf: WorkspaceLeaf, private plugin: WayfinderPlugin) {
    super(leaf);
  }

  getViewType(): string {
    return VIEW_TYPE_WAYFINDER;
  }

  getDisplayText(): string {
    return "Wayfinder";
  }

  getIcon(): string {
    return "compass";
  }

  private pollTimer: number | null = null;
  private lastRenderKey: string | null = null;
  private edgeRaf = 0;
  /** updated_at per issue as of the previous render — drives change flashes. */
  private prevUpdated: Map<string, string> | null = null;
  /**
   * The graph canvas (graph mode) or canvas + sidebar split (hybrid), kept in the DOM
   * across data re-renders so the canvas updates in place instead of being rebuilt.
   */
  private graphArea: HTMLElement | null = null;
  /** Takeable (frontier) tickets as of the previous render — drives claim pulses. */
  private prevFrontier: Set<string> | null = null;
  /** The render in progress brings in newly synced data (not a filter or mode change). */
  private renderingSync = false;

  async onOpen(): Promise<void> {
    this.registerEvent(this.plugin.events.on("wayfinder:updated", () => this.onDataUpdated()));
    this.registerEvent(
      this.plugin.events.on("wayfinder:settings", () => {
        this.startPolling();
        this.render();
      }),
    );
    this.startPolling();
    this.registerZoomGestures();
    // Coming back from sleep/background: sync immediately if data is stale.
    this.registerDomEvent(window, "focus", () => {
      const fetchedAt = this.configuredRepos
        .map((repo) => this.plugin.snapshots[repo]?.fetchedAt)
        .filter((value): value is number => value !== undefined);
      const age = Date.now() - (fetchedAt.length > 0 ? Math.min(...fetchedAt) : 0);
      if (age > Math.max(0.5, this.plugin.settings.pollIntervalMinutes) * 60_000) {
        void this.plugin.sync(false);
      }
    });
    this.render();
    void this.plugin.sync(false);
  }

  /** Ctrl/Cmd+wheel (also trackpad pinch) on desktop; two-finger pinch on touch. */
  private registerZoomGestures(): void {
    this.registerDomEvent(
      this.contentEl,
      "wheel",
      (e: WheelEvent) => {
        if (!e.ctrlKey && !e.metaKey) return;
        if (this.graphMode) return; // the graph canvas handles its own zoom
        e.preventDefault();
        this.setZoom(this.zoom * (e.deltaY < 0 ? 1.08 : 1 / 1.08));
      },
      { passive: false },
    );

    const touches = new Map<number, { x: number; y: number }>();
    let pinchBase: { dist: number; zoom: number } | null = null;
    const dist = (): number => {
      const [a, b] = [...touches.values()];
      return Math.hypot(a.x - b.x, a.y - b.y);
    };
    this.registerDomEvent(this.contentEl, "pointerdown", (e: PointerEvent) => {
      if (e.pointerType !== "touch") return;
      touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      pinchBase = touches.size === 2 ? { dist: dist(), zoom: this.zoom } : null;
    });
    this.registerDomEvent(
      this.contentEl,
      "pointermove",
      (e: PointerEvent) => {
        if (e.pointerType !== "touch" || !touches.has(e.pointerId)) return;
        touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (pinchBase && touches.size === 2) {
          e.preventDefault();
          this.setZoom((pinchBase.zoom * dist()) / pinchBase.dist);
        }
      },
      { passive: false },
    );
    const endTouch = (e: PointerEvent): void => {
      touches.delete(e.pointerId);
      if (touches.size < 2) pinchBase = null;
    };
    this.registerDomEvent(this.contentEl, "pointerup", endTouch);
    this.registerDomEvent(this.contentEl, "pointercancel", endTouch);
  }

  async onClose(): Promise<void> {
    if (this.pollTimer !== null) window.clearInterval(this.pollTimer);
    window.cancelAnimationFrame(this.edgeRaf);
    this.hoverCards.clear();
    this.resizeObserver?.disconnect();
    this.graph.destroy();
  }

  private startPolling(): void {
    if (this.pollTimer !== null) window.clearInterval(this.pollTimer);
    this.pollTimer = window.setInterval(
      () => void this.plugin.sync(false),
      Math.max(0.5, this.plugin.settings.pollIntervalMinutes) * 60_000,
    );
    this.registerInterval(this.pollTimer);
  }

  /**
   * Re-render only when the data actually changed; otherwise just refresh the
   * sync-status text. A full render every poll would reset scroll and hover.
   */
  private onDataUpdated(): void {
    const key = this.snapshotKey();
    if (key === this.lastRenderKey) {
      this.updateSyncStatus();
      return;
    }
    // Only this render carries a sync's changes: the graph plays them back.
    this.renderingSync = true;
    try {
      this.render();
    } finally {
      this.renderingSync = false;
    }
  }

  private get configuredRepos(): string[] {
    return this.plugin.settings.repos.map((config) => config.repo);
  }

  /**
   * Pure read: names not currently configured are ignored (not erased, so a
   * re-added repo keeps its filter state), and with fewer than two repos the
   * filter is moot — everything shows, since the filter button is hidden too.
   */
  private get hiddenRepos(): Set<string> {
    const configuredRepos = this.configuredRepos;
    if (configuredRepos.length < 2) return new Set();
    const configured = new Set(configuredRepos);
    let stored: unknown = [];
    try {
      stored = JSON.parse(window.localStorage.getItem(HIDDEN_REPOS_KEY) ?? "[]");
    } catch {
      // Invalid local state resets to showing every repository.
    }
    return new Set(
      Array.isArray(stored)
        ? stored.filter((repo): repo is string => typeof repo === "string" && configured.has(repo))
        : [],
    );
  }

  private get shownRepos(): string[] {
    const hidden = this.hiddenRepos;
    return this.configuredRepos.filter((repo) => !hidden.has(repo));
  }

  private shownModel(): Model {
    return mergeModels(
      this.shownRepos.flatMap((repo) => {
        const snapshot = this.plugin.snapshots[repo];
        return snapshot ? [buildModel(snapshot)] : [];
      }),
    );
  }

  private toggleRepo(repo: string): void {
    const hidden = this.hiddenRepos;
    if (hidden.has(repo)) hidden.delete(repo);
    else hidden.add(repo);
    window.localStorage.setItem(HIDDEN_REPOS_KEY, JSON.stringify([...hidden]));
    this.render();
  }

  private showAllRepos(): void {
    window.localStorage.setItem(HIDDEN_REPOS_KEY, "[]");
    this.render();
  }

  private snapshotKey(): string {
    const shownRepos = this.shownRepos;
    const snapshots = shownRepos.map((repo) => {
      const snapshot = this.plugin.snapshots[repo];
      if (!snapshot) return [repo, null];
      return [
        repo,
        {
          fetchedAt: snapshot.fetchedAt,
          issues: snapshot.issues.map(
            (issue) =>
              `${issue.number}:${issue.updated_at}:${issue.state}:${issue.assignees.join(",")}`,
          ),
          parents: snapshot.parents,
          deps: snapshot.deps,
        },
      ];
    });
    return JSON.stringify({
      shownRepos,
      snapshots,
      errors: this.configuredRepos.map((repo) => [repo, this.plugin.errors[repo] ?? ""]),
      configError: this.plugin.configError,
      syncing: this.configuredRepos.some((repo) => this.plugin.snapshots[repo])
        ? undefined
        : this.plugin.syncing,
    });
  }

  private syncStatusText(
    model = this.shownModel(),
    shownCount = this.shownRepos.length,
  ): string {
    if (model.fetchedAt === 0) return "";
    const age = Date.now() - model.fetchedAt;
    const staleAfter = Math.max(0.5, this.plugin.settings.pollIntervalMinutes) * 3 * 60_000;
    // Keep the timestamp while a sync runs (the refresh icon spins instead): swapping in a
    // shorter "syncing…" changed the toolbar's width and made its right half re-wrap.
    const when = `synced ${relativeTime(model.fetchedAt)}${age > staleAfter ? " (stale)" : ""}`;
    const repoCount = this.configuredRepos.length;
    const prefix = repoCount > 1 ? `${shownCount}/${repoCount} repos · ` : "";
    return `${prefix}${model.totalIssues} issues · ${model.totalOpen} open · ${when}`;
  }

  private updateSyncStatus(): void {
    const el = this.contentEl.querySelector(".wf-sync-status");
    if (el instanceof HTMLElement) el.setText(this.syncStatusText());
    this.contentEl
      .querySelector(".wf-refresh-now")
      ?.toggleClass("is-syncing", this.plugin.syncing);
  }

  private scheduleEdges(): void {
    window.cancelAnimationFrame(this.edgeRaf);
    this.edgeRaf = window.requestAnimationFrame(() =>
      drawAllEdges(this.contentEl, this.plugin.snapshots),
    );
  }

  /** Make a card keyboard-operable: tabbable, Enter/Space activates. */
  private makeInteractive(el: HTMLElement, activate: () => void): void {
    el.setAttr("tabindex", "0");
    el.setAttr("role", "button");
    el.addEventListener("click", (e: MouseEvent) => {
      if (e.target instanceof Element && e.target.closest(".wf-actions")) return;
      activate();
    });
    el.addEventListener("keydown", (e: KeyboardEvent) => {
      if (e.target !== el) return;
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        activate();
      }
    });
  }

  private render(): void {
    const root = this.contentEl;
    const scrollTop = root.scrollTop;
    const sideScrollTop = root.querySelector<HTMLElement>(".wf-graph-side")?.scrollTop ?? 0;
    const graphMode = this.graphMode;
    const mapScrollLeft = new Map<string, number>();
    for (const scroller of Array.from(root.querySelectorAll<HTMLElement>(".wf-tree-scroll"))) {
      const mapKey = scroller.dataset.mapKey;
      if (mapKey) mapScrollLeft.set(mapKey, scroller.scrollLeft);
    }
    // Ticket selection is not available on graph nodes.
    if (graphMode) this.selectionMode = false;
    this.lastRenderKey = this.snapshotKey();
    // Everything is rebuilt except a graph area of the same mode, which stays put.
    const keptArea =
      graphMode && this.graphArea?.dataset.mode === this.mode ? this.graphArea : null;
    for (const child of Array.from(root.childNodes)) if (child !== keptArea) child.remove();
    this.graphArea = keptArea;
    root.addClass("wayfinder-view");
    root.classList.toggle("wf-selecting", this.selectionMode);
    root.classList.toggle("wf-graph-mode", graphMode);
    root.classList.toggle("wf-graph-still", graphMode && !this.graphAnimate);
    this.hoverCards.clearIfDetached();
    this.resizeObserver?.disconnect();
    this.resizeObserver = new ResizeObserver(() => {
      this.scheduleEdges();
      this.positionSelectBar();
    });
    this.resizeObserver.observe(root);

    const configuredRepos = this.configuredRepos;
    const configuredSnapshots = configuredRepos.filter((repo) => this.plugin.snapshots[repo]);
    if (configuredSnapshots.length === 0) {
      this.dropGraphArea();
      const empty = root.createDiv({ cls: "wf-empty" });
      if (this.plugin.syncing) {
        empty.setText("Syncing…");
        return;
      }
      const errors = this.errorLines();
      if (this.plugin.configError) {
        empty.createDiv({ text: this.plugin.configError, cls: "wf-error" });
      } else if (errors.length > 0) {
        for (const error of errors) empty.createDiv({ text: error, cls: "wf-error" });
      } else {
        empty.createDiv({ text: "No data yet. Configure Settings → Wayfinder, then sync." });
      }
      const btn = empty.createEl("button", { text: "Sync now", cls: "wf-sync-now" });
      btn.addEventListener("click", () => void this.plugin.sync(true));
      return;
    }

    if (configuredRepos.length > 0 && this.shownRepos.length === 0) {
      this.dropGraphArea();
      const model = mergeModels([]);
      renderToolbar(root, model, this.toolbarControls(model));
      root.createDiv({
        cls: "wf-empty",
        text: "All repos hidden — use the repo filter to show one.",
      });
      return;
    }

    const model = this.shownModel();
    const requestedMapKey = this.selectedMapKey;
    const projection = projectView(model, {
      selectedMapKey: requestedMapKey,
      showCompletedMaps: this.showCompletedMaps,
      // The graph always shows resolved tickets: they are the hubs' inner ring.
      incompleteTicketsOnly: graphMode ? false : this.incompleteTicketsOnly,
    });
    if (requestedMapKey !== null && projection.selectedMapKey === null) {
      window.localStorage.removeItem(SELECTED_MAP_KEY);
    }
    const visibleModel = projection.model;
    if (
      projection.selectedMapKey !== null &&
      !this.collapsedOverride.has(projection.selectedMapKey)
    ) {
      this.collapsedOverride.set(projection.selectedMapKey, false);
    }
    this.pruneSelection(visibleModel);
    const anyExpanded = visibleModel.maps.some(
      (map) =>
        !(this.collapsedOverride.get(issueKey(map.repo, map.issue.number)) ??
          map.issue.state === "closed"),
    );
    renderToolbar(
      root,
      model,
      this.toolbarControls(model, visibleModel, projection.selectedMapKey, anyExpanded),
    );
    if (this.plugin.configError) {
      root.createDiv({ text: this.plugin.configError, cls: "wf-error" });
    }
    for (const error of this.errorLines()) root.createDiv({ text: error, cls: "wf-error" });
    if (graphMode) {
      this.renderGraph(root, visibleModel, sideScrollTop);
      if (this.selectionMode) this.renderSelectBar(root, visibleModel);
      this.rememberUpdated(model);
      return;
    }
    const zoomWrap = root.createDiv({ cls: "wf-zoom" });
    zoomWrap.setCssStyles({ zoom: String(this.zoom) });
    if (visibleModel.orphans.length > 0) this.renderOrphans(zoomWrap, visibleModel.orphans);
    for (const map of visibleModel.maps) this.renderMap(zoomWrap, map);
    if (visibleModel.maps.length === 0) {
      zoomWrap.createDiv({
        cls: "wf-empty",
        text: this.showCompletedMaps
          ? "No maps found."
          : "No active maps. Show completed maps to view completed work.",
      });
    }
    if (this.selectionMode) this.renderSelectBar(root, visibleModel);

    root.scrollTop = scrollTop;
    for (const scroller of Array.from(root.querySelectorAll<HTMLElement>(".wf-tree-scroll"))) {
      const scrollLeft = mapScrollLeft.get(scroller.dataset.mapKey ?? "");
      if (scrollLeft !== undefined) scroller.scrollLeft = scrollLeft;
    }
    this.rememberUpdated(model);
    // Edges need final geometry — draw after layout settles.
    this.scheduleEdges();
  }

  private rememberUpdated(model: Model): void {
    this.prevFrontier = new Set(
      [...model.maps.flatMap((map) => map.tickets), ...model.orphans]
        .filter((ticket) => ticket.frontier)
        .map((ticket) => issueKey(ticket.repo, ticket.issue.number)),
    );
    this.prevUpdated = new Map(
      this.shownRepos.flatMap((repo) =>
        (this.plugin.snapshots[repo]?.issues ?? []).map((issue) => [
          issueKey(repo, issue.number),
          issue.updated_at,
        ]),
      ),
    );
  }

  // ── graph ────────────────────────────────────────────────────────────────

  private dropGraphArea(): void {
    this.graphArea?.remove();
    this.graphArea = null;
  }

  private renderGraph(root: HTMLElement, model: Model, sideScrollTop: number): void {
    if (model.maps.length === 0 && model.orphans.length === 0) {
      this.dropGraphArea();
      root.createDiv({
        cls: "wf-empty",
        text: this.showCompletedMaps
          ? "No maps found."
          : "No active maps. Show completed maps to view completed work.",
      });
      return;
    }
    const hybrid = this.mode === "hybrid";
    let area = this.graphArea;
    if (area) {
      // The toolbar and notices were rebuilt after the kept area; move them back above it.
      while (area.nextSibling) root.insertBefore(area.nextSibling, area);
    } else {
      area = root.createDiv({ cls: hybrid ? "wf-graph-hybrid" : "wf-graph-host" });
      area.dataset.mode = this.mode;
      if (hybrid) {
        area.createDiv({ cls: "wf-graph-host" });
        area.createDiv({ cls: "wf-graph-side" });
      }
      this.graphArea = area;
    }
    const host = hybrid ? area.querySelector<HTMLElement>(":scope > .wf-graph-host")! : area;
    if (hybrid) {
      const side = area.querySelector<HTMLElement>(":scope > .wf-graph-side")!;
      // A kept sidebar holds its own scroll position; a new one restores the last one.
      const anchor = side.scrollTop > 0 ? scrollAnchor(side) : null;
      const freshSide = !side.hasChildNodes();
      side.empty();
      this.hoverCards.clearIfDetached();
      for (const map of model.maps) {
        const heading = side.createDiv({
          cls: "wf-pane-heading",
          text: `#${map.issue.number} ${map.issue.title}`,
        });
        heading.dataset.anchor = `map:${issueKey(map.repo, map.issue.number)}`;
        renderList(side, map, this.ticketCardOptions());
      }
      if (anchor) restoreScrollAnchor(side, anchor);
      else if (freshSide) side.scrollTop = sideScrollTop;
    }
    this.graph.mount(host, model.maps, model.orphans, {
      app: this.app,
      plugin: this.plugin,
      hoverCards: this.hoverCards,
      selectionMode: this.selectionMode,
      animate: this.graphAnimate,
      fromSync: this.renderingSync,
      selected: (ticket) => this.selectedIssues.has(issueKey(ticket.repo, ticket.issue.number)),
      changed: (node) => {
        const issue = node.ticket ? node.ticket.issue : node.map?.issue;
        return issue ? this.changedSinceLastRender(node.repo, issue) : false;
      },
      claimedSinceLastRender: (ticket) =>
        ticket.issue.state === "open" &&
        ticket.issue.assignees.length > 0 &&
        (this.prevFrontier?.has(issueKey(ticket.repo, ticket.issue.number)) ?? false),
      select: (ticket) => this.toggleTicketSelection(ticket),
    });
  }

  /** True when this issue is new or changed since the previous render. */
  private changedSinceLastRender(repo: string, issue: RawIssue): boolean {
    if (!this.prevUpdated) return false; // first render — nothing to compare
    return this.prevUpdated.get(issueKey(repo, issue.number)) !== issue.updated_at;
  }

  private toggleAllMaps(model: Model, anyExpanded: boolean): void {
    for (const map of model.maps) {
      this.collapsedOverride.set(issueKey(map.repo, map.issue.number), anyExpanded);
    }
    this.render();
  }

  private toolbarControls(
    model: Model,
    visibleModel = model,
    selectedMapKey: string | null = null,
    anyExpanded = false,
  ): ToolbarControls {
    const shown = new Set(this.shownRepos);
    return {
      syncStatusText: this.syncStatusText(model, shown.size),
      selectionMode: this.selectionMode,
      mode: this.mode,
      graphMode: this.graphMode,
      animate: this.graphAnimate,
      zoom: this.zoom,
      anyExpanded,
      mapChoices: this.mapChoices(model),
      selectedMapKey,
      showCompletedMaps: this.showCompletedMaps,
      incompleteTicketsOnly: this.incompleteTicketsOnly,
      repos: this.configuredRepos.map((repo) => ({ repo, shown: shown.has(repo) })),
      toggleSelectionMode: () => this.toggleSelectionMode(),
      toggleAnimate: () => this.toggleGraphAnimate(),
      toggleAllMaps: (expanded: boolean) => this.toggleAllMaps(visibleModel, expanded),
      setZoom: (zoom: number) => (this.graphMode ? this.graph.fit() : this.setZoom(zoom)),
      respreadMaps: () => this.graph.respread(),
      adjustZoom: (factor: number) =>
        this.graphMode ? this.graph.zoomBy(factor) : this.setZoom(this.zoom * factor),
      setMode: (mode: ViewMode) => this.setViewMode(mode),
      setSelectedMap: (key: string | null) => this.setSelectedMap(key),
      setShowCompletedMaps: (show: boolean) => this.setShowCompletedMaps(show),
      setIncompleteTicketsOnly: (onlyIncomplete: boolean) =>
        this.setIncompleteTicketsOnly(onlyIncomplete),
      toggleRepo: (repo: string) => this.toggleRepo(repo),
      showAllRepos: () => this.showAllRepos(),
      syncing: this.plugin.syncing,
      refresh: () => void this.plugin.sync(true),
    };
  }

  private mapChoices(model: Model): MapChoice[] {
    const eligible = this.showCompletedMaps
      ? model.maps
      : model.maps.filter((map) => map.issue.state === "open");
    const multipleRepos = new Set(model.maps.map((map) => map.repo)).size > 1;
    return eligible.map((map) => ({
      key: issueKey(map.repo, map.issue.number),
      label: `${multipleRepos ? `${map.repo} · ` : ""}#${map.issue.number} ${map.issue.title}${
        map.issue.state === "closed" ? " (completed)" : ""
      }`,
    }));
  }

  private errorLines(): string[] {
    const prefixRepo = this.configuredRepos.length > 1;
    return this.configuredRepos.flatMap((repo) => {
      const error = this.plugin.errors[repo];
      return error ? [`${prefixRepo ? `${repo} — ` : ""}${error}`] : [];
    });
  }

  private setViewMode(mode: ViewMode): void {
    this.mode = mode;
    this.render();
  }

  private setSelectedMap(key: string | null): void {
    if (key) {
      window.localStorage.setItem(SELECTED_MAP_KEY, key);
      this.collapsedOverride.set(key, false);
    } else {
      window.localStorage.removeItem(SELECTED_MAP_KEY);
    }
    this.render();
  }

  private setShowCompletedMaps(show: boolean): void {
    window.localStorage.setItem(SHOW_COMPLETED_MAPS_KEY, String(show));
    this.render();
  }

  private setIncompleteTicketsOnly(onlyIncomplete: boolean): void {
    window.localStorage.setItem(INCOMPLETE_TICKETS_ONLY_KEY, String(onlyIncomplete));
    this.render();
  }

  private toggleGraphAnimate(): void {
    window.localStorage.setItem(GRAPH_ANIMATE_KEY, String(!this.graphAnimate));
    this.render();
  }

  private toggleSelectionMode(): void {
    this.selectionMode = !this.selectionMode;
    this.render();
  }

  private pruneSelection(model: Model): void {
    const frontier = new Set(
      model.maps.flatMap((map) =>
        map.tickets
          .filter((ticket) => ticket.frontier)
          .map((ticket) => issueKey(ticket.repo, ticket.issue.number)),
      ),
    );
    for (const key of this.selectedIssues) {
      if (!frontier.has(key)) this.selectedIssues.delete(key);
    }
  }

  private selectedTickets(model: Model): Ticket[] {
    return model.maps.flatMap((map) =>
      map.tickets.filter(
        (ticket) =>
          ticket.frontier && this.selectedIssues.has(issueKey(ticket.repo, ticket.issue.number)),
      ),
    );
  }

  private toggleTicketSelection(ticket: Ticket): void {
    const key = issueKey(ticket.repo, ticket.issue.number);
    if (this.selectedIssues.has(key)) {
      this.selectedIssues.delete(key);
    } else {
      this.selectedIssues.add(key);
    }
    this.render();
  }

  private renderSelectBar(root: HTMLElement, model: Model): void {
    const selected = this.selectedTickets(model);
    const bar = root.createDiv({ cls: "wf-selectbar" });
    bar.createSpan({ cls: "wf-select-count", text: `${selected.length} selected` });

    const commands = bar.createEl("button", { text: "Copy commands", cls: "mod-cta" });
    commands.disabled = selected.length === 0;
    commands.addEventListener("click", () => {
      void this.preflightAndCopy(
        selected,
        [commands, checklist],
        (ticket) =>
          this.plugin.settings.copyTemplate.replace("{url}", ticket.issue.html_url),
      );
    });

    const checklist = bar.createEl("button", { text: "Copy checklist" });
    checklist.disabled = selected.length === 0;
    checklist.addEventListener("click", () => {
      void this.preflightAndCopy(
        selected,
        [commands, checklist],
        (ticket) =>
          `- [ ] /wayfinder ${ticket.issue.html_url} — #${ticket.issue.number} ${ticket.issue.title} (${ticket.type}, ${ticket.mode})`,
      );
    });

    const clear = bar.createEl("button", { text: "Clear" });
    clear.disabled = selected.length === 0;
    clear.addEventListener("click", () => {
      this.selectedIssues.clear();
      this.render();
    });

    const done = bar.createEl("button", { text: "Done" });
    done.addEventListener("click", () => this.toggleSelectionMode());
    this.positionSelectBar();
  }

  private async preflightAndCopy(
    selected: Ticket[],
    buttons: HTMLButtonElement[],
    lineFor: (ticket: Ticket) => string,
  ): Promise<void> {
    for (const button of buttons) button.disabled = true;
    try {
      const results = new Array<{ ticket: Ticket; result: TakeableVerification }>(selected.length);
      let next = 0;
      const workers = Array.from({ length: Math.min(5, selected.length) }, async () => {
        for (let index = next++; index < selected.length; index = next++) {
          const ticket = selected[index];
          results[index] = {
            ticket,
            result: await this.plugin.verifyTakeable(ticket.repo, ticket.issue.number),
          };
        }
      });
      await Promise.all(workers);

      const verified = results.filter(({ result }) => result.status === "ok");
      const excluded = results
        .filter(({ result }) => result.status !== "ok")
        .map(({ ticket, result }) => {
          const reason =
            result.status === "lost"
              ? result.warning
                  .replace(/^#\d+ was /, "")
                  .replace(/ since the last sync$/, "")
              : "couldn't verify";
          return `#${ticket.issue.number} (${reason})`;
        });
      const suffix = excluded.length > 0 ? ` · excluded ${excluded.join(", ")}` : "";
      if (verified.length === 0) {
        new Notice(`Nothing copied${suffix}`);
        return;
      }

      const text = verified.map(({ ticket }) => lineFor(ticket)).join("\n");
      await navigator.clipboard.writeText(text).then(
        () => new Notice(`Copied ${verified.length}${suffix}`),
        () => new Notice("Copy failed — clipboard unavailable"),
      );
    } finally {
      for (const button of buttons) button.disabled = selected.length === 0;
    }
  }

  private positionSelectBar(): void {
    const bar = this.contentEl.querySelector<HTMLElement>(".wf-selectbar");
    if (!bar) return;
    const rect = this.contentEl.getBoundingClientRect();
    bar.setCssStyles({
      left: `${rect.left + rect.width / 2}px`,
      bottom: `${Math.max(8, window.innerHeight - rect.bottom + 12)}px`,
      maxWidth: `${Math.max(0, rect.width - 32)}px`,
    });
  }

  // ── orphans ──────────────────────────────────────────────────────────────

  private renderOrphans(root: HTMLElement, orphans: Ticket[]): void {
    const box = root.createDiv({ cls: "wf-orphans" });
    box.createDiv({
      cls: "wf-orphans-title",
      text: `⚠ ${orphans.length} wayfinder ticket(s) not attached to any map`,
    });
    for (const t of orphans) {
      const row = box.createDiv({ cls: "wf-orphan-row" });
      const main = row.createDiv({ cls: "wf-card-main wf-orphan-main" });
      main.setAttr("aria-label", `#${t.issue.number} ${t.issue.title}`);
      main.createSpan({ cls: "wf-num", text: `#${t.issue.number}` });
      main.createSpan({ text: t.issue.title });
      main.createSpan({
        cls: "wf-orphan-why",
        text: t.parent === null ? "no “Part of #N” line" : `parent #${t.parent} is not a map`,
      });
      this.makeInteractive(main, () => new TicketModal(this.app, this.plugin, t, null).open());
    }
  }

  // ── map + tree ───────────────────────────────────────────────────────────

  private renderMap(root: HTMLElement, map: MapTree): void {
    const isClosed = map.issue.state === "closed";
    const mapKey = issueKey(map.repo, map.issue.number);
    const collapsed = this.collapsedOverride.get(mapKey) ?? isClosed;
    const expanded = !collapsed;
    const section = root.createDiv({ cls: "wf-map-section" });

    const head = section.createDiv({ cls: "wf-mapcard" });
    const chevron = head.createEl("button", {
      cls: "wf-chevron",
      attr: { "aria-label": expanded ? "Collapse map" : "Expand map" },
    });
    setIcon(chevron, expanded ? "chevron-down" : "chevron-right");
    chevron.addEventListener("click", (e) => {
      e.stopPropagation();
      this.collapsedOverride.set(mapKey, expanded);
      this.render();
    });

    const headMain = head.createDiv({ cls: "wf-card-main wf-mapcard-main" });
    headMain.setAttr("aria-label", `#${map.issue.number} ${map.issue.title}`);
    const row1 = headMain.createDiv({ cls: "wf-row1" });
    row1.createSpan({ cls: "wf-num", text: `#${map.issue.number}` });
    row1.createSpan({ cls: "wf-type wf-type-map", text: "map" });
    if (isClosed) row1.createSpan({ cls: "wf-map-done", text: "✓ complete" });
    headMain.createDiv({ cls: "wf-map-title", text: map.issue.title });
    const prog = headMain.createDiv({ cls: "wf-progress" });
    prog.createSpan({ text: `${map.resolved} / ${map.total} resolved` });
    const bar = prog.createDiv({ cls: "wf-bar" });
    const pct = map.total ? Math.round((map.resolved / map.total) * 100) : 0;
    bar.createDiv({ cls: "wf-bar-fill" }).setCssStyles({ width: `${pct}%` });
    const openTickets = map.tickets.filter((ticket) => ticket.issue.state === "open");
    if (!isClosed && openTickets.length > 0) {
      const takeable = openTickets.filter((ticket) => ticket.frontier).length;
      const blocked = openTickets.filter(
        (ticket) => ticket.unverified || ticket.openBlockers.length > 0,
      ).length;
      const claimed = openTickets.filter(
        (ticket) =>
          !ticket.unverified &&
          ticket.openBlockers.length === 0 &&
          ticket.issue.assignees.length > 0,
      ).length;
      const stats = [
        takeable > 0 ? `${takeable} takeable` : "",
        blocked > 0 ? `${blocked} blocked` : "",
        claimed > 0 ? `${claimed} claimed` : "",
      ].filter(Boolean);
      if (stats.length > 0) {
        headMain.createDiv({ cls: "wf-map-stats", text: stats.join(" · ") });
      }
    }

    if (this.changedSinceLastRender(map.repo, map.issue)) head.addClass("wf-changed");
    addIconActions(head, map.repo, map.issue, this.plugin, () =>
      new TicketModal(this.app, this.plugin, null, map).open(),
    );
    this.makeInteractive(headMain, () => {
      this.collapsedOverride.set(mapKey, expanded);
      this.render();
    });
    this.hoverCards.attach(head, null, map);

    if (!expanded) return;
    if (map.tickets.length === 0) {
      section.createDiv({
        cls: "wf-no-tickets",
        text:
          this.incompleteTicketsOnly && map.total > 0
            ? "No incomplete tickets."
            : "No tickets attached yet.",
      });
      return;
    }

    if (this.mode === "list") {
      renderList(section, map, this.ticketCardOptions());
      return;
    }

    // Graph and hybrid render through renderGraph; only tree reaches here.
    const tree = renderTree(section, map, this.ticketCardOptions());
    this.resizeObserver?.observe(tree);
  }

  private ticketCardOptions(): Omit<TicketCardOptions, "asRow"> {
    return {
      app: this.app,
      plugin: this.plugin,
      selectionMode: this.selectionMode,
      selected: (ticket) => this.selectedIssues.has(issueKey(ticket.repo, ticket.issue.number)),
      changed: (ticket) => this.changedSinceLastRender(ticket.repo, ticket.issue),
      makeInteractive: (element, activate) => this.makeInteractive(element, activate),
      attachHover: (element, ticket, map) => this.hoverCards.attach(element, ticket, map),
      select: (ticket) => this.toggleTicketSelection(ticket),
    };
  }

}

function storedBoolean(key: string, fallback: boolean): boolean {
  const value = window.localStorage.getItem(key);
  if (value === "true") return true;
  if (value === "false") return false;
  return fallback;
}

interface ScrollAnchor {
  /** Candidate anchors in the order they appeared, each with its offset from the top. */
  candidates: { key: string; offset: number }[];
}

/**
 * The first few `[data-anchor]` elements visible at the top of `scroller`, so a re-render
 * can keep them where they were instead of restoring a raw pixel offset (which shifts
 * when cards above regroup). Several candidates, because the first may itself move.
 */
function scrollAnchor(scroller: HTMLElement): ScrollAnchor {
  const top = scroller.getBoundingClientRect().top;
  const candidates: { key: string; offset: number }[] = [];
  for (const el of Array.from(scroller.querySelectorAll<HTMLElement>("[data-anchor]"))) {
    const rect = el.getBoundingClientRect();
    if (rect.bottom <= top) continue;
    candidates.push({ key: el.dataset.anchor ?? "", offset: rect.top - top });
    if (candidates.length >= 8) break;
  }
  return { candidates };
}

function restoreScrollAnchor(scroller: HTMLElement, anchor: ScrollAnchor): void {
  const top = scroller.getBoundingClientRect().top;
  for (const { key, offset } of anchor.candidates) {
    const el = scroller.querySelector<HTMLElement>(`[data-anchor="${CSS.escape(key)}"]`);
    if (!el) continue;
    scroller.scrollTop += el.getBoundingClientRect().top - top - offset;
    return;
  }
}
