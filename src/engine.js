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
const pathOf = (k) => (k.startsWith('[') ? JSON.parse(k) : k.split('.')); // keys can hold dots ("amp.mcpServers")
const str = (x) => JSON.stringify(x);
const same = (a, b) => str(a) === str(b);
const plain = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
const uniq = (list) => [...new Set(list)];

function getIn(obj, keyPath) {
  return keyPath.reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), obj);
}
function setIn(obj, keyPath, value) {
  let o = obj;
  for (const k of keyPath.slice(0, -1)) o = plain(o[k]) ? o[k] : (o[k] = {});
  if (keyPath.length) o[keyPath.at(-1)] = value;
}
/** The first parent on the way to keyPath that holds something other than an object, if any. */
function blockedBy(doc, keyPath) {
  for (let n = 1; n < keyPath.length; n++) {
    const v = getIn(doc, keyPath.slice(0, n));
    if (v != null && !plain(v)) return keyPath.slice(0, n).join('.');
  }
  return null;
}

/** [id, value] pairs of a list. A repeated item gets an id of its own, so both copies stay. */
function numbered(list) {
  const seen = new Map();
  return list.map((v) => {
    const id = str(v);
    const n = seen.get(id) || 0;
    seen.set(id, n + 1);
    return [n ? `${id} #${n}` : id, v];
  });
}

const agentsOf = (rec) => rec?.targets || (rec?.target ? [rec.target] : []);

/**
 * Who owns each entry of a file: { maps: { key: Map(name -> agents) }, lists: { key: Map(json -> agents) } }.
 * Records from before 0.2.1 list names and items only; every agent of the file owns those.
 */
function ownership(rec) {
  const all = agentsOf(rec);
  const read = (part, id) => Object.fromEntries(Object.entries(part || {}).map(([k, v]) => [k, new Map(
    Array.isArray(v) ? v.map((x) => (rec.v === 2 ? [id(x[0]), x[1]] : [id(x), all])) : [],
  )]));
  return { maps: read(rec?.maps, (x) => x), lists: read(rec?.lists, str) };
}

const BLOCK = new RegExp(`${[BEGIN, END].map((m) => m.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s\\S]*?')}\\n?`);

/**
 * ops: [{ kind, path, target, ... }] from every adapter. Optional on json-map and json-list:
 *   defaults   keys the file needs beside ours, such as "version": 1
 *   arrange    (others, ours) => all, for agents where the order of rules decides
 *   promote    turns a plain value found where the map belongs into a map of the same meaning
 * Returns { changes: [{ path, action, detail, content|null }], conflicts, notes, newState }.
 */
