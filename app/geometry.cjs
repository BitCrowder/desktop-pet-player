// Electron positions use logical screen coordinates (DIP). A native window
// rectangle may already have been rounded during a move on a scaled display.
// Only ever take x/y from it. The selected side, never the last measured side,
// defines both dimensions on every write.
function square({ x, y }, size, area) {
  const maxX = Math.max(area.x, area.x + area.width - size);
  const maxY = Math.max(area.y, area.y + area.height - size);
  return {
    x: Math.round(Math.max(area.x, Math.min(maxX, x))),
    y: Math.round(Math.max(area.y, Math.min(maxY, y))),
    width: size, height: size,
  };
}

// Corners on partial device pixels cause Windows to round the two edges
// outwards independently. Anchor on whole device pixels and draw the small
// remainder inside the transparent gutter, keeping one-DIP travel smooth.
function deviceGrid(scale) {
  for (const step of [1, 2, 4, 8]) {
    if (Math.abs(scale * step - Math.round(scale * step)) < 1e-6) return step;
  }
  return 1;
}

function align(value, start, length, origin, step) {
  const low = Math.ceil((start - origin) / step);
  const high = Math.floor((start + length - origin) / step);
  return high < low ? value : origin + step * Math.max(low, Math.min(high, Math.round((value - origin) / step)));
}

function place(window, position, size, area, display = {}) {
  const b = window.getBounds();
  const target = square(position, size, area);
  const step = deviceGrid(display.scaleFactor || 1);
  const origin = display.bounds || area;
  const next = { ...target,
    x: align(target.x, area.x, area.width - size, origin.x, step),
    y: align(target.y, area.y, area.height - size, origin.y, step),
  };
  if (next.x !== b.x || next.y !== b.y || size !== b.width || size !== b.height) {
    window.setBounds(next, false);
  }
  return { x: target.x - next.x, y: target.y - next.y };
}

function canvasPoint(point, bounds, size) {
  return {
    x: (point.x - bounds.x - (bounds.width - size) / 2) / size,
    y: (point.y - bounds.y - (bounds.height - size) / 2) / size,
  };
}
module.exports = { square, place, canvasPoint };
