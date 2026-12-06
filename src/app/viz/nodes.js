import * as d3 from 'd3';
import { nodeFill, nodeStroke, UNREACHABLE, isLightTheme } from './colors.js';
import { initials } from '../store/model.js';

// Fluent-style icon paths, 24x24 viewBox, one <symbol> per node type.
const ICONS = {
  user: 'M12 2.5a4.5 4.5 0 1 1 0 9 4.5 4.5 0 0 1 0-9ZM12 13c4.42 0 8 2.24 8 5v1.5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V18c0-2.76 3.58-5 8-5Z',
  group: 'M8.5 4a3.5 3.5 0 1 1 0 7 3.5 3.5 0 0 1 0-7Zm7 1a3 3 0 1 1 0 6 3 3 0 0 1 0-6ZM8.5 12.5c3.31 0 6 1.79 6 4v1.75a.75.75 0 0 1-.75.75h-10.5a.75.75 0 0 1-.75-.75V16.5c0-2.21 2.69-4 6-4Zm7 .5c2.49 0 4.5 1.5 4.5 3.35v1.4a.75.75 0 0 1-.75.75H15.9c.06-.24.1-.49.1-.75V16.5c0-1.25-.5-2.37-1.32-3.27.26-.15.53-.23.82-.23Z',
  role: 'M12 2l8 3v6c0 5-3.5 9.5-8 11-4.5-1.5-8-6-8-11V5l8-3Zm0 4.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5ZM12 13c-2.5 0-4.5 1.2-4.5 2.7v.8c1.2 1.6 2.8 2.8 4.5 3.4 1.7-.6 3.3-1.8 4.5-3.4v-.8c0-1.5-2-2.7-4.5-2.7Z',
  servicePrincipal: 'M4 4h7v7H4V4Zm9 0h7v7h-7V4ZM4 13h7v7H4v-7Zm9 0h7v7h-7v-7Z',
  attribute: 'M11.2 3a2 2 0 0 0-1.42.59L3.6 9.77a2 2 0 0 0 0 2.83l7.8 7.8a2 2 0 0 0 2.83 0l6.18-6.18A2 2 0 0 0 21 12.8V5a2 2 0 0 0-2-2h-7.8ZM16.5 6a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3Z'
};

export const NODE_RADIUS = { user: 16, group: 18, role: 17, servicePrincipal: 17, attribute: 19 };

export function radiusOf(node, isFocus) {
  return (NODE_RADIUS[node.type] ?? 16) * (isFocus ? 1.45 : 1);
}

/** Install per-type <symbol> icons and the shared avatar clipPath. */
export function installDefs(svg) {
  const defs = svg.append('defs');
  for (const [type, path] of Object.entries(ICONS)) {
    defs
      .append('symbol')
      .attr('id', `icon-${type}`)
      .attr('viewBox', '0 0 24 24')
      .append('path')
      .attr('d', path);
  }
  defs
    .append('clipPath')
    .attr('id', 'avatar-clip')
    .attr('clipPathUnits', 'objectBoundingBox')
    .append('circle')
    .attr('cx', 0.5)
    .attr('cy', 0.5)
    .attr('r', 0.5);

  // soft halo behind the focus ring
  const glow = defs
    .append('filter')
    .attr('id', 'glow')
    .attr('x', '-50%')
    .attr('y', '-50%')
    .attr('width', '200%')
    .attr('height', '200%');
  glow.append('feGaussianBlur').attr('in', 'SourceGraphic').attr('stdDeviation', 3).attr('result', 'blur');
  const merge = glow.append('feMerge');
  merge.append('feMergeNode').attr('in', 'blur');
  merge.append('feMergeNode').attr('in', 'SourceGraphic');
}

function iconContrast(fill) {
  if (fill === UNREACHABLE) return '#dce3ee';
  return d3.hcl(fill).l > 60 ? '#132036' : isLightTheme() ? '#f2f6fc' : '#dce3ee';
}

const TWEEN_MS = 400;

/** Which visual goes inside the circle; a change of variant rebuilds the glyph. */
function glyphVariant(d) {
  if (d.type === 'servicePrincipal' && d.photoUrl) return 'logo';
  if ((d.type === 'user' || d.type === 'group') && d.photoUrl) return 'photo';
  if (d.type === 'user' && d.hop <= 1 && d.hop !== Infinity) return 'initials';
  return 'icon';
}

