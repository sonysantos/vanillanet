const CIRCLE = (x, y, r) => `M${x - r} ${y}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0`;

const PATHS = {
  like: 'M3 11h4v10H3z M7 11l4-8a3 3 0 0 1 3 3v4h5.4a2 2 0 0 1 2 2.4l-1.4 7A2 2 0 0 1 18 21H7',
  flag: 'M5 22V3h14l-3.5 5 3.5 5H5',
  reply: 'M4 4h16a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H9l-5 4v-4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z',
  share: `${CIRCLE(6, 12, 3)} ${CIRCLE(18, 5, 3)} ${CIRCLE(18, 19, 3)} M8.6 10.5l6.8-4 M8.6 13.5l6.8 4`,
  block: `${CIRCLE(12, 12, 9)} M5.7 5.7l12.6 12.6`,
  delete: 'M4 7h16 M9 7V4h6v3 M6 7l1 13h10l1-13 M10 11v6 M14 11v6',
};

// Creates a decorative icon; the control that holds it needs its own label.
export function createIcon(name) {
  const namespace = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(namespace, 'svg');
  svg.setAttribute('class', `icon icon-${name}`);
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const path = document.createElementNS(namespace, 'path');
  path.setAttribute('d', PATHS[name]);
  svg.append(path);
  return svg;
}
