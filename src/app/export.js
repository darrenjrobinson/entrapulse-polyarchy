// Export what's on the canvas: a PNG for tickets and access reviews, and the
// same graph as JSON. buildExportJson and exportBaseName are pure (unit-tested
// in tests/export.test.mjs); exportPng needs a browser.

const idOf = (endpoint) => (typeof endpoint === 'object' && endpoint ? endpoint.id : endpoint);

/** "polyarchy-<focus>-<yyyy-mm-dd>": a file name safe on every OS. */
export function exportBaseName(focusLabel, date = new Date()) {
  const slug = String(focusLabel ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  const day = date.toISOString().slice(0, 10);
  return slug ? `polyarchy-${slug}-${day}` : `polyarchy-${day}`;
}

/**
 * The graph as plain data. Photos are left out (they're large data URIs and
 * reloadable); unreached hops become null, since JSON has no Infinity.
 * explain is the last explain-access result shown, if it's still lit up.
 */
export function buildExportJson({ snapshot, explain = null, version = null, exportedAt = new Date() }) {
  const focus = snapshot.nodes.find((n) => n.id === snapshot.focusId);
  const out = {
    exportedAt: exportedAt.toISOString(),
    version,
    focus: focus ? { id: focus.id, type: focus.type, label: focus.label } : null,
    nodes: snapshot.nodes.map((n) => ({
      id: n.id,
      type: n.type,
      label: n.label,
      hop: Number.isFinite(n.hop) ? n.hop : null,
      data: n.data ?? {}
    })),
    edges: snapshot.edges.map((e) => ({
      id: e.id,
      source: idOf(e.source),
      target: idOf(e.target),
      kind: e.kind
    }))
  };
  if (explain && snapshot.highlight) {
    out.explain = {
      user: explain.user ?? null,
      target: explain.target ?? null,
      verdict: explain.verdict,
      paths: explain.paths ?? [],
      explanations: explain.explanations ?? [],
      notes: explain.notes ?? []
    };
  }
  return out;
}

// what the PNG needs from CSS: the stylesheet doesn't travel with a serialised SVG
const INLINE_PROPS = [
  'display', 'visibility', 'opacity',
  'fill', 'fill-opacity', 'stroke', 'stroke-opacity', 'stroke-width', 'stroke-dasharray',
  'stroke-linejoin', 'stroke-linecap', 'paint-order',
  'font-family', 'font-size', 'font-weight', 'text-anchor', 'dominant-baseline'
];
const MAX_SIDE = 8192; // stay under browsers' canvas limits

/**
 * Rasterise the graph to a PNG (base64, no data: prefix).
 * frame: { svg, viewport, bounds: {x, y, width, height} } from canvas.getExportFrame().
 * Styles are copied from the live elements, so the theme, legend filters and
 * explain highlight come out as they look; labels hidden by semantic zoom are
 * shown, since the image has room for them.
 */
export async function exportPng(frame, { background, scale = 2 } = {}) {
  const { svg, viewport, bounds } = frame;
  const zoomedOut = viewport.classList.contains('zoomed-out');
  viewport.classList.remove('zoomed-out'); // computed styles below see every label
  let clone;
  try {
    clone = svg.cloneNode(true);
    const live = svg.querySelectorAll('*');
    const copies = clone.querySelectorAll('*');
    for (let i = 0; i < live.length; i++) {
      // icon definitions inherit their paint from each <use> that draws them;
      // inlining the definitions' own computed (default black) fill would override it
      if (live[i].closest('defs')) continue;
      const cs = getComputedStyle(live[i]);
      const style = INLINE_PROPS.map((p) => `${p}:${cs.getPropertyValue(p)}`).join(';');
      copies[i].setAttribute('style', style);
    }
  } finally {
    if (zoomedOut) viewport.classList.add('zoomed-out');
  }

  const { x, y, width, height } = bounds;
  const k = Math.min(scale, MAX_SIDE / width, MAX_SIDE / height);
  const w = Math.max(1, Math.round(width * k));
  const h = Math.max(1, Math.round(height * k));
  clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  clone.setAttribute('viewBox', `${x} ${y} ${width} ${height}`);
  clone.setAttribute('width', String(w));
  clone.setAttribute('height', String(h));
  clone.querySelector('g.viewport')?.removeAttribute('transform');
  if (background) {
    const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    for (const [a, v] of Object.entries({ x, y, width, height, fill: background })) rect.setAttribute(a, String(v));
    clone.insertBefore(rect, clone.firstChild);
  }

  const markup = new XMLSerializer().serializeToString(clone);
  const img = new Image();
  img.decoding = 'sync';
  await new Promise((resolve, reject) => {
    img.onload = resolve;
    img.onerror = () => reject(new Error('Could not render the graph as an image'));
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}`;
  });
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  canvas.getContext('2d').drawImage(img, 0, 0, w, h);
  return canvas.toDataURL('image/png').split(',')[1];
}