/** Build the glyph at the type's base radius; drawNode scales it for the focus. */
function buildGlyph(glyph, d, r, fill, variant) {
  if (variant === 'logo') {
    // App logos are square marks, often on transparency: a light disc keeps
    // them legible in either theme, and an inset unclipped square (meet,
    // not slice) keeps their corners.
    glyph.append('circle')
      .attr('class', 'logo-plate')
      .attr('r', r - 1.5)
      .attr('fill', '#ffffff');
    const s = r * 1.3;
    glyph.append('image')
      .attr('href', d.photoUrl)
      .attr('x', -s / 2)
      .attr('y', -s / 2)
      .attr('width', s)
      .attr('height', s)
      .attr('preserveAspectRatio', 'xMidYMid meet');
  } else if (variant === 'photo') {
    glyph.append('image')
      .attr('href', d.photoUrl)
      .attr('x', -r)
      .attr('y', -r)
      .attr('width', r * 2)
      .attr('height', r * 2)
      .attr('clip-path', 'url(#avatar-clip)')
      .attr('preserveAspectRatio', 'xMidYMid slice');
  } else if (variant === 'initials') {
    // near nodes without photos get initials; farther ones get the icon
    glyph.append('text')
      .attr('class', 'node-initials')
      .attr('text-anchor', 'middle')
      .attr('dy', '0.35em')
      .attr('fill', iconContrast(fill))
      .attr('font-size', r * 0.75)
      .attr('font-weight', 600)
      .text(initials(d.label));
  } else {
    const s = r * 1.15;
    glyph.append('use')
      .attr('href', `#icon-${d.type}`)
      .attr('x', -s / 2)
      .attr('y', -s / 2)
      .attr('width', s)
      .attr('height', s)
      .attr('fill', iconContrast(fill));
  }
}

/**
 * Render/update node visuals inside each node <g>. Called on every store
 * change. Children persist across renders and tween to their new state, so a
 * context flip recolours and resizes smoothly instead of snapping. Only the
 * glyph is rebuilt, and only when its variant changes (a photo arrives, a hop
 * crosses the initials threshold).
 */
export function drawNode(selection, { focusId, maxHop }) {
  selection.each(function (d) {
    const g = d3.select(this);
    const isFocus = d.id === focusId;
    const r0 = NODE_RADIUS[d.type] ?? 16;
    const r = radiusOf(d, isFocus);
    const fill = nodeFill(d, maxHop);
    const first = g.select('circle.body').empty();

    // focus ring: always present, faded in or out
    g.selectAll('circle.focus-ring')
      .data([d])
      .join((enter) =>
        enter
          .append('circle')
          .attr('class', 'focus-ring')
          .attr('fill', 'none')
          .attr('stroke', '#4f8ef7')
          .attr('stroke-width', 2)
          .attr('stroke-dasharray', '3 3')
          .attr('opacity', 0)
      )
      .attr('filter', isFocus ? 'url(#glow)' : null) // blur only the live ring: a filter costs per node
      .transition('ring')
      .duration(TWEEN_MS)
      .attr('r', r + 5)
      .attr('opacity', isFocus ? 1 : 0);

    // body: radius and fill tween (d3 interpolates colour strings natively)
    const body = g
      .selectAll('circle.body')
      .data([d])
      .join((enter) =>
        enter.append('circle').attr('class', 'body').attr('r', r).attr('fill', fill).attr('stroke-width', 1.5)
      );
    (first ? body : body.transition('body').duration(TWEEN_MS))
      .attr('r', r)
      .attr('fill', fill)
      .attr('stroke', isFocus ? '#4f8ef7' : nodeStroke());

    // glyph: built once per variant at the base radius, scaled with the body
    const variant = glyphVariant(d);
    let glyph = g.select('g.glyph');
    if (glyph.empty() || glyph.attr('data-glyph') !== variant) {
      glyph.remove();
      glyph = g.insert('g', 'text.node-label').attr('class', 'glyph').attr('data-glyph', variant);
      buildGlyph(glyph, d, r0, fill, variant);
    } else {
      // an upsert can rename a node without changing its variant
      glyph.select('text.node-initials').text(initials(d.label));
      glyph
        .selectAll('text.node-initials, use')
        .transition('tint')
        .duration(TWEEN_MS)
        .attr('fill', iconContrast(fill));
    }
    (first ? glyph : glyph.transition('scale').duration(TWEEN_MS)).attr('transform', `scale(${r / r0})`);

    g.selectAll('text.node-label')
      .data([d])
      .join((enter) => enter.append('text').attr('class', 'node-label').attr('text-anchor', 'middle'))
      .attr('y', r + 13)
      .text(d.label.length > 24 ? d.label.slice(0, 23) + '…' : d.label);
  });
}
