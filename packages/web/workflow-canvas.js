/**
 * Facto — Zero-Dependency Interactive Diagrammatic Workflow Canvas
 * HTML Stage Nodes + Synced SVG Cubic Bezier & Loopback Edges + 60fps Pointer Drag/Wire/Pan/Zoom.
 * Designed strictly for Orca x Impeccable developer aesthetics.
 */

const NODE_W = 236;
const NODE_H = 122;
const TERM_W = 148;
const TERM_H = 74;
const GRID = 16;

function esc(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function snap(n) {
  return Math.round(n / GRID) * GRID;
}

/**
 * Computes clean left-to-right topological coordinates for all stages in a WorkflowConfig.
 */
export function computeAutoLayout(cfg) {
  const stages = cfg.stages || [];
  const edges = cfg.edges || [];
  const depth = new Map();

  // BFS topological depth starting from entryStageId along forward edges
  const queue = [];
  if (cfg.entryStageId) {
    depth.set(cfg.entryStageId, 0);
    queue.push(cfg.entryStageId);
  }
  while (queue.length > 0) {
    const cur = queue.shift();
    const d = depth.get(cur) ?? 0;
    for (const e of edges) {
      if (e.fromStageId !== cur) continue;
      if (e.condition === 'on_fail_retryable' || e.condition === 'on_exhausted') continue;
      if (e.toStageId.startsWith('__')) continue;
      if (!depth.has(e.toStageId)) {
        depth.set(e.toStageId, d + 1);
        queue.push(e.toStageId);
      }
    }
  }

  let maxD = depth.size > 0 ? Math.max(...depth.values()) : 0;
  for (const st of stages) {
    if (!depth.has(st.id)) {
      maxD += 1;
      depth.set(st.id, maxD);
    }
  }

  // Group by column depth
  const byCol = new Map();
  for (const st of stages) {
    const col = depth.get(st.id) ?? 0;
    if (!byCol.has(col)) byCol.set(col, []);
    byCol.get(col).push(st);
  }

  const startX = 224;
  const colGap = 296;
  const rowGap = 164;
  const baseY = 128;

  for (const [col, group] of byCol.entries()) {
    const totalH = (group.length - 1) * rowGap;
    group.forEach((st, rowIdx) => {
      st.position = {
        x: snap(startX + col * colGap),
        y: snap(baseY + rowIdx * rowGap - totalH / 2),
      };
    });
  }
  return cfg;
}

export function ensureStagePositions(cfg) {
  const missing = (cfg.stages || []).some(
    (s) => !s.position || typeof s.position.x !== 'number' || typeof s.position.y !== 'number',
  );
  if (missing) computeAutoLayout(cfg);
  return cfg;
}

/**
 * Fast client-side mirror of the server Tarjan SCC Static Graph Compiler for instant feedback.
 */
export function validateDraftGraph(cfg) {
  const errors = [];
  const enabled = (cfg.stages || []).filter((s) => s.enabled);
  const map = new Map(enabled.map((s) => [s.id, s]));
  const terminals = new Set(['__complete__', '__escalate__', '__failed__']);

  if (!map.has(cfg.entryStageId)) {
    errors.push({ code: 'MISSING_ENTRY', message: `Entry stage "${cfg.entryStageId}" is disabled or missing.` });
    return errors;
  }

  const adj = new Map();
  for (const id of map.keys()) adj.set(id, []);

  for (const e of cfg.edges || []) {
    if (!map.has(e.fromStageId)) continue;
    if (!terminals.has(e.toStageId) && !map.has(e.toStageId)) {
      errors.push({ code: 'UNKNOWN_EDGE_NODE', message: `Edge "${e.id}" targets disabled/unknown stage "${e.toStageId}".` });
      continue;
    }
    adj.get(e.fromStageId).push(e);
  }

  // Reachability
  const visited = new Set([cfg.entryStageId]);
  const q = [cfg.entryStageId];
  while (q.length) {
    const u = q.shift();
    for (const e of adj.get(u) || []) {
      if (!terminals.has(e.toStageId) && !visited.has(e.toStageId)) {
        visited.add(e.toStageId);
        q.push(e.toStageId);
      }
    }
  }
  for (const id of map.keys()) {
    if (!visited.has(id)) {
      errors.push({ code: 'UNREACHABLE_STAGE', message: `Stage "${map.get(id).name}" is unreachable from entry.` });
    }
  }

  // Terminal reachability
  const reachesTerminal = (start) => {
    const seen = new Set([start]);
    const st = [start];
    while (st.length) {
      const u = st.pop();
      for (const e of adj.get(u) || []) {
        if (terminals.has(e.toStageId)) return true;
        if (!seen.has(e.toStageId)) {
          seen.add(e.toStageId);
          st.push(e.toStageId);
        }
      }
    }
    return false;
  };
  if (!reachesTerminal(cfg.entryStageId)) {
    errors.push({ code: 'NO_TERMINAL_PATH', message: 'Workflow has no path reaching Shipped / Complete.' });
  }

  // Tarjan SCC bounded-cycle guard
  let idx = 0;
  const indices = new Map();
  const lowlink = new Map();
  const onStack = new Set();
  const stack = [];
  const sccs = [];

  const strongConnect = (v) => {
    indices.set(v, idx);
    lowlink.set(v, idx);
    idx += 1;
    stack.push(v);
    onStack.add(v);

    for (const e of adj.get(v) || []) {
      const w = e.toStageId;
      if (terminals.has(w)) continue;
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const comp = [];
      while (true) {
        const w = stack.pop();
        onStack.delete(w);
        comp.push(w);
        if (w === v) break;
      }
      if (comp.length > 1) sccs.push(comp);
      else {
        const self = (adj.get(v) || []).some((e) => e.toStageId === v);
        if (self) sccs.push(comp);
      }
    }
  };
  for (const id of map.keys()) {
    if (!indices.has(id)) strongConnect(id);
  }

  for (const comp of sccs) {
    const compSet = new Set(comp);
    const hasLoopCap = comp.some((id) => {
      const st = map.get(id);
      return st && st.maxLoops >= 1 && st.maxLoops <= 5;
    });
    const hasEscape = comp.some((id) =>
      (adj.get(id) || []).some((e) => e.condition === 'on_exhausted' && !compSet.has(e.toStageId)),
    );
    if (!hasLoopCap || !hasEscape) {
      errors.push({
        code: 'UNGUARDED_CYCLE',
        message: `Cycle [${comp.join(' → ')}] needs maxLoops ≤ 5 and an on_exhausted exit edge.`,
      });
    }
  }

  return errors;
}

function getCompletePosition(cfg) {
  const stages = cfg.stages || [];
  if (stages.length === 0) return { x: 560, y: 152 };
  const maxX = Math.max(...stages.map((s) => s.position?.x ?? 224));
  const rightmost = stages.find((s) => (s.position?.x ?? 0) === maxX);
  return {
    x: snap(maxX + NODE_W + 76),
    y: snap((rightmost?.position?.y ?? 128) + (NODE_H - TERM_H) / 2),
  };
}

function getStartPosition(cfg) {
  const entry = (cfg.stages || []).find((s) => s.id === cfg.entryStageId) || cfg.stages?.[0];
  return {
    x: 24,
    y: snap((entry?.position?.y ?? 128) + (NODE_H - TERM_H) / 2),
  };
}

function computeEdgeGeometry(fromPos, fromSize, toPos, toSize, condition) {
  const isLoop = condition === 'on_fail_retryable' || toPos.x + toSize.w * 0.5 < fromPos.x;

  if (isLoop) {
    // Smooth lower loopback arc underneath nodes
    const x1 = fromPos.x + fromSize.w / 2;
    const y1 = fromPos.y + fromSize.h;
    const x2 = toPos.x + toSize.w / 2;
    const y2 = toPos.y + toSize.h;
    const drop = Math.max(y1, y2) + 82;
    const path = `M ${x1} ${y1} C ${x1} ${drop}, ${x2} ${drop}, ${x2} ${y2}`;
    const labelX = (x1 + x2) / 2;
    const labelY = drop - 18;
    return { path, labelX, labelY, isLoop: true };
  }

  // Forward horizontal cubic Bezier (Right Pass handle -> Left In handle)
  const x1 = fromPos.x + fromSize.w;
  const y1 = fromPos.y + fromSize.h / 2;
  const x2 = toPos.x;
  const y2 = toPos.y + toSize.h / 2;
  const dx = Math.max(54, Math.abs(x2 - x1) * 0.48);
  const path = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
  return { path, labelX: (x1 + x2) / 2, labelY: (y1 + y2) / 2 - 11, isLoop: false };
}

function buildSvgEdgesMarkup(cfg, selectedEdgeId, draftWire) {
  const stages = cfg.stages || [];
  const stageMap = new Map(stages.map((s) => [s.id, s]));
  const startPos = getStartPosition(cfg);
  const completePos = getCompletePosition(cfg);

  let paths = '';

  // 1. Entry edge: PM Contract -> Entry Stage
  const entryStage = stageMap.get(cfg.entryStageId);
  if (entryStage?.position) {
    const geom = computeEdgeGeometry(
      startPos,
      { w: TERM_W, h: TERM_H },
      entryStage.position,
      { w: NODE_W, h: NODE_H },
      'on_pass',
    );
    paths += `<path class="wf-edge-line is-entry" d="${geom.path}" marker-end="url(#wf-arrow-muted)" />`;
  }

  // 2. Real configurable WorkflowConfig edges
  for (const edge of cfg.edges || []) {
    const fromSt = stageMap.get(edge.fromStageId);
    if (!fromSt?.position) continue;
    // Escape edges to __escalate__/__failed__ are shown neatly as node footer badges rather than tangling wires
    if (edge.toStageId === '__escalate__' || edge.toStageId === '__failed__') continue;

    let toPos;
    let toSize;
    if (edge.toStageId === '__complete__') {
      toPos = completePos;
      toSize = { w: TERM_W, h: TERM_H };
    } else {
      const toSt = stageMap.get(edge.toStageId);
      if (!toSt?.position) continue;
      toPos = toSt.position;
      toSize = { w: NODE_W, h: NODE_H };
    }

    const geom = computeEdgeGeometry(fromSt.position, { w: NODE_W, h: NODE_H }, toPos, toSize, edge.condition);
    const isSel = edge.id === selectedEdgeId;
    const tone =
      edge.condition === 'on_fail_retryable'
        ? 'is-fail'
        : edge.condition === 'on_exhausted'
          ? 'is-warn'
          : 'is-pass';
    const marker =
      isSel
        ? 'url(#wf-arrow-accent)'
        : edge.condition === 'on_fail_retryable'
          ? 'url(#wf-arrow-warn)'
          : 'url(#wf-arrow-ok)';

    const labelText =
      edge.condition === 'on_fail_retryable'
        ? `retry · max ${fromSt.maxLoops}`
        : edge.condition === 'on_pass'
          ? 'pass'
          : edge.condition;
    const pillW = Math.max(46, Math.round(labelText.length * 6.4 + 18));

    paths += `
      <g class="wf-edge-group ${isSel ? 'is-selected' : ''}" data-select-edge="${esc(edge.id)}">
        <path class="wf-edge-hit" d="${geom.path}" />
        <path class="wf-edge-line ${tone} ${isSel ? 'is-selected' : ''}" d="${geom.path}" marker-end="${marker}" />
        <g class="wf-edge-pill" transform="translate(${geom.labelX}, ${geom.labelY})">
          <rect x="${-pillW / 2}" y="-10" width="${pillW}" height="20" rx="4" />
          <text text-anchor="middle" dy="3.5">${esc(labelText)}</text>
        </g>
      </g>
    `;
  }

  // 3. Live dashed preview wire while dragging from an output port
  if (draftWire) {
    const dx = Math.max(40, Math.abs(draftWire.x2 - draftWire.x1) * 0.45);
    const d =
      draftWire.condition === 'on_fail_retryable'
        ? `M ${draftWire.x1} ${draftWire.y1} C ${draftWire.x1} ${draftWire.y1 + 70}, ${draftWire.x2} ${draftWire.y2 + 70}, ${draftWire.x2} ${draftWire.y2}`
        : `M ${draftWire.x1} ${draftWire.y1} C ${draftWire.x1 + dx} ${draftWire.y1}, ${draftWire.x2 - dx} ${draftWire.y2}, ${draftWire.x2} ${draftWire.y2}`;
    paths += `<path class="wf-edge-draft" d="${d}" />`;
  }

  return `
    <defs>
      <marker id="wf-arrow-ok" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
        <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="var(--ok)" />
      </marker>
      <marker id="wf-arrow-warn" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
        <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="var(--warn)" />
      </marker>
      <marker id="wf-arrow-accent" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
        <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="var(--accent)" />
      </marker>
      <marker id="wf-arrow-muted" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
        <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="var(--fg-subtle)" />
      </marker>
    </defs>
    ${paths}
  `;
}

/**
 * Renders the inner HTML of the diagrammatic Workflow Canvas surface.
 */
export function renderWorkflowCanvasMarkup(cfg, state) {
  ensureStagePositions(cfg);
  const startPos = getStartPosition(cfg);
  const completePos = getCompletePosition(cfg);
  const { panX, panY, zoom, selectedStageId, selectedEdgeId } = state;

  const nodesHtml = (cfg.stages || [])
    .map((st) => {
      const pos = st.position || { x: 224, y: 128 };
      const isSel = st.id === selectedStageId;
      const isEntry = st.id === cfg.entryStageId;
      const primary = st.agentBench?.[0];
      const gateText =
        st.exitGate?.mode === 'always_human'
          ? 'Human Gate'
          : st.exitGate?.mode === 'conditional_human'
            ? 'Risk Gate'
            : 'Auto';
      const subCount = (st.subagents || []).filter((s) => s.enabled).length;
      const checkCount = (st.preGateCommands || []).length;
      const hasEscape = (cfg.edges || []).some(
        (e) => e.fromStageId === st.id && e.condition === 'on_exhausted',
      );

      return `
        <div
          class="wf-node ${isSel ? 'is-selected' : ''} ${st.enabled ? '' : 'is-disabled'}"
          data-wf-node="${esc(st.id)}"
          style="left:${pos.x}px;top:${pos.y}px;width:${NODE_W}px;height:${NODE_H}px;"
        >
          <div class="wf-port wf-port-in" data-wf-port-in="${esc(st.id)}" title="Drop edge here to route into ${esc(st.name)}"></div>

          <div class="wf-node-head">
            <span class="row" style="gap:5px;">
              <span class="wf-kind-dot kind-${esc(st.kind)}"></span>
              <span class="font-mono subtle" style="font-size:10px;text-transform:uppercase;">${esc(st.kind)}</span>
              ${isEntry ? '<span class="tag accent" style="font-size:10px;padding:0 4px;">entry</span>' : ''}
            </span>
            <span class="tag ${st.exitGate?.mode === 'always_human' ? 'accent' : ''}" style="font-size:10px;padding:0 5px;">${esc(gateText)}</span>
          </div>

          <div class="wf-node-title">${esc(st.name)}</div>

          <div class="wf-node-meta font-mono">
            <span class="wf-model-clip">${esc(primary?.id || 'agy')} · ${esc(primary?.model || 'default')}</span>
          </div>

          <div class="wf-node-foot font-mono">
            <span>${subCount > 0 ? `${subCount} parallel` : 'single'}${checkCount > 0 ? ` · ${checkCount} pre-gate` : ''}</span>
            <span>${hasEscape ? '↻ esc' : `max ${st.maxLoops}`}</span>
          </div>

          <div
            class="wf-port wf-port-pass"
            data-wf-port-out="${esc(st.id)}"
            data-wf-cond="on_pass"
            title="Drag to connect on_pass → next stage"
          ></div>
          <div
            class="wf-port wf-port-fail"
            data-wf-port-out="${esc(st.id)}"
            data-wf-cond="on_fail_retryable"
            title="Drag to connect bounded retry/bounce loop"
          ></div>
        </div>
      `;
    })
    .join('');

  return `
    <div class="wf-canvas-viewport" id="wf-canvas-viewport">
      <div
        class="wf-canvas-world"
        id="wf-canvas-world"
        style="transform: translate(${panX}px, ${panY}px) scale(${zoom});"
      >
        <svg class="wf-svg-layer" id="wf-svg-layer" width="4000" height="2400">
          ${buildSvgEdgesMarkup(cfg, selectedEdgeId, null)}
        </svg>

        <div
          class="wf-terminal wf-terminal-start"
          style="left:${startPos.x}px;top:${startPos.y}px;width:${TERM_W}px;height:${TERM_H}px;"
        >
          <span class="font-mono subtle" style="font-size:10px;">TRIGGER</span>
          <strong>PM Contract</strong>
        </div>

        ${nodesHtml}

        <div
          class="wf-terminal wf-terminal-end"
          data-wf-node="__complete__"
          style="left:${completePos.x}px;top:${completePos.y}px;width:${TERM_W}px;height:${TERM_H}px;"
        >
          <div class="wf-port wf-port-in" data-wf-port-in="__complete__" title="Connect stage to complete & ship"></div>
          <span class="font-mono" style="font-size:10px;color:var(--ok);">TERMINAL</span>
          <strong>Shipped</strong>
        </div>
      </div>

      <div class="wf-canvas-hud">
        <button class="icon-btn" data-wf-zoom="-0.12" type="button" title="Zoom out" aria-label="Zoom out">−</button>
        <span class="font-mono subtle" style="font-size:11px;min-width:38px;text-align:center;">${Math.round(zoom * 100)}%</span>
        <button class="icon-btn" data-wf-zoom="0.12" type="button" title="Zoom in" aria-label="Zoom in">+</button>
        <span class="sep">|</span>
        <button class="btn ghost" style="height:24px;font-size:11px;" data-wf-action="fit" type="button">Fit</button>
        <button class="btn ghost" style="height:24px;font-size:11px;" data-wf-action="auto-layout" type="button">Auto-Layout</button>
      </div>

      <div class="wf-canvas-legend font-mono">
        <span><i class="wf-leg-dot ok"></i>Pass</span>
        <span><i class="wf-leg-dot warn"></i>Retry Loop</span>
        <span class="wf-leg-hint">Drag nodes · Drag ports to wire · Click edge to edit</span>
      </div>
    </div>
  `;
}

/**
 * Attaches smooth 60fps pointer interactions (node drag, port wiring, canvas pan, wheel zoom, edge click).
 * Mutates `state` and `cfg` directly during drag without triggering full DOM rebuilds.
 */
export function bindWorkflowCanvasInteractions(viewportEl, cfg, state, callbacks) {
  if (!viewportEl) return;
  const worldEl = viewportEl.querySelector('#wf-canvas-world');
  const svgEl = viewportEl.querySelector('#wf-svg-layer');
  if (!worldEl || !svgEl) return;

  const toWorldCoords = (clientX, clientY) => {
    const rect = viewportEl.getBoundingClientRect();
    return {
      x: (clientX - rect.left - state.panX) / state.zoom,
      y: (clientY - rect.top - state.panY) / state.zoom,
    };
  };

  const refreshEdgesLive = (draftWire = null) => {
    svgEl.innerHTML = buildSvgEdgesMarkup(cfg, state.selectedEdgeId, draftWire);
  };

  // Mouse wheel zoom centered smoothly around pointer
  viewportEl.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      const rect = viewportEl.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const prevZoom = state.zoom;
      const delta = e.deltaY > 0 ? -0.08 : 0.08;
      const nextZoom = Math.min(1.5, Math.max(0.5, Number((prevZoom + delta).toFixed(2))));
      if (nextZoom === prevZoom) return;
      state.panX = mx - ((mx - state.panX) / prevZoom) * nextZoom;
      state.panY = my - ((my - state.panY) / prevZoom) * nextZoom;
      state.zoom = nextZoom;
      worldEl.style.transform = `translate(${state.panX}px, ${state.panY}px) scale(${state.zoom})`;
      const hudPct = viewportEl.querySelector('.wf-canvas-hud span.font-mono');
      if (hudPct) hudPct.textContent = `${Math.round(nextZoom * 100)}%`;
    },
    { passive: false },
  );

  viewportEl.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    if (e.target.closest('.wf-canvas-hud')) return;

    // 1. Click an SVG edge to select it
    const edgeGroup = e.target.closest('[data-select-edge]');
    if (edgeGroup) {
      e.stopPropagation();
      callbacks.onSelectEdge(edgeGroup.getAttribute('data-select-edge'));
      return;
    }

    // 2. Drag from an Output Port to wire a new edge
    const outPort = e.target.closest('[data-wf-port-out]');
    if (outPort) {
      e.stopPropagation();
      const fromStageId = outPort.getAttribute('data-wf-port-out');
      const condition = outPort.getAttribute('data-wf-cond') || 'on_pass';
      const fromSt = (cfg.stages || []).find((s) => s.id === fromStageId);
      if (!fromSt?.position) return;

      const startPt =
        condition === 'on_fail_retryable'
          ? { x: fromSt.position.x + NODE_W / 2, y: fromSt.position.y + NODE_H }
          : { x: fromSt.position.x + NODE_W, y: fromSt.position.y + NODE_H / 2 };

      const onMove = (ev) => {
        const pt = toWorldCoords(ev.clientX, ev.clientY);
        refreshEdgesLive({ x1: startPt.x, y1: startPt.y, x2: pt.x, y2: pt.y, condition });
      };
      const cleanup = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
      };
      const onUp = (ev) => {
        cleanup();
        const dropEl = document.elementFromPoint(ev.clientX, ev.clientY);
        const targetNode = dropEl?.closest('[data-wf-node]');
        const targetId = targetNode?.getAttribute('data-wf-node');
        if (targetId && targetId !== fromStageId) {
          callbacks.onConnectEdge(fromStageId, targetId, condition);
        } else {
          refreshEdgesLive(null);
        }
      };
      const onCancel = () => {
        cleanup();
        refreshEdgesLive(null);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
      return;
    }

    // 3. Drag a Stage Node freely (snaps to 16px grid)
    const nodeEl = e.target.closest('[data-wf-node]');
    if (nodeEl) {
      const stageId = nodeEl.getAttribute('data-wf-node');
      if (stageId === '__complete__') return;
      e.stopPropagation();
      const stage = (cfg.stages || []).find((s) => s.id === stageId);
      if (!stage) return;

      const startX = e.clientX;
      const startY = e.clientY;
      const origX = stage.position?.x ?? 224;
      const origY = stage.position?.y ?? 128;
      let moved = false;

      const onMove = (ev) => {
        const dx = (ev.clientX - startX) / state.zoom;
        const dy = (ev.clientY - startY) / state.zoom;
        if (!moved && Math.hypot(dx, dy) < 4) return;
        moved = true;
        stage.position = {
          x: Math.max(176, snap(origX + dx)),
          y: Math.max(24, snap(origY + dy)),
        };
        nodeEl.style.left = `${stage.position.x}px`;
        nodeEl.style.top = `${stage.position.y}px`;
        // Also keep Start/Complete terminal anchors aligned smoothly
        if (stageId === cfg.entryStageId) {
          const startEl = worldEl.querySelector('.wf-terminal-start');
          if (startEl) {
            const sPos = getStartPosition(cfg);
            startEl.style.left = `${sPos.x}px`;
            startEl.style.top = `${sPos.y}px`;
          }
        }
        const completeEl = worldEl.querySelector('.wf-terminal-end');
        if (completeEl) {
          const cPos = getCompletePosition(cfg);
          completeEl.style.left = `${cPos.x}px`;
          completeEl.style.top = `${cPos.y}px`;
        }
        refreshEdgesLive(null);
      };
      const cleanup = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
      };
      const onUp = () => {
        cleanup();
        if (moved) {
          callbacks.onDirty();
        } else {
          callbacks.onSelectStage(stageId);
        }
      };
      const onCancel = () => {
        cleanup();
        stage.position = { x: origX, y: origY };
        nodeEl.style.left = `${origX}px`;
        nodeEl.style.top = `${origY}px`;
        if (stageId === cfg.entryStageId) {
          const startEl = worldEl.querySelector('.wf-terminal-start');
          if (startEl) {
            const sPos = getStartPosition(cfg);
            startEl.style.left = `${sPos.x}px`;
            startEl.style.top = `${sPos.y}px`;
          }
        }
        const completeEl = worldEl.querySelector('.wf-terminal-end');
        if (completeEl) {
          const cPos = getCompletePosition(cfg);
          completeEl.style.left = `${cPos.x}px`;
          completeEl.style.top = `${cPos.y}px`;
        }
        refreshEdgesLive(null);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
      return;
    }

    // 4. Drag empty canvas background to Pan
    const startPanX = state.panX;
    const startPanY = state.panY;
    const downX = e.clientX;
    const downY = e.clientY;
    let panned = false;
    viewportEl.classList.add('is-panning');

    const onMove = (ev) => {
      const dx = ev.clientX - downX;
      const dy = ev.clientY - downY;
      if (!panned && Math.hypot(dx, dy) < 4) return;
      panned = true;
      state.panX = startPanX + dx;
      state.panY = startPanY + dy;
      worldEl.style.transform = `translate(${state.panX}px, ${state.panY}px) scale(${state.zoom})`;
    };
    const cleanup = () => {
      viewportEl.classList.remove('is-panning');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
    };
    const onUp = () => {
      cleanup();
      if (!panned) {
        callbacks.onClearSelection();
      }
    };
    const onCancel = () => {
      cleanup();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
  });
}

