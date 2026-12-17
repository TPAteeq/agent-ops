// One adapter for every agent described as data in src/agents/. An entry says which files the
// agent reads and how its fields are spelled; this file does the writing and importing.
import path from 'node:path';
import { exists, readText, readJson, walk, frontmatter, withFrontmatter } from '../fsutil.js';
import { mapRefs, refsIn } from '../secrets.js';
import { tomlKey, tomlValue } from '../toml.js';
import {
  nestedHooks, flattenHooks, withoutClaudeHooks, shellRule, mcpRule, reachesInto, ruleApply, skillOpsFor,
  servers, transportOf, readSkillsDirs, importServer,
} from './common.js';

// How each agent writes a reference to an environment variable.
const REF = {
  '${VAR}': (n) => `\${${n}}`, '${env:VAR}': (n) => `\${env:${n}}`, '{env:VAR}': (n) => `{env:${n}}`,
  '$VAR': (n) => `$${n}`, '{{VAR}}': (n) => `{{${n}}}`, '${{VAR}}': (n) => `\${{${n}}}`, '$env:VAR': (n) => `$env:${n}`, '{{env.VAR}}': (n) => `{{env.${n}}}`, '${exec:printenv VAR}': (n) => `\${exec:printenv ${n}}`,
};

/** "a/**, b/*.{ts,tsx}" -> ["a/**", "b/*.{ts,tsx}"] */
export const globList = (globs) => globs.split(/,(?![^{]*\})/).map((g) => g.trim()).filter(Boolean);

// Frontmatter for a rule file, per style. null = the agent cannot express that kind of rule.
const FRONT = {
  trigger: ({ apply, globs, description }) => ({ trigger: { always: 'always_on', glob: 'glob', agent: 'model_decision', manual: 'manual' }[apply], description, globs: apply === 'glob' ? globs : undefined }),
  applyTo: ({ apply, globs, description }) => (apply === 'always' ? { description, applyTo: '**' } : apply === 'glob' ? { description, applyTo: globs.replace(/,\s+/g, ',') } : null),
  cursor: ({ apply, globs, description }) => ({ description, globs, alwaysApply: apply === 'always' }),
  paths: ({ apply, globs, description }) => (apply === 'always' ? { description } : apply === 'glob' ? { description, paths: globs } : null),
  pathList: ({ apply, globs, description }) => (apply === 'always' ? { description } : apply === 'glob' ? { description, paths: globList(globs) } : null),
  inclusion: ({ apply, globs, description, name }) => (apply === 'agent' ? { inclusion: 'auto', name, description } : { inclusion: { always: 'always', glob: 'fileMatch', manual: 'manual' }[apply], fileMatchPattern: apply === 'glob' ? globs : undefined }),
};

/** "~/x", { darwin, linux, win32 } or a function of ctx -> absolute path, or null. */
export function resolvePath(p, ctx) {
  if (typeof p === 'function') return p(ctx);
  if (p && typeof p === 'object') p = p[process.platform] ?? p.linux;
  if (!p) return null;
  if (p.startsWith('~/')) return path.join(ctx.home, p.slice(2));
  const win = /^%([A-Z]+)%[\\/]/.exec(p);
  if (win) return path.join(process.env[win[1]] || ctx.home, p.slice(win[0].length));
  return path.resolve(ctx.scope === 'user' ? ctx.home : ctx.root, p);
}

/** A file an agent may keep under several names: use the one that exists, else the first. */
function pickFile(files, ctx, create) {
  const all = [].concat(files).map((f) => resolvePath(f, ctx)).filter(Boolean);
  return all.find(exists) || (create ? resolvePath(create, ctx) : all[0]) || null;
}

const safeJson = (f) => { try { return readJson(f, {}); } catch { return {}; } };
const at = (obj, keys) => keys.reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), obj);

// ---- MCP ----

