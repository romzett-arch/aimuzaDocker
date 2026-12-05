// Locates a seal or signature on a scan and trims empty margins. Pure mask logic, no image decoding.

// Marks smaller than this are dust: a period of a signature is larger at the analysis scale.
const MIN_AREA = 12;
// Neighbourhood between marks is measured on a grid of about this many cells along the larger side.
const CELLS = 64;

// Connected marks of the mask with their bounding boxes and the grid cells they cover.
function components(mask, width, height, cell, columns) {
  const labels = new Int32Array(mask.length), stack = new Int32Array(mask.length), list = [];
  let count = 0;
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || labels[start]) continue;
    const item = { area:0, minX:width, minY:height, maxX:-1, maxY:-1, cells:new Set() };
    let top = 0;
    stack[top++] = start;
    labels[start] = ++count;
    while (top) {
      const i = stack[--top], x = i % width, y = (i - x) / width;
      item.area++;
      item.cells.add(((y / cell) | 0) * columns + ((x / cell) | 0));
      if (x < item.minX) item.minX = x;
      if (x > item.maxX) item.maxX = x;
      if (y < item.minY) item.minY = y;
      if (y > item.maxY) item.maxY = y;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, ny = y + dy;
        if ((!dx && !dy) || nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        const next = ny * width + nx;
        if (mask[next] && !labels[next]) { labels[next] = count; stack[top++] = next; }
      }
    }
    list.push(item);
  }
  return list;
}

// A scanner leaves a dark line along the edge of the sheet. It is long, thin and lies in the edge band.
function edgeLine(item, width, height) {
  const long = Math.max(item.maxX - item.minX, item.maxY - item.minY) + 1;
  const thin = Math.min(item.maxX - item.minX, item.maxY - item.minY) + 1;
  const band = Math.max(2, Math.round(Math.max(width, height) * 0.02));
  const horizontal = item.maxY < band || item.minY >= height - band;
  const vertical = item.maxX < band || item.minX >= width - band;
  if (thin > band || long < 0.6 * (horizontal ? width : height)) return false;
  return horizontal || vertical;
}

// On a scan of a whole sheet such a line is an artifact wherever it lies: an edge, a ruler or the ruling
// of the paper. No seal or signature on a sheet of paper runs across half of it.
function ruling(item, width, height) {
  const long = Math.max(item.maxX - item.minX, item.maxY - item.minY) + 1;
  const thin = Math.min(item.maxX - item.minX, item.maxY - item.minY) + 1;
  return thin <= Math.max(2, Math.round(Math.max(width, height) * 0.02)) && long >= 0.5 * Math.max(width, height);
}

// Whether the cells of a mark come within reach of a cell the group covers.
function within(group, cells, reach, columns) {
  for (const index of cells) {
    const y = Math.floor(index / columns), x = index - y * columns;
    for (let dy = -reach; dy <= reach; dy++) for (let dx = -reach; dx <= reach; dx++) {
      if (group.has((y + dy) * columns + x + dx)) return true;
    }
  }
  return false;
}

// Bounding box of the group of marks that forms the facsimile, or null when the page has none.
// A drawing keeps its long strokes: an underline may belong to a signature that fills the picture.
export function inkRegion(mask, width, height, { scan = false } = {}) {
  const cell = Math.max(4, Math.round(Math.max(width, height) / CELLS)), columns = Math.ceil(width / cell) + 1;
  const marks = components(mask, width, height, cell, columns)
    .filter(item => item.area >= MIN_AREA && !edgeLine(item, width, height) && !(scan && ruling(item, width, height)));
  if (!marks.length) return null;
  const seed = marks.reduce((a, b) => a.area >= b.area ? a : b);
  const group = new Set(seed.cells), joined = new Set([seed]);
  const box = { minX:seed.minX, minY:seed.minY, maxX:seed.maxX, maxY:seed.maxY };
  // Neighbouring marks (letters inside a seal ring, detached strokes of a signature) join the group. Reach is
  // measured on the cells the marks cover, not on their bounding boxes: a long line far from the group
  // must not pass for a neighbour because its box is large.
  for (let grown = true; grown;) {
    grown = false;
    const reach = Math.max(1, Math.round(0.15 * Math.max(box.maxX - box.minX, box.maxY - box.minY) / cell));
    for (const item of marks) {
      if (joined.has(item) || !within(group, item.cells, reach, columns)) continue;
      joined.add(item);
      for (const index of item.cells) group.add(index);
      box.minX = Math.min(box.minX, item.minX); box.minY = Math.min(box.minY, item.minY);
      box.maxX = Math.max(box.maxX, item.maxX); box.maxY = Math.max(box.maxY, item.maxY);
      grown = true;
    }
  }
  return box;
}

// Bounding box of pixels above the threshold, or null when there are none.
export function opaqueBounds(alpha, width, height, minimum) {
  let minX = width, minY = height, maxX = -1, maxY = -1;
  for (let i = 0; i < alpha.length; i++) {
    if (alpha[i] <= minimum) continue;
    const x = i % width, y = (i - x) / width;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return maxX < 0 ? null : { minX, minY, maxX, maxY };
}
