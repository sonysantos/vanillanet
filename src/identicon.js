let nextClipId = 0;

function createRandom(seed) {
  let state = seed >>> 0 || 0x9e3779b9;
  return () => {
    state += 0x6d2b79f5;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function seedFromNodeId(nodeId) {
  const hex = nodeId.startsWith('sha256:') ? nodeId.slice(7) : nodeId;
  if (!/^[a-f\d]{64}$/i.test(hex)) throw new TypeError('Node ID must contain a SHA-256 hash.');
  return Number.parseInt(hex.slice(0, 8), 16) ^ Number.parseInt(hex.slice(-8), 16);
}

function hueColor(hue, saturation, lightness, alpha = 1) {
  return `hsla(${Math.round(hue % 360)}, ${Math.round(saturation)}%, ${Math.round(lightness)}%, ${alpha})`;
}

function randomPath(random, hue, index) {
  const points = Array.from({ length: 4 }, () => ({
    x: Math.round(random() * 122 - 11),
    y: Math.round(random() * 122 - 11),
  }));
  const [a, b, c, d] = points;
  const opacity = (0.42 + random() * 0.48).toFixed(2);
  const fill = hueColor(hue + random() * 110 - 55, 90, 32 + random() * 34, Number(opacity));
  if (index % 3 === 0) {
    return `<path d="M ${a.x} ${a.y} C ${b.x} ${b.y}, ${c.x} ${c.y}, ${d.x} ${d.y} Q ${b.y} ${c.x}, ${a.x} ${a.y}Z" fill="${fill}"/>`;
  }
  if (index % 3 === 1) {
    return `<path d="M ${a.x} ${a.y} Q ${b.x} ${b.y}, ${c.x} ${c.y} T ${d.x} ${d.y}" fill="none" stroke="${fill}" stroke-width="${(2 + random() * 8).toFixed(1)}" stroke-linecap="round"/>`;
  }
  return `<path d="M ${a.x} ${a.y} C ${b.x} ${b.y}, ${c.x} ${c.y}, ${d.x} ${d.y} L ${b.x} ${b.y}Z" fill="${fill}"/>`;
}

export function createIdenticon(nodeId, { size = 36 } = {}) {
  const random = createRandom(seedFromNodeId(nodeId));
  const hue = Math.floor(random() * 360);
  const clipId = `vanilla-identicon-${nextClipId++}`;
  const shapes = [];

  // random paths
  for (let index = 0, count = 2 + Math.floor(random() * 3); index < count; index += 1) {
    shapes.push(randomPath(random, hue + index * 31, index));
  }

  // circles
  for (let index = 0, count = 1 + Math.floor(random() * 2); index < count; index += 1) {
    const cx = Math.round(random() * 100);
    const cy = Math.round(random() * 100);
    const radius = Math.round(8 + random() * 32);
    const fill = hueColor(hue + random() * 180, 95, 50 + random() * 22, 0.58 + random() * 0.35);
    shapes.push(`<circle cx="${cx}" cy="${cy}" r="${radius}" fill="${fill}"/>`);
  }

  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'author-identicon');
  svg.setAttribute('viewBox', '0 0 100 100');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', `Identicon for node ${nodeId}`);
  svg.setAttribute('focusable', 'false');
  svg.innerHTML = `<defs>
    <clipPath id="${clipId}"><circle cx="50" cy="50" r="49"/></clipPath>
    <radialGradient id="${clipId}-base" cx="30%" cy="25%" r="90%">
      <stop offset="0%" stop-color="${hueColor(hue + 45, 96, 68)}"/>
      <stop offset="100%" stop-color="${hueColor(hue - 35, 96, 25)}"/>
    </radialGradient>
  </defs>
  <g clip-path="url(#${clipId})">
    <rect width="100" height="100" fill="url(#${clipId}-base)"/>
    ${shapes.join('\n    ')}
    <circle cx="50" cy="50" r="48.5" fill="none" stroke="rgba(255,255,255,.62)" stroke-width="2"/>
  </g>`;
  return svg;
}