/** Builds one server entry in the agent's spelling. Returns { entry } or { skip: reason }. */
function buildEntry(s, m, name) {
  const kind = transportOf(s); // stdio | http | sse
  const url = typeof m.url === 'object' ? m.url[kind] : m.url || 'url';
  if (kind === 'stdio' && m.stdio === false) return { skip: 'it takes remote servers only' };
  if (kind !== 'stdio' && m.remote === false) return { skip: 'it takes local (command) servers only' };
  if (kind === 'sse' && m.sse === false) return { skip: 'it does not speak SSE' };
  if (s.disabled && !m.off) return { skip: null };
  const e = {};
  const type = m.type?.[kind];
  if (type) e[m.typeField || 'type'] = type;
  if (kind === 'stdio') {
    if (m.commandArray) e.command = [s.command, ...(s.args || [])];
    else { e[m.command || 'command'] = s.command; if (s.args?.length || m.argsAlways) e.args = s.args || []; }
    if (s.env && Object.keys(s.env).length) e[m.env || 'env'] = s.env;
    if (s.cwd && m.cwd) e[m.cwd] = s.cwd;
  } else {
    e[url] = s.url;
    if (s.headers && Object.keys(s.headers).length) e[m.headers || 'headers'] = s.headers;
  }
  if (s.disabled) e[m.off[0]] = m.off[1];
  return { entry: { ...(m.finish ? m.finish(e, name) : e), ...(m.extra || {}) } };
}

function mcpOps(profile, ctx, spec, where, warn) {
  const m = where.mcp;
  const file = pickFile(m.file, ctx, m.create);
  if (!file) { warn(`no MCP config file found${m.missing ? `; ${m.missing}` : ''}`); return []; }
  const ref = REF[m.ref ?? spec.ref];
  const refIn = m.refIn ?? spec.refIn ?? ['env', 'headers', 'url', 'args'];
  const fields = { [m.env || 'env']: 'env', [m.headers || 'headers']: 'headers', args: 'args', command: m.commandArray ? 'args' : 'command' };
  const keyPath = typeof m.key === 'function' ? m.key(file, safeJson(file)) : m.key;
  const entries = {};
  let secretsWritten = false;
  for (const [name, s] of servers(profile, spec.id)) {
    const { entry, skip } = buildEntry(s, m, name);
    if (!entry) { if (skip) warn(`server "${name}" skipped; ${skip}`); continue; }
    const stuck = new Set();
    for (const [k, v] of Object.entries(entry)) {
      const part = fields[k] || (v === s.url ? 'url' : 'other');
      if (!ref || !refIn.includes(part)) refsIn(v, stuck);
    }
    if (stuck.size && !ctx.materialize) {
      warn(`server "${name}" skipped; ${spec.label} cannot read ${[...stuck].join(', ')} from the environment${m.why ? ` ${m.why}` : ' there'}. Re-run with --materialize to write the value`);
      continue;
    }
    if (stuck.size) {
      secretsWritten = true;
      for (const [k, v] of Object.entries(entry)) entry[k] = mapRefs(v, (n) => ctx.resolve(n));
      entries[name] = entry;
    } else entries[name] = mapRefs(entry, ref || ((n) => n));
  }
  if (secretsWritten) {
    if (ctx.scope === 'project') ctx.secretFiles.add(file);
    warn(`--materialize writes secret values into ${file}; keep that file out of git`);
  }
  if (m.format === 'yaml') {
    return [{ kind: 'yaml-map', target: spec.id, path: file, key: keyPath[0], entries: m.list ? Object.entries(entries).map(([name, e]) => ({ name, ...e })) : entries }];
  }
  if (m.format === 'toml') {
    const tables = [];
    const blocks = Object.entries(entries).map(([name, e]) => {
      const table = `${keyPath.map(tomlKey).join('.')}${m.list ? '' : `.${tomlKey(name)}`}`;
      if (!m.list) tables.push(table);
      const lines = Object.entries(m.list ? { name, ...e } : e).map(([k, v]) => `${tomlKey(k)} = ${tomlValue(v)}`);
      return `${m.list ? `[[${table}]]` : `[${table}]`}\n${lines.join('\n')}`;
    });
    return [{ kind: 'toml-block', target: spec.id, path: file, block: blocks.join('\n\n'), tables }];
  }
  if (m.list) return [{ kind: 'json-list', target: spec.id, path: file, keyPath, items: Object.entries(entries).map(([name, e]) => ({ name, ...e })), defaults: m.defaults }];
  return [{ kind: 'json-map', target: spec.id, path: file, keyPath, entries, defaults: m.defaults }];
}