export function plan(ops, state, { force = false, targets = [], owner = null, root = null } = {}) {
  // State covers the whole machine, so every record says which project (or "user") it
  // belongs to. 0.1.0 wrote no owner; such a file counts as ours only inside this root.
  const mine = (file, rec) => (rec.owner ? rec.owner === owner : !!root && file.startsWith(root + path.sep));
  const outside = (agents) => agents.filter((t) => !targets.includes(t));
  const changes = [];
  const conflicts = [];
  const notes = [];
  const newState = structuredClone(state);
  const byPath = new Map();
  for (const op of ops) {
    if (!byPath.has(op.path)) byPath.set(op.path, []);
    byPath.get(op.path).push(op);
  }
  // Files we wrote before that nothing asks for now still need their old entries taken out.
  for (const [file, rec] of Object.entries(state.files)) {
    if (!byPath.has(file) && mine(file, rec) && agentsOf(rec).some((t) => targets.includes(t))) byPath.set(file, []);
  }

  for (const [file, fileOps] of byPath) {
    const current = readText(file);
    const prev = state.files[file] || {};
    const ours = !!state.files[file] && mine(file, prev);
    const others = outside(agentsOf(prev));
    const tag = { owner, targets: uniq([...fileOps.map((o) => o.target), ...others]) };
    const write = (content, detail) => changes.push({ path: file, action: current == null ? 'create' : 'update', content, ...(detail ? { detail } : {}) });
    const forget = () => { delete newState.files[file]; };
    const kind = fileOps[0]?.kind || (prev.whole ? 'file' : prev.toml ? 'toml-block' : prev.yaml ? 'yaml-map' : 'json');

    if (kind === 'file') {
      const bytes = current == null ? null : fs.readFileSync(file);
      const untouched = prev.whole && bytes && prev.hash === sha(bytes);
      if (!fileOps.length) {
        if (others.length) { newState.files[file] = { ...prev, ...tag }; continue; } // another agent still uses it
        if (untouched) changes.push({ path: file, action: 'delete' });
        forget();
        continue;
      }
      const desired = Buffer.from(fileOps[0].content);
      const clash = fileOps.find((o) => !Buffer.from(o.content).equals(desired));
      if (clash) conflicts.push({ path: file, reason: `${fileOps[0].target} and ${clash.target} need different text in it; kept the one for ${fileOps[0].target}` });
      if (!bytes?.equals(desired)) {
        if (bytes && !(ours && untouched) && !force) {
          conflicts.push({ path: file, reason: prev.whole ? 'edited by hand since agentops wrote it' : 'exists and was not written by agentops' });
          continue;
        }
        write(fileOps[0].content);
      }
      newState.files[file] = { ...tag, whole: true, hash: sha(desired) };
      continue;
    }

    if ((kind === 'toml-block' || kind === 'yaml-map') && !fileOps.length && others.length) {
      newState.files[file] = { ...prev, ...tag }; // another agent still uses the block
      continue;
    }

    if (kind === 'toml-block') {
      const base = current || '';
      const block = fileOps.map((o) => o.block).filter((b) => b.trim()).join('\n\n').trim();
      if (!block && !BLOCK.test(base)) { forget(); continue; }
      const rest = base.replace(BLOCK, '');
      const clashes = fileOps.flatMap((o) => o.tables || []).filter((t) => rest.split(/\r?\n/).some((l) => l.replace(/#.*/, '').replace(/\s/g, '') === `[${t}]`.replace(/\s/g, '')));
      for (const t of clashes) conflicts.push({ path: file, reason: `[${t}] is already defined outside the agentops block` });
      if (clashes.length && !force) continue;
      const wrapped = block ? `${BEGIN}\n${block}\n${END}\n` : '';
      const next = BLOCK.test(base) ? base.replace(BLOCK, () => wrapped) : (base && wrapped ? `${base.replace(/\n*$/, '\n\n')}${wrapped}` : base + wrapped);
      if (next !== base) write(next);
      if (wrapped) newState.files[file] = { ...tag, toml: true }; else forget();
      continue;
    }

    if (kind === 'yaml-map') {
      let next = current || '';
      const clashes = [];
      const asked = fileOps.map((o) => o.key);
      // Only one agent uses each YAML file, so keys it no longer asks for can go.
      const gone = ours && !others.length ? [].concat(prev.yaml || []).filter((k) => !asked.includes(k)).map((key) => ({ key, entries: {} })) : [];
      for (const op of [...fileOps, ...gone]) {
        const r = setYamlBlock(next, op.key, op.entries);
        next = r.text;
        clashes.push(...r.clashes);
      }
      for (const reason of clashes) conflicts.push({ path: file, reason });
      if (clashes.length) continue;
      if (next !== (current || '')) write(next);
      if (next && asked.length) newState.files[file] = { ...tag, yaml: asked }; else forget();
      continue;
    }

    // json-map / json-list merges
    let doc;
    let fresh = false;
    try {
      // A file we used to own whole, and nobody edited, can simply be written again.
      fresh = ours && prev.whole && !others.length && current != null && prev.hash === sha(fs.readFileSync(file));
      doc = !fresh && current && current.trim() ? parseJsonc(current) : {};
      if (!plain(doc)) throw new Error('not an object');
    } catch {
      if (fileOps.length) conflicts.push({ path: file, reason: 'is not valid JSON; fix it by hand first' });
      continue;
    }
    const original = fresh ? null : structuredClone(doc);
    const had = ours ? ownership(prev) : { maps: {}, lists: {} };
    const keep = { v: 2, maps: {}, lists: {} };
    const details = [];
    const ordered = [];

    // Put the ops for one place together; agents that share a file often ask for the same thing.
    const groups = new Map();
    const group = (type, keyPath) => {
      const id = `${type} ${keyOf(keyPath)}`;
      if (!groups.has(id)) groups.set(id, { type, keyPath, k: keyOf(keyPath), ops: [] });
      return groups.get(id);
    };
    for (const op of fileOps) group(op.kind, op.keyPath).ops.push(op);
    for (const k of Object.keys(had.maps)) group('json-map', pathOf(k));
    for (const k of Object.keys(had.lists)) group('json-list', pathOf(k));

    for (const { type, keyPath, k, ops: asks } of [...groups.values()].sort((a, b) => (a.type === b.type ? 0 : a.type === 'json-map' ? -1 : 1))) {
      const isMap = type === 'json-map';
      const owned = (isMap ? had.maps : had.lists)[k] || new Map();
      const wanted = asks.some((o) => (isMap ? Object.keys(o.entries).length : o.items.length));
      let now = getIn(doc, keyPath);
      const promote = asks.find((o) => o.promote)?.promote;
      if (wanted && typeof now === 'string' && promote) now = promote(now);
      const bad = blockedBy(doc, keyPath) || (now != null && (isMap ? !plain(now) : !Array.isArray(now)) ? k : null);
      if (bad) {
        if (wanted) conflicts.push({ path: file, reason: `"${bad}" is already set to something else` });
        continue;
      }
      if (wanted) for (const o of asks) for (const [dk, dv] of Object.entries(o.defaults || {})) if (!Object.hasOwn(doc, dk)) doc[dk] = dv;

      // want: id -> { value, by }. Agents may describe the same server; every field is kept.
      const want = new Map();
      for (const op of asks) {
        for (const [id, value] of isMap ? Object.entries(op.entries) : op.items.map((v) => [str(v), v])) {
          const first = want.get(id);
          if (!first) { want.set(id, { value, by: [op.target] }); continue; }
          first.by = uniq([...first.by, op.target]);
          if (!isMap || !plain(first.value) || !plain(value)) continue;
          const differ = Object.keys(value).filter((x) => Object.hasOwn(first.value, x) && !same(first.value[x], value[x]));
          if (differ.length) notes.push(`${path.basename(file)}: ${first.by[0]} and ${op.target} spell ${differ.map((x) => `"${x}"`).join(', ')} of "${id}" differently in the same file; ${op.target} may not read it`);
          first.value = { ...value, ...first.value };
        }
      }

      const cur = new Map(isMap ? Object.entries(now || {}) : numbered(now || []));
      const record = [];
      const named = (id, v) => (isMap ? `${k}.${id}` : `${k}: ${short(v)}`);
      for (const [id, by] of owned) {
        if (want.has(id) || !cur.has(id)) continue;
        const left = outside(by);
        if (left.length) record.push([id, left]); // an agent outside this run still needs it
        else { details.push(`- ${named(id, cur.get(id))}`); cur.delete(id); }
      }
      const asked = [];
      for (const [id, w] of want) {
        const left = outside(owned.get(id) || []);
        let value = w.value;
        if (isMap && cur.has(id) && !owned.has(id) && !same(cur.get(id), value) && !force) {
          conflicts.push({ path: file, reason: `${k}.${id} already exists and was not written by agentops` });
          continue;
        }
        // Keep the fields an agent outside this run added to the same entry.
        if (isMap && left.length && plain(value) && plain(cur.get(id))) {
          value = { ...value, ...Object.fromEntries(Object.entries(cur.get(id)).filter(([x]) => !Object.hasOwn(value, x) && !CORE.has(x))) };
        }
        if (!cur.has(id)) details.push(`+ ${named(id, value)}`);
        else if (!equalData(cur.get(id), value)) details.push(`~ ${named(id, value)}`);
        if (!(cur.has(id) && equalData(cur.get(id), value))) cur.set(id, value);
        const copies = isMap ? [] : [...cur.keys()].filter((x) => x.startsWith(`${id} #`));
        asked.push(id, ...copies); // every copy takes the place its rule needs
        // The user has this same item more than once; all of those are theirs, so claim none.
        if (copies.length && !owned.has(id)) continue;
        record.push([id, uniq([...w.by, ...left])]);
      }
      let all = [...cur];
      const arrange = asks.find((o) => o.arrange)?.arrange;
      if (arrange) {
        const isOurs = new Set([...asked, ...record.map(([id]) => id)]);
        const before = all.map(([id]) => id);
        all = arrange(all.filter(([id]) => !isOurs.has(id)), [...asked, ...record.map(([id]) => id).filter((id) => !asked.includes(id))].map((id) => [id, cur.get(id)]));
        if (!same(before, all.map(([id]) => id)) && !details.some((d) => d.includes(k))) details.push(`~ ${k}: order`);
        ordered.push(keyPath);
      }
      if (all.length || getIn(doc, keyPath) !== undefined) setIn(doc, keyPath, isMap ? Object.fromEntries(all) : all.map(([, v]) => v));
      if (record.length) keep[isMap ? 'maps' : 'lists'][k] = record.map(([id, by]) => [isMap ? id : cur.get(id), by]);
    }

    const holds = Object.keys(keep.maps).length + Object.keys(keep.lists).length;
    if (holds) newState.files[file] = { ...tag, ...keep }; else forget();
    if (current == null && !holds) continue; // nothing to add: don't create an empty file
    const reordered = ordered.some((p) => !same(getIn(original, p), getIn(doc, p)));
    if (!equalData(doc, original) || reordered) {
      const content = !fresh && current && current.trim() ? patchJsonc(current, doc, ordered) : json(doc);
      const got = parseJsonc(content);
      if (!equalData(got, doc) || ordered.some((p) => !same(Object.keys(getIn(got, p) || {}), Object.keys(getIn(doc, p) || {})))) throw new Error(`${file}: could not edit it safely, so nothing was written`);
      write(content, details);
    }
  }
  return { changes, conflicts, newState, notes };
}

// What a server is, as opposed to the extras one agent adds to it.
const CORE = new Set(['command', 'args', 'env', 'environment', 'url', 'httpUrl', 'serverUrl', 'headers', 'cwd', 'disabled', 'enabled']);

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
