// JSON with comments and trailing commas: read it, and change it in place so the user's
// comments, order and formatting survive. Editors such as Zed and VS Code need this.

/** Parses to a tree of { type, start, end, value, props | items } nodes. Throws on bad input. */
function tree(text) {
  let i = 0;
  const fail = (m) => { throw new Error(`${m} at offset ${i}`); };
  const skip = () => {
    for (;;) {
      if (/[\s\uFEFF]/.test(text[i] || '')) i++;
      else if (text.startsWith('//', i)) { while (i < text.length && text[i] !== '\n') i++; }
      else if (text.startsWith('/*', i)) { const e = text.indexOf('*/', i + 2); if (e < 0) fail('unclosed comment'); i = e + 2; }
      else return;
    }
  };
  const string = () => {
    const start = i++;
    while (text[i] !== '"') { if (i >= text.length || text[i] === '\n') fail('unclosed string'); i += text[i] === '\\' ? 2 : 1; }
    i++;
    return { type: 'value', start, end: i, value: JSON.parse(text.slice(start, i)) };
  };
  const list = (close, each) => {
    i++;
    for (;;) {
      skip();
      if (text[i] === close) { i++; return; }
      each();
      skip();
      if (text[i] === ',') i++;
      else if (text[i] !== close) fail(`expected "," or "${close}"`);
    }
  };
  const value = () => {
    skip();
    const start = i;
    if (text[i] === '{') {
      const props = [];
      list('}', () => {
        if (text[i] !== '"') fail('expected a key');
        const key = string();
        skip();
        if (text[i++] !== ':') fail('expected ":"');
        props.push({ key: key.value, start: key.start, node: value() });
      });
      return { type: 'object', start, end: i, props, value: Object.fromEntries(props.map((p) => [p.key, p.node.value])) };
    }
    if (text[i] === '[') {
      const items = [];
      list(']', () => items.push(value()));
      return { type: 'array', start, end: i, items, value: items.map((n) => n.value) };
    }
    if (text[i] === '"') return string();
    const m = /^(?:true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text.slice(i, i + 40));
    if (!m) fail('unexpected text');
    i += m[0].length;
    return { type: 'value', start, end: i, value: JSON.parse(m[0]) };
  };
  const root = value();
  skip();
  if (i < text.length) fail('unexpected text after the end');
  return root;
}

export const parseJsonc = (text) => tree(text).value;

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const splice = (text, start, end, add) => text.slice(0, start) + add + text.slice(end);
const indentAt = (text, pos) => /^[ \t]*/.exec(text.slice(text.lastIndexOf('\n', pos - 1) + 1))[0];
const unitOf = (text) => /\n([ \t]+)"/.exec(text)?.[1] || '  ';
const print = (v, indent, unit) => JSON.stringify(v, null, unit).replace(/\n/g, `\n${indent}`);

/** End of the last thing inside a container, so a comment after the last entry stays with it. */
function innerEnd(text, node) {
  let e = node.end - 1;
  while (e > node.start + 1 && /\s/.test(text[e - 1])) e--;
  return e;
}

/** Offset of the next real comma (not one inside a comment) before `to`, or -1. */
function commaAt(text, from, to) {
  for (let i = from; i < to; i++) {
    if (text[i] === ',') return i;
    if (text.startsWith('//', i)) { i = text.indexOf('\n', i); if (i < 0) return -1; }
    else if (text.startsWith('/*', i)) i = text.indexOf('*/', i) + 1;
  }
  return -1;
}

function insert(text, node, children, entry) {
  const unit = unitOf(text);
  const base = indentAt(text, node.start);
  const last = children.at(-1);
  if (!last) {
    const inner = text.slice(node.start + 1, node.end - 1);
    const keep = inner.trim() ? inner.replace(/\s+$/, '') : '';
    return splice(text, node.start + 1, node.end - 1, `${keep}\n${base}${unit}${entry(base + unit, unit)}\n${base}`);
  }
  const oneLine = !text.slice(node.start, node.end).includes('\n');
  const childIndent = oneLine ? base : indentAt(text, last.start);
  const lead = oneLine ? ' ' : `\n${childIndent}`;
  const at = innerEnd(text, node);
  const out = splice(text, at, at, lead + entry(childIndent, unit));
  return commaAt(text, last.end, node.end - 1) >= 0 ? out : splice(out, last.end, last.end, ',');
}

function removeProp(text, node, k) {
  const p = node.props[k];
  const prev = node.props[k - 1];
  const comma = commaAt(text, p.node.end, node.end - 1);
  const cuts = comma >= 0 ? [[comma, comma + 1]] : [];
  // Removing the last entry of a list with no trailing comma: the one before it loses its comma.
  if (comma < 0 && prev) { const c = commaAt(text, prev.node.end, p.start); cuts.push([c, c + 1]); }
  cuts.push([p.start, p.node.end]);
  let out = text;
  for (const [from, to] of cuts.sort((x, y) => y[0] - x[0])) out = splice(out, from, to, '');
  // Drop the line the entry stood on if nothing is left there.
  const at = p.start - cuts.filter(([from]) => from < p.start).length;
  const from = out.lastIndexOf('\n', at - 1);
  const to = out.indexOf('\n', at);
  return from >= 0 && to >= 0 && !out.slice(from, to).trim() ? splice(out, from, to, '') : out;
}

/** Returns text changed so it parses to `after`, touching only what differs. */
export function patchJsonc(text, after) {
  const step = (t) => {
    const visit = (node, want) => {
      if (same(node.value, want)) return null;
      const plain = (x) => x && typeof x === 'object' && !Array.isArray(x);
      if (node.type === 'object' && plain(want)) {
        const gone = node.props.findIndex((p) => !(p.key in want));
        if (gone >= 0) return removeProp(t, node, gone);
        for (const [k, v] of Object.entries(want)) {
          const p = node.props.findLast((x) => x.key === k);
          if (!p) return insert(t, node, node.props.map((x) => ({ start: x.start, end: x.node.end })), (ind, unit) => `${JSON.stringify(k)}: ${print(v, ind, unit)}`);
          const r = visit(p.node, v);
          if (r != null) return r;
        }
        return null; // only the key order differs
      }
      if (node.type === 'array' && Array.isArray(want) && want.length > node.items.length
        && node.items.every((n, k) => same(n.value, want[k]))) {
        return insert(t, node, node.items, (ind, unit) => print(want[node.items.length], ind, unit));
      }
      return splice(t, node.start, node.end, print(want, indentAt(t, node.start), unitOf(t)));
    };
    return visit(tree(t), after);
  };
  let cur = text;
  for (let n = 0; n < 10000; n++) {
    const next = step(cur);
    if (next == null) return cur;
    cur = next;
  }
  throw new Error('could not edit the file in place');
}

/** Same data, ignoring key order. */
export function equalData(a, b) {
  const norm = (v) => (Array.isArray(v) ? v.map(norm)
    : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, norm(v[k])])) : v);
  return same(norm(a), norm(b));
}
