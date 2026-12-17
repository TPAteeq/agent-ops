// Turns the operations adapters ask for into a plan, then applies it.
// Three ways to own a target file:
//   file       - agentops owns the whole file (AGENTS.md, a skill file, hooks.v1.json)
//   json-map   - agentops owns some keys of one map inside a JSON file (mcpServers.github)
//   json-list  - agentops owns some items of one array inside a JSON file (permissions.allow)
//   toml-block - agentops owns one marked block of a TOML file (Codex)
//   yaml-map   - agentops owns a marked block inside one map or list of a YAML file (Goose)
// JSON files may hold comments (Zed, VS Code); they are edited in place, so comments stay.
// Anything agentops did not write is left alone; a clash is reported, not overwritten,
// unless --force.
import fs from 'node:fs';
import path from 'node:path';
import { exists, readText, sha, writeText, json } from './fsutil.js';
import { parseJsonc, patchJsonc, equalData } from './jsonc.js';
import { setYamlBlock } from './yaml.js';

const BEGIN = '# >>> agentops managed (edit the profile, not this block) >>>';
const END = '# <<< agentops managed <<<';

// Keys can hold dots themselves ("amp.mcpServers"), so state stores the path as JSON then.
const keyOf = (keyPath) => (keyPath.some((k) => k.includes('.')) ? JSON.stringify(keyPath) : keyPath.join('.'));
const pathOf = (k) => (k.startsWith('[') ? JSON.parse(k) : k.split('.'));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function getIn(obj, keyPath) {
  return keyPath.reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), obj);
}
function setIn(obj, keyPath, value) {
  let o = obj;
  for (const k of keyPath.slice(0, -1)) o = o[k] && typeof o[k] === 'object' ? o[k] : (o[k] = {});
  o[keyPath.at(-1)] = value;
}

/** Empty versions of what a record says we wrote, leaving out the keys in `ops`. */
function emptied(rec, file, ops) {
  const asked = (kind, k) => ops.some((o) => o.kind === kind && (o.key ?? keyOf(o.keyPath)) === k);
  return [
    ...Object.keys(rec.maps || {}).filter((k) => !asked('json-map', k)).map((k) => ({ kind: 'json-map', path: file, keyPath: pathOf(k), entries: {} })),
    ...Object.keys(rec.lists || {}).filter((k) => !asked('json-list', k)).map((k) => ({ kind: 'json-list', path: file, keyPath: pathOf(k), items: [] })),
    ...[].concat(rec.yaml || []).filter((k) => !asked('yaml-map', k)).map((key) => ({ kind: 'yaml-map', path: file, key, entries: {} })),
    ...(rec.toml && !ops.length ? [{ kind: 'toml-block', path: file, block: '' }] : []),
  ];
}

/**
 * ops: [{ kind, path, target, ... }] from every adapter.
 * Returns { changes: [{ path, action, detail, content|null }], conflicts, newState }.
 */
