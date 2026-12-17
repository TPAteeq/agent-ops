import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseJsonc, patchJsonc, equalData } from '../src/jsonc.js';
import { setYamlBlock } from '../src/yaml.js';

const ZED = `// Zed settings
{
  "theme": "One Dark", // keep me
  /* servers */
  "context_servers": {
    "mine": { "command": "x" }, // my server
  },
  "vim_mode": true
}
`;

test('JSONC edits keep comments, order and trailing commas', () => {
  const want = parseJsonc(ZED);
  want.context_servers.gh = { command: 'gh', args: ['a'] };
  const out = patchJsonc(ZED, want);
  assert.ok(equalData(parseJsonc(out), want));
  for (const c of ['// Zed settings', '// keep me', '/* servers */', '// my server']) assert.ok(out.includes(c), c);
  delete want.context_servers.gh;
  const back = patchJsonc(out, want);
  assert.ok(equalData(parseJsonc(back), want) && back.includes('// my server') && back.includes('// keep me'));
  assert.throws(() => parseJsonc('{"a": 1 "b": 2}'));
  assert.throws(() => parseJsonc('{"a": 1} x'));
});

test('JSONC edits always land on the wanted data (random cases)', () => {
  let seed = 7;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  const make = (d) => {
    const k = rnd(d > 2 ? 3 : 5);
    if (k === 0) return rnd(100);
    if (k === 1) return `s,"}// ${rnd(9)}`;
    if (k === 2) return rnd(2) === 1;
    if (k === 3) return Array.from({ length: rnd(4) }, () => make(d + 1));
    return Object.fromEntries(Array.from({ length: rnd(5) }, () => [`k${rnd(6)}`, make(d + 1)]));
  };
  const obj = () => Object.fromEntries(Array.from({ length: rnd(5) }, () => [`k${rnd(6)}`, make(1)]));
  // Print with random comments, trailing commas and spacing.
  const show = (v, ind) => {
    const note = () => [``, ` // c, } "x"\n${ind}`, ' /* c, ] */ '][rnd(3)];
    if (!v || typeof v !== 'object') return JSON.stringify(v);
    const a = Array.isArray(v);
    const parts = a ? v.map((x) => show(x, `${ind}  `)) : Object.entries(v).map(([k, x]) => `${JSON.stringify(k)}:${note()}${show(x, `${ind}  `)}`);
    const nl = rnd(3) ? `\n${ind}  ` : ' ';
    return `${a ? '[' : '{'}${parts.map((p, i) => `${nl}${p}${note()}${i < parts.length - 1 || rnd(2) ? ',' : ''}${note()}`).join('')}${nl}${a ? ']' : '}'}`;
  };
  for (let i = 0; i < 4000; i++) {
    const text = show(obj(), '');
    try { parseJsonc(text); } catch (e) { assert.fail(`${e.message}\n${JSON.stringify(text)}`); }
    const want = rnd(2) ? { ...parseJsonc(text), ...obj() } : obj();
    const out = patchJsonc(text, want);
    assert.ok(equalData(parseJsonc(out), want), `case ${i}\n${text}\n=> ${JSON.stringify(want)}\n${out}`);
    // The same with the order of one place mattering.
    const keys = Object.keys(want);
    const turned = Object.fromEntries(keys.map((_, n) => keys[(n + 1) % keys.length]).map((k) => [k, want[k]]));
    const again = patchJsonc(out, turned, [[]]);
    assert.equal(JSON.stringify(parseJsonc(again)), JSON.stringify(Object.fromEntries(Object.keys(turned).map((k) => [k, parseJsonc(again)[k]]))), `order, case ${i}`);
    assert.ok(equalData(parseJsonc(again), want));
  }
});

test('JSONC lists keep the comments on items that stay', () => {
  const src = '{\n  "l": [\n    "a", // first\n    "b", // second\n    // about c\n    "c"\n  ]\n}\n';
  const to = (l) => patchJsonc(src, { l });
  assert.equal(to(['a', 'c']), '{\n  "l": [\n    "a", // first // second\n    // about c\n    "c"\n  ]\n}\n'.replace(' // second', '\n     // second'));
  for (const l of [['c', 'a', 'b'], ['b', 'x', 'a'], ['c', 'n', 'b', 'a']]) {
    const out = to(l);
    assert.deepEqual(parseJsonc(out), { l });
    if (l.includes('a')) assert.match(out, /"a",? \/\/ first/);
    if (l.includes('c')) assert.match(out, /\/\/ about c\n {4}"c"/);
  }
});

test('JSONC lists with repeated items: every comment survives any new order (random cases)', () => {
  let seed = 11;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % n; };
  for (let i = 0; i < 1500; i++) {
    const l = Array.from({ length: 2 + rnd(5) }, () => rnd(3));
    const src = `{\n  "l": [\n${l.map((v, n) => `    ${v}${n < l.length - 1 ? ',' : ''} // c${n}`).join('\n')}\n  ]\n}\n`;
    const want = [...l];
    for (let n = want.length - 1; n > 0; n--) { const k = rnd(n + 1); [want[n], want[k]] = [want[k], want[n]]; }
    if (rnd(2)) want.splice(rnd(want.length), 0, 9);
    const out = patchJsonc(src, { l: want });
    assert.deepEqual(parseJsonc(out), { l: want }, src);
    for (let n = 0; n < l.length; n++) assert.ok(out.includes(`// c${n}`), `lost c${n}: ${out}`);
  }
});

test('YAML block: add, update, remove, and leave the rest alone', () => {
  const src = 'GOOSE_MODE: auto\nextensions:\n    mine:\n        type: stdio # note\nother: 1\n';
  const a = setYamlBlock(src, 'extensions', { gh: { cmd: 'npx' } });
  assert.deepEqual(a.clashes, []);
  assert.match(a.text, /extensions:\n {4}# >>> agentops[^\n]*\n {4}gh: \{"cmd":"npx"\}\n {4}# <<< agentops extensions <<<\n {4}mine:/);
  assert.equal(setYamlBlock(a.text, 'extensions', { gh: { cmd: 'npx' } }).text, a.text, 'stable');
  assert.equal(setYamlBlock(a.text, 'extensions', {}).text, src, 'removal restores the file');
  assert.match(setYamlBlock(src, 'extensions', { mine: {} }).clashes[0], /already exists/);
  const fresh = setYamlBlock('', 'extensions', { gh: {} });
  assert.match(fresh.text, /^extensions:\n  # >>>/);
  assert.equal(setYamlBlock(fresh.text, 'extensions', {}).text, '');
  assert.match(setYamlBlock('extensions: {}\nb: 1\n', 'extensions', { gh: {} }).text, /^extensions:\n  # >>>[\s\S]*<<<\nb: 1\n$/);
  const two = setYamlBlock(a.text, 'hooks', { pre: [{ c: 1 }] }).text;
  assert.ok(two.includes('gh: {"cmd":"npx"}') && two.includes('pre: [{"c":1}]'), 'a second key gets its own block');
  assert.equal(setYamlBlock(two, 'hooks', {}).text, a.text);
  assert.match(setYamlBlock('extensions: {a: 1}\n', 'extensions', { gh: {} }).clashes[0], /one line/);
});
