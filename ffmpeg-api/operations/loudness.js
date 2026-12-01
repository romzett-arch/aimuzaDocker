function parseLoudnormJson(stderr) {
  const raw = (stderr || '').replace(/\r/g, '');
  const start = raw.indexOf('{');
  if (start === -1 || !raw.includes('input_i')) return null;

  let depth = 0;
  let end = start;
  for (let i = start; i < raw.length; i++) {
    if (raw[i] === '{') depth++;
    else if (raw[i] === '}') {
      depth--;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }

  return JSON.parse(raw.slice(start, end));
}

function safeNumber(value, fallback = null) {
  const parsed = typeof value === 'number' ? value : parseFloat(String(value));
  return Number.isFinite(parsed) ? parsed : fallback;
}

module.exports = { parseLoudnormJson, safeNumber };