export function fitWorkflowCanvas(viewportEl, cfg, state) {
  if (!viewportEl) return;
  ensureStagePositions(cfg);
  const rect = viewportEl.getBoundingClientRect();
  const startPos = getStartPosition(cfg);
  const completePos = getCompletePosition(cfg);
  const allX = [startPos.x, completePos.x + TERM_W, ...(cfg.stages || []).map((s) => (s.position?.x ?? 0) + NODE_W)];
  const allY = [startPos.y, completePos.y + TERM_H, ...(cfg.stages || []).map((s) => (s.position?.y ?? 0) + NODE_H + 64)];
  const minX = Math.min(startPos.x, ...(cfg.stages || []).map((s) => s.position?.x ?? 0));
  const minY = Math.min(startPos.y, ...(cfg.stages || []).map((s) => s.position?.y ?? 0));
  const contentW = Math.max(300, Math.max(...allX) - minX + 64);
  const contentH = Math.max(220, Math.max(...allY) - minY + 64);

  const zoom = Math.min(1.05, Math.max(0.55, Math.min((rect.width - 40) / contentW, (rect.height - 80) / contentH)));
  state.zoom = Number(zoom.toFixed(2));
  state.panX = Math.round((rect.width - contentW * state.zoom) / 2 - minX * state.zoom + 16);
  state.panY = Math.round((rect.height - contentH * state.zoom) / 2 - minY * state.zoom + 12);
}