export function plan(ops, state, { force = false, targets = [], owner = null, root = null } = {}) {
  // State covers the whole machine, so every record says which project (or "user") it
  // belongs to. 0.1.0 wrote no owner; such a file counts as ours only inside this root.
  const mine = (file, rec) => (rec.owner ? rec.owner === owner : !!root && file.startsWith(root + path.sep));
  const agentsOf = (rec) => rec?.targets || (rec?.target ? [rec.target] : []);
  const changes = [];
  const conflicts = [];
  const notes = [];
  const newState = structuredClone(state);
  const byPath = new Map();
  for (const op of ops) {
    if (!byPath.has(op.path)) byPath.set(op.path, []);
    byPath.get(op.path).push(op);
  }

  for (const [file, fileOps] of byPath) {
    const current = readText(file);
    const prev = state.files[file] || {};
    // Several agents can share a file. Agents outside this run keep their claim on it.
    const tag = { owner, targets: [...new Set([...fileOps.map((o) => o.target), ...agentsOf(prev).filter((t) => !targets.includes(t))])] };
    const whole = fileOps.find((o) => o.kind === 'file');
    // Parts written earlier that nothing asks for now (all hooks removed, say) must go too.
    // With agents outside this run in the file, we cannot tell whose part it is, so it stays.
    const gone = mine(file, prev) && agentsOf(prev).every((t) => targets.includes(t)) ? emptied(prev, file, fileOps) : [];

    if (whole) {
      const content = whole.content;
      const desired = Buffer.from(content);
      const currentBytes = current == null ? null : fs.readFileSync(file);
      if (currentBytes && currentBytes.equals(desired)) {
        newState.files[file] = { ...tag, whole: true, hash: sha(desired) };
        continue;
      }
      const ours = prev.whole && currentBytes && prev.hash === sha(currentBytes);
      if (current != null && !ours && !force) {
        conflicts.push({ path: file, reason: prev.whole ? 'edited by hand since agentops wrote it' : 'exists and was not written by agentops' });
        continue;
      }
      changes.push({ path: file, action: current == null ? 'create' : 'update', content });
      newState.files[file] = { ...tag, whole: true, hash: sha(desired) };
      continue;
    }

    if (fileOps[0].kind === 'toml-block') {
      const block = fileOps.map((o) => o.block).join('\n');
      const base = current || '';
      const re = new RegExp(`${BEGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n?`);
      const outside = base.replace(re, '');
      const clashes = fileOps.flatMap((o) => o.tables || []).filter((t) => outside.includes(`[${t}]`));
      for (const t of clashes) conflicts.push({ path: file, reason: `[${t}] is already defined outside the agentops block` });
      if (clashes.length && !force) continue;
      const wrapped = block.trim() ? `${BEGIN}\n${block.trim()}\n${END}\n` : '';
      const next = re.test(base) ? base.replace(re, wrapped) : (base && wrapped ? `${base.replace(/\n*$/, '\n\n')}${wrapped}` : base + wrapped);
      if (next !== base) changes.push({ path: file, action: current == null ? 'create' : 'update', content: next });
      newState.files[file] = { ...tag, toml: true };
      continue;
    }

    if (fileOps[0].kind === 'yaml-map') {
      let next = current || '';
      const clashes = [];
      for (const op of [...fileOps, ...gone]) {
        const r = setYamlBlock(next, op.key, op.entries);
        next = r.text;
        clashes.push(...r.clashes);
      }
      for (const reason of clashes) conflicts.push({ path: file, reason });
      if (clashes.length) continue;
      if (next !== (current || '')) changes.push({ path: file, action: current == null ? 'create' : 'update', content: next });
      if (current != null || next) newState.files[file] = { ...tag, yaml: fileOps.map((o) => o.key) };
      continue;
    }

    // json-map / json-list merges
    let doc;
    try {
      doc = current && current.trim() ? parseJsonc(current) : {};
      if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('not an object');
    } catch {
      conflicts.push({ path: file, reason: 'is not valid JSON; fix it by hand first' });
      continue;
    }
    const original = structuredClone(doc);
    const managed = { maps: { ...(prev.maps || {}) }, lists: { ...(prev.lists || {}) } };
    const details = [];

    // Agents that share a file (.mcp.json) each describe the same server; keep every field.
    const maps = new Map();
    for (const op of [...fileOps, ...gone].filter((o) => o.kind === 'json-map')) {
      const had = maps.get(keyOf(op.keyPath));
      if (!had) { maps.set(keyOf(op.keyPath), { ...op, entries: { ...op.entries } }); continue; }
      for (const [name, v] of Object.entries(op.entries)) {
        const plain = (x) => x && typeof x === 'object' && !Array.isArray(x);
        const first = had.entries[name];
        const differ = plain(first) && plain(v) ? Object.keys(v).filter((x) => x in first && !same(first[x], v[x])) : [];
        if (differ.length) notes.push(`${path.basename(file)}: ${had.target} and ${op.target} spell ${differ.map((x) => `"${x}"`).join(', ')} of "${name}" differently in the same file; ${op.target} may not read it`);
        had.entries[name] = plain(first) && plain(v) ? { ...v, ...first } : first ?? v;
      }
      had.defaults = { ...op.defaults, ...had.defaults };
    }

    for (const op of maps.values()) {
      for (const [k, v] of Object.entries(op.defaults || {})) if (Object.keys(op.entries).length && !(k in doc)) doc[k] = v;
      const k = keyOf(op.keyPath);
      const now = getIn(doc, op.keyPath);
      if (now != null && (typeof now !== 'object' || Array.isArray(now))) {
        if (Object.keys(op.entries).length) conflicts.push({ path: file, reason: `${k} is already set to something else` });
        continue;
      }
      const map = { ...(getIn(doc, op.keyPath) || {}) };
      const owned = new Set(prev.maps?.[k] || []);
      const nowOwned = [];
      for (const [name, value] of Object.entries(op.entries)) {
        if (name in map && !owned.has(name) && !same(map[name], value) && !force) {
          conflicts.push({ path: file, reason: `${k}.${name} already exists and was not written by agentops` });
          continue;
        }
        if (!same(map[name], value)) details.push(`${name in map ? '~' : '+'} ${k}.${name}`);
        map[name] = value;
        nowOwned.push(name);
      }
      for (const name of owned) {
        if (!(name in op.entries) && name in map) { delete map[name]; details.push(`- ${k}.${name}`); }
      }
      if (Object.keys(map).length || getIn(doc, op.keyPath) !== undefined) setIn(doc, op.keyPath, map);
      managed.maps[k] = nowOwned;
    }

    for (const op of [...fileOps, ...gone].filter((o) => o.kind === 'json-list')) {
      // Keys the file format needs next to the list, such as Cursor's "version": 1.
      for (const [k, v] of Object.entries(op.defaults || {})) if (!(k in doc)) doc[k] = v;
      const k = keyOf(op.keyPath);
      const owned = new Set((prev.lists?.[k] || []).map((x) => JSON.stringify(x)));
      const now = getIn(doc, op.keyPath);
      if (now != null && !Array.isArray(now)) {
        if (op.items.length) conflicts.push({ path: file, reason: `${k} is already set to something else` });
        continue;
      }
      let list = (getIn(doc, op.keyPath) || []).filter((x) => {
        const drop = owned.has(JSON.stringify(x)) && !op.items.some((i) => same(i, x));
        if (drop) details.push(`- ${k}: ${short(x)}`);
        return !drop;
      });
      for (const item of op.items) {
        if (!list.some((x) => same(x, item))) { list.push(item); details.push(`+ ${k}: ${short(item)}`); }
      }
      if (list.length || getIn(doc, op.keyPath) !== undefined) setIn(doc, op.keyPath, list);
      managed.lists[k] = op.items;
    }

    if (current == null && !details.length) continue; // nothing to add: don't create an empty file
    newState.files[file] = { ...tag, ...managed };
    if (!equalData(doc, original)) {
      const content = current && current.trim() ? patchJsonc(current, doc) : json(doc);
      if (!equalData(parseJsonc(content), doc)) throw new Error(`${file}: could not edit it safely, so nothing was written`);
      changes.push({ path: file, action: current == null ? 'create' : 'update', content, detail: details });
    }
  }

  // Files agentops owned before that no profile item asks for any more: remove them,
  // but only for the targets in this run and only if nobody has edited them.
  for (const [file, rec] of Object.entries(state.files)) {
    if (byPath.has(file) || !mine(file, rec) || !agentsOf(rec).some((t) => targets.includes(t))) continue;
    const still = agentsOf(rec).filter((t) => !targets.includes(t));
    if (still.length) { newState.files[file] = { ...rec, owner, targets: still }; continue; } // another agent still uses it
    if (rec.whole) {
      if (exists(file) && sha(fs.readFileSync(file)) === rec.hash) changes.push({ path: file, action: 'delete' });
      delete newState.files[file];
    } else {
      // Every managed entry dropped: re-run as an empty merge so they are removed.
      const empty = exists(file) ? emptied(rec, file, []) : [];
      const sub = plan(empty, { files: { [file]: rec } }, { force });
      changes.push(...sub.changes);
      delete newState.files[file];
    }
  }
  return { changes, conflicts, newState, notes };
}

const short = (x) => (typeof x === 'string' ? x : JSON.stringify(x)).slice(0, 80);

export function applyChanges(changes) {
  for (const c of changes) {
    if (c.action === 'delete') {
      fs.rmSync(c.path, { force: true });
      // tidy empty folders inside a removed skill, never the skills folder itself
      let dir = path.dirname(c.path);
      while (path.basename(dir) !== 'skills' && dir.includes(`${path.sep}skills${path.sep}`)
        && exists(dir) && fs.readdirSync(dir).length === 0) { fs.rmdirSync(dir); dir = path.dirname(dir); }
    } else if (Buffer.isBuffer(c.content)) {
      fs.mkdirSync(path.dirname(c.path), { recursive: true });
      fs.writeFileSync(c.path, c.content);
    } else {
      writeText(c.path, c.content);
    }
  }
}
