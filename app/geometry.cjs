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

function place(window, position, size, area) {
  const b = window.getBounds();
  const next = square(position, size, area);
  if (next.x !== b.x || next.y !== b.y || size !== b.width || size !== b.height) {
    window.setBounds(next, false);
  }
}

function canvasPoint(point, bounds, size) {
  return {
    x: (point.x - bounds.x - (bounds.width - size) / 2) / size,
    y: (point.y - bounds.y - (bounds.height - size) / 2) / size,
  };
}
module.exports = { square, place, canvasPoint };
