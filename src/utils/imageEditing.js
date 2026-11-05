export const DRAWING_COLORS = [
  ['red', '#ef4444'], ['amber', '#facc15'], ['green', '#22c55e'],
  ['blue', '#3b82f6'], ['black', '#111827'], ['white', '#ffffff'],
];

export function imagePoint(event, canvas) {
  const rect = canvas.getBoundingClientRect();
  return {
    x: Math.max(0, Math.min(canvas.width, (event.clientX - rect.left) * canvas.width / rect.width)),
    y: Math.max(0, Math.min(canvas.height, (event.clientY - rect.top) * canvas.height / rect.height)),
  };
}

export function cropBounds(start, end, width, height) {
  const x = Math.max(0, Math.min(width - 1, Math.floor(Math.min(start.x, end.x))));
  const y = Math.max(0, Math.min(height - 1, Math.floor(Math.min(start.y, end.y))));
  return {
    x, y,
    width: Math.max(1, Math.min(width - x, Math.ceil(Math.max(start.x, end.x)) - x)),
    height: Math.max(1, Math.min(height - y, Math.ceil(Math.max(start.y, end.y)) - y)),
  };
}

export function appendImageEdit(history, index, src) {
  // Drop the redo branch after a new edit and bound full-resolution snapshots.
  const next = [...history.slice(0, index + 1), src].slice(-30);
  return { history: next, index: next.length - 1 };
}