const entriesOf = (v) => (Array.isArray(v) ? v.filter((x) => x?.name).map(({ name, ...e }) => [name, e]) : Object.entries(v || {}));

/** The reverse of buildEntry, for import. */
function readEntry(raw, m) {
  const s = { ...raw };
  if (Array.isArray(raw.command)) { [s.command, ...s.args] = [raw.command[0], ...raw.command.slice(1)]; s.args = raw.command.slice(1); }
  else if (m.command && raw[m.command]) s.command = raw[m.command];
  if (m.env && raw[m.env]) s.env = raw[m.env];
  if (m.headers && raw[m.headers]) s.headers = raw[m.headers];
  for (const u of typeof m.url === 'object' ? Object.values(m.url) : [m.url || 'url']) if (raw[u]) s.url = raw[u];
  const isSse = (m.type?.sse && raw[m.typeField || 'type'] === m.type.sse && m.type.sse !== m.type.http)
    || (typeof m.url === 'object' && m.url.sse !== m.url.http && raw[m.url.sse] && !raw[m.url.http]);
  s.transport = isSse ? 'sse' : undefined;
  s.type = undefined;
  if (m.off) s.disabled = raw[m.off[0]] === m.off[1];
  return s;
}

/** {env:X}, $X, {{X}} and the like -> ${env:X}, so import keeps the variable's name. */
function canonicalRefs(v, style) {
  const re = {
    '{env:VAR}': /\{env:([A-Za-z_]\w*)\}/g, '$VAR': /\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g,
    '{{VAR}}': /\{\{([A-Za-z_]\w*)\}\}/g, '${{VAR}}': /\$\{\{([A-Za-z_]\w*)\}\}/g, '$env:VAR': /\$env:([A-Za-z_]\w*)/g,
  }[style];
  if (!re) return v;
  if (typeof v === 'string') return v.replace(re, (_, a, b) => `\${env:${a && typeof a === 'string' ? a : b}}`);
  if (Array.isArray(v)) return v.map((x) => canonicalRefs(x, style));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, canonicalRefs(x, style)]));
  return v;
}

// ---- hooks ----

function hookOps(profile, ctx, spec, where, warn) {
  const h = where.hooks;
  const file = pickFile(h.file, ctx, h.create);
  const source = spec.readsClaudeHooks ? withoutClaudeHooks(profile, ctx, spec.id, spec.label, ['shell', 'read', 'edit', 'write', 'search', 'web', 'mcp']) : profile.hooks;
  const nested = nestedHooks(source, spec.id, profile.dir, warn, { names: h.tools, anchor: h.anchor !== false, noShell: h.noShell, powershell: [].concat(h.command).includes('powershell') });
  const out = {};
  for (const [event, list] of Object.entries(nested)) {
    const name = h.events[event];
    if (!name) { warn(`${list.length} ${event} hook(s) skipped; ${spec.label} has no such event`); continue; }
    if (h.cannotBlock && event === 'PreToolUse') {
      warn(`${list.length} PreToolUse hook(s) skipped; ${spec.label} ignores the exit code that blocks a call, so a guard would let everything through`);
      continue;
    }
    let items = [];
    for (const { matcher, hooks: [hook] } of list) {
      if (hook.type !== 'command') { warn(`1 ${event} hook skipped; ${spec.label} runs command hooks only`); continue; }
      const { type, timeout, ...rest } = hook;
      const one = { ...(h.noType ? {} : { type }), ...Object.fromEntries([].concat(h.command || 'command').map((f) => [f, f === 'powershell' ? hook.forPowerShell : rest.command])), ...(timeout ? { [h.timeout || 'timeout']: h.ms ? timeout * 1000 : timeout } : {}) };
      const toolEvent = event === 'PreToolUse' || event === 'PostToolUse' || event === 'PermissionRequest';
      if (h.style === 'flat' || (h.style === 'mixed' && !toolEvent)) items.push({ ...(matcher ? { matcher } : {}), ...one });
      else items.push({ ...(matcher ? { matcher } : h.matcherAlways ? { matcher: h.matcherAlways } : {}), hooks: [one] });
    }
    if (h.map) items = items.map(h.map);
    if (items.length) (out[name] ||= []).push(...items);
  }
  if (!Object.keys(out).length) return [];
  if (h.write) return h.write(out, { file, target: spec.id });
  if (h.wholeFile) return [{ kind: 'file', target: spec.id, path: file, content: JSON.stringify(h.wholeFile(out), null, 2) + '\n' }];
  return Object.entries(out).map(([name, items]) => ({ kind: 'json-list', target: spec.id, path: file, keyPath: [...(typeof h.key === 'function' ? h.key(file) : h.key), name], items, defaults: h.defaults }));
}

// ---- permissions ----

const KINDS = ['allow', 'ask', 'deny'];

/**
 * A rule is never written wider than it was. With no ask or deny list, an allow rule that
 * overlaps one of those is left out, because the agent could not stop the other part.
 */
function permissionItems(profile, spec, q, warn) {
  const names = Object.keys(profile.mcp.servers || {});
  const has = (kind) => q.kinds.includes(kind);
  const translate = (rule, kind) => {
    const sh = shellRule(rule);
    const tool = mcpRule(rule, names);
    const file = /^(read|edit|write)\((.+)\)$/.exec(rule);
    if (sh && q.shell) return sh.exact ? (q.shellExact ? q.shellExact(sh.prefix, kind) : kind === 'allow' ? null : q.shell(sh.prefix, kind)) : q.shell(sh.prefix, kind);
    if (tool && q.mcp !== undefined && tool.server !== '*' && (tool.tool === '*' || !tool.tool.includes('*'))) return tool.tool === '*' ? q.mcpServer?.(tool.server) : q.mcp?.(tool.server, tool.tool);
    if (file && q.fileRule && !file[2].startsWith('/')) return q.fileRule(file[1], file[2].replace(/^\.\//, ''), kind);
    return null;
  };
  const out = { allow: [], ask: [], deny: [] };
  const lost = [];
  for (const kind of ['ask', 'deny']) {
    for (const rule of profile.permissions[kind] || []) {
      const native = has(kind) ? translate(rule, kind) : null;
      if (native != null) { out[kind].push(...[].concat(native)); continue; }
      lost.push(rule);
      if (has(kind)) warn(`${kind} rule "${rule}" skipped; ${spec.label} has no rule that means exactly the same`);
    }
  }
  const tooWide = reachesInto(lost, names);
  for (const rule of profile.permissions.allow || []) {
    const native = translate(rule, 'allow');
    if (native == null) warn(`allow rule "${rule}" skipped; ${spec.label} has no rule that means exactly the same`);
    else if (tooWide(rule)) warn(`allow rule "${rule}" skipped; it overlaps an ask or deny rule that ${spec.label} cannot hold`);
    else out.allow.push(...[].concat(native));
  }
  const noList = ['ask', 'deny'].filter((k) => !has(k)).reduce((n, k) => n + (profile.permissions[k]?.length || 0), 0);
  if (noList) warn(`${noList} ask/deny rule(s) cannot be enforced; ${spec.label} has no list for them`);
  return out;
}

function permissionOps(profile, ctx, spec, where, warn) {
  const q = where.permissions;
  const file = pickFile(q.file, ctx, q.create);
  const items = permissionItems(profile, spec, q, warn);
  const any = KINDS.some((k) => items[k].length);
  if (any && q.note) ctx.notes.push(`${spec.label}: ${q.note}`);
  if (q.write) return any ? q.write({ items, file, target: spec.id }) : [];
  return KINDS.filter((k) => items[k].length).map((k) => ({
    kind: 'json-list', target: spec.id, path: file, keyPath: [...q.key, q.names?.[k] || k], items: [...new Set(items[k])], defaults: q.defaults,
  }));
}

// ---- the adapter ----

export function makeAdapter(spec) {
  const { id, label } = spec;

  function plan(profile, ctx) {
    const where = spec[ctx.scope];
    const ops = [];
    const warn = (m) => ctx.warnings.push(`${label}: ${m}`);
    if (!where) { warn(`has no ${ctx.scope === 'user' ? 'home-folder' : 'project'} config that agent-ops can write; nothing to do`); return ops; }
    for (const n of [].concat(spec.note || [])) ctx.notes.push(`${label}: ${n}`);

    const file = (p, content) => ops.push({ kind: 'file', target: id, path: resolvePath(p, ctx), content });
    if (profile.rules != null) {
      if (!where.rules) warn(`rules not written; ${where.rulesWhy || 'agent-ops has no rules file for it'}`);
      else if (where.rulesImport) { file('AGENTS.md', profile.rules); file(where.rules, where.rulesImport); }
      else file(where.rules, where.rulesFront ? withFrontmatter(where.rulesFront, profile.rules) : profile.rules);
    }
    const viaOther = ctx.scope === 'project' && (spec.readsRulesOf || []).find((t) => ctx.targets.includes(t));
    if (profile.scopedRules.length && viaOther) ctx.notes.push(`${label}: ${profile.scopedRules.length} scoped rule(s) already readable from the ${viaOther} files; no second copy`);
    else if (profile.scopedRules.length) {
      const d = where.ruleDir;
      if (!d) warn(`${profile.scopedRules.length} scoped rule(s) skipped; agent-ops knows no rules folder for it`);
      else for (const r of profile.scopedRules) {
        const apply = ruleApply(r.data);
        const { globs, description } = r.data;
        if (!d.front) {
          // Every file loads every time, so say in words what the rule covers.
          const lead = apply === 'glob' ? `This applies only to files matching ${globs}.\n\n` : '';
          if (apply === 'manual') { warn(`rule "${r.name}" skipped; it is manual-only, and ${label} would load it every time`); continue; }
          file(`${d.dir}/${r.name}${d.ext || '.md'}`, lead + r.body.replace(/^\n+/, ''));
          continue;
        }
        const data = (typeof d.front === 'function' ? d.front : FRONT[d.front])({ apply, globs, description, name: r.name });
        if (!data) warn(`rule "${r.name}" skipped; ${label} cannot load a rule ${apply === 'manual' ? 'on request only' : 'when the agent decides'}`);
        else file(`${d.dir}/${r.name}${d.ext || '.md'}`, withFrontmatter(data, r.body));
      }
    }
    if (where.more) ops.push(...where.more({ profile, ctx, target: id, resolve: (p) => resolvePath(p, ctx) }));
    if (profile.skills.length) {
      if (where.skills?.length) ops.push(...skillOpsFor(profile, ctx, spec));
      else warn(`${profile.skills.length} skill(s) not written; ${where.skillsWhy || 'agent-ops knows no skills folder for it'}`);
    }
    if (where.mcp) ops.push(...mcpOps(profile, ctx, spec, where, warn));
    else if (servers(profile, id).length) warn(`MCP servers not written; ${where.mcpWhy || `agent-ops has no ${ctx.scope === 'user' ? 'home-folder' : 'project'} MCP file for it`}`);
    if (Object.keys(profile.hooks).length) {
      if (where.hooks) ops.push(...hookOps(profile, ctx, spec, where, warn));
      else warn(`hooks not written; ${where.hooksWhy || 'agent-ops cannot write them for it'}`);
    }
    if (KINDS.some((k) => profile.permissions[k]?.length)) {
      if (where.permissions) ops.push(...permissionOps(profile, ctx, spec, where, warn));
      else warn(`permissions not written; ${where.permissionsWhy || 'agent-ops cannot write them for it'}`);
    }
    return ops;
  }

  function importFrom(ctx, report) {
    const where = spec[ctx.scope];
    if (!where) throw new Error(`${label} has no ${ctx.scope} config`);
    const out = { skills: [], scopedRules: [], mcp: { servers: {} }, hooks: {}, permissions: {} };
    if (where.rules) {
      const own = readText(resolvePath(where.rules, ctx));
      const text = where.rulesImport && (own == null || own.trim() === where.rulesImport.trim()) ? readText(path.join(ctx.root, 'AGENTS.md')) : own;
      if (text != null) out.rules = frontmatter(text).body;
    }
    const d = where.ruleDir;
    if (d) {
      const dir = resolvePath(d.dir, ctx);
      for (const f of walk(dir).filter((f) => f.endsWith(d.ext || '.md'))) {
        const { data, body } = frontmatter(readText(path.join(dir, f)));
        out.scopedRules.push({ name: f.slice(0, -(d.ext || '.md').length).replace(/[\\/]/g, '-'), text: withFrontmatter(readFront(data), body) });
      }
    }
    if (where.skills) out.skills = readSkillsDirs(where.skills.map((p) => resolvePath(p, ctx)), report);
    const m = where.mcp;
    if (m) {
      const file = pickFile(m.file, ctx, m.create);
      if (file && exists(file)) {
        if (m.format === 'yaml' || m.format === 'toml') report.notes.push(`${label}: MCP servers in ${path.basename(file)} were not imported; reading ${m.format.toUpperCase()} is not supported yet`);
        else for (const [name, raw] of entriesOf(at(readJson(file, {}), typeof m.key === 'function' ? m.key(file, safeJson(file)) : m.key))) {
          if (raw && typeof raw === 'object') out.mcp.servers[name] = importServer(name, canonicalRefs(readEntry(raw, m), m.ref ?? spec.ref), report);
        }
      }
    }
    const h = where.hooks;
    if (h && !h.wholeFile && !h.write && h.style !== 'flat' && h.style !== 'mixed' && !h.map) {
      const file = pickFile(h.file, ctx);
      const found = at(readJson(file, {}), typeof h.key === 'function' ? h.key(file) : h.key) || {};
      const back = Object.fromEntries(Object.entries(h.events).map(([k, v]) => [v, k]));
      const nested = {};
      for (const [event, list] of Object.entries(found)) {
        if (!Array.isArray(list)) continue;
        if (!back[event]) { report.notes.push(`${list.length} ${event} hook(s) skipped; only ${label} has that event`); continue; }
        nested[back[event]] = list.map((e) => ({ ...e, hooks: (e.hooks || []).map((x) => (h.ms && x.timeout ? { ...x, timeout: x.timeout / 1000 } : x)) }));
      }
      out.hooks = flattenHooks(nested, id, h.tools);
    }
    return out;
  }

  return { id, label, spec, plan, importFrom };
}

/** Any agent's rule frontmatter -> description, globs, apply. */
function readFront(d) {
  let globs = d.globs || d.glob || d.paths || d.applyTo || d.fileMatchPattern;
  if (/^\[.*\]$/.test(globs || '')) globs = globs.slice(1, -1).split(/,(?![^{]*\})/).map((g) => g.trim().replace(/^["']|["']$/g, '')).join(', ');
  const how = d.trigger || d.inclusion || d.type;
  const apply = globs && globs !== '**' ? 'glob'
    : /^(manual)$/.test(how) ? 'manual'
      : /^(model_decision|auto|agent_requested)$/.test(how) || (d.alwaysApply === 'false' && d.description) ? 'agent'
        : d.alwaysApply === 'false' ? 'manual' : 'always';
  return { description: d.description, globs: apply === 'glob' ? globs : undefined, apply };
}
