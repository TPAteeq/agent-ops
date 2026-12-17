// Devin CLI / Devin Desktop (local). Formats from docs.devin.ai/cli/extensibility.
import path from 'node:path';
import { exists, readText, readJson, walk, frontmatter, withFrontmatter } from '../fsutil.js';
import { mapRefs, refsIn } from '../secrets.js';
import {
  nestedHooks, flattenHooks, withoutClaudeHooks, reachesInto, shellRule, ruleApply, skillOpsFor, servers, transportOf,
  readSkillsDirs, importServer, readMcpFile,
} from './common.js';

export const id = 'devin';
export const label = 'Devin';
export const skillDirs = { project: ['.devin/skills', '.agents/skills', '.claude/skills'], user: ['~/.config/devin/skills', '~/.agents/skills', '~/.claude/skills'] };

function paths(ctx) {
  if (ctx.scope === 'user') {
    const cfg = path.join(ctx.home, '.config', 'devin');
    return {
      rulesFile: path.join(ctx.home, '.devin', 'global_rules.md'),
      rules: path.join(ctx.home, '.devin', 'rules'),
      skills: path.join(cfg, 'skills'),
      mcp: path.join(cfg, 'mcp_config.json'),
      mcpLocal: path.join(cfg, 'mcp_config.json'),
      hooksFile: null,
      config: path.join(cfg, 'config.json'),
    };
  }
  const d = path.join(ctx.root, '.devin');
  return {
    rulesFile: path.join(ctx.root, 'AGENTS.md'),
    rules: path.join(d, 'rules'),
    skills: path.join(d, 'skills'),
    mcp: path.join(d, 'mcp_config.json'),
    mcpLocal: path.join(d, 'mcp_config.local.json'),
    hooksFile: path.join(d, 'hooks.v1.json'),
    config: path.join(d, 'config.json'),
  };
}

const TRIGGER = { always: 'always_on', glob: 'glob', agent: 'model_decision', manual: 'manual' };
const APPLY = Object.fromEntries(Object.entries(TRIGGER).map(([k, v]) => [v, k]));

/**
 * Devin rules: Exec(prefix), Read(glob), Write(glob), mcp__server__tool. Returns null when
 * the nearest Devin rule would allow more than the profile does.
 */
export function toNativePermission(rule, kind) {
  if (rule.startsWith('mcp__') || /^(Exec|Read|Write|Fetch)\(/.test(rule)) return rule;
  const sh = shellRule(rule);
  // Exec() always matches by prefix, so an exact command can be denied or asked, not allowed.
  if (sh) return sh.exact && kind === 'allow' ? null : `Exec(${sh.prefix})`;
  const m = /^(read|edit|write)\((.+)\)$/.exec(rule);
  if (!m) return null;
  const [, tool, pattern] = m;
  // Write() covers editing too, so a write-only allow would grant more than it says.
  if (tool === 'write' && kind === 'allow') return null;
  if (pattern.startsWith('/')) return null; // Claude Code and Devin anchor these differently
  return `${tool === 'read' ? 'Read' : 'Write'}(${pattern.replace(/^\.\//, '')})`;
}

function fromNativePermission(rule) {
  const m = /^(Exec|Read|Write)\((.+)\)$/.exec(rule);
  if (!m) return rule;
  return m[1] === 'Exec' ? `shell(${m[2]}:*)` : `${m[1] === 'Write' ? 'edit' : 'read'}(${m[2]})`;
}

export function plan(profile, ctx) {
  const p = paths(ctx);
  const ops = [];
  const warn = (m) => ctx.warnings.push(`${label}: ${m}`);
  // Devin reads Claude Code's and Cursor's files in place. Anything already there, or
  // written there in this run, must not get a second copy.
  const base = ctx.scope === 'user' ? ctx.home : ctx.root;
  const claudeToo = ctx.targets.includes('claude-code');

  if (profile.rules != null) {
    const claudeMd = ctx.scope === 'user' ? '.claude/CLAUDE.md' : 'CLAUDE.md';
    // At project scope Claude Code's CLAUDE.md only points at AGENTS.md, which this run writes.
    if (claudeToo ? ctx.scope === 'user' : readText(path.join(base, claudeMd)) === profile.rules) {
      ctx.notes.push(`Devin: rules already readable from ${claudeMd}; not written again`);
    } else ops.push({ kind: 'file', target: id, path: p.rulesFile, content: profile.rules });
  }
  const viaCursor = (r) => ctx.scope === 'project'
    && (ctx.targets.includes('cursor') || exists(path.join(base, '.cursor', 'rules', `${r.name}.mdc`)));
  const cursorRules = profile.scopedRules.filter(viaCursor);
  if (cursorRules.length) ctx.notes.push(`Devin: ${cursorRules.length} scoped rule(s) already readable from .cursor/rules; no second copy`);
  for (const r of profile.scopedRules.filter((r) => !cursorRules.includes(r))) {
    const data = { trigger: TRIGGER[ruleApply(r.data)], description: r.data.description, globs: r.data.globs };
    ops.push({ kind: 'file', target: id, path: path.join(p.rules, `${r.name}.md`), content: withFrontmatter(data, r.body) });
  }
  ops.push(...skillOpsFor(profile, ctx, { id, label }));

  const shared = {};
  const local = {};
  for (const [name, s] of servers(profile, id)) {
    const e = {};
    if (s.command) { e.command = s.command; if (s.args) e.args = s.args; if (s.env) e.env = s.env; }
    if (s.url) { e.url = s.url; e.transport = transportOf(s) === 'sse' ? 'sse' : 'http'; if (s.headers) e.headers = s.headers; }
    if (s.disabled) e.disabled = true;
    const names = [...refsIn(e)];
    if (names.length && ctx.materialize) {
      // Real values go in the gitignored local file; the shared file stays free of them.
      local[name] = mapRefs(e, (n) => ctx.resolve(n));
    } else {
      // ${env:VAR} in env and headers: undocumented, checked against Devin CLI 3000.17.20.
      shared[name] = mapRefs(e, (n) => `\${env:${n}}`);
    }
  }
  ops.push({ kind: 'json-map', target: id, path: p.mcp, keyPath: ['mcpServers'], entries: shared });
  if (p.mcpLocal !== p.mcp) ops.push({ kind: 'json-map', target: id, path: p.mcpLocal, keyPath: ['mcpServers'], entries: local });
  else if (Object.keys(local).length) {
    warn('--materialize at user scope writes secret values into ~/.config/devin/mcp_config.json');
    ops.at(-1).entries = { ...shared, ...local };
  }

  const hooks = nestedHooks(withoutClaudeHooks(profile, ctx, id, label, ['shell', 'read', 'edit', 'write', 'search', 'web']), id, profile.dir, warn);
  if (p.hooksFile) {
    if (Object.keys(hooks).length) ops.push({ kind: 'file', target: id, path: p.hooksFile, content: JSON.stringify(hooks, null, 2) + '\n' });
  } else {
    for (const [event, list] of Object.entries(hooks)) ops.push({ kind: 'json-list', target: id, path: p.config, keyPath: ['hooks', event], items: list });
  }

  const lost = ['ask', 'deny'].flatMap((k) => (profile.permissions[k] || []).filter((r) => !toNativePermission(r, k)));
  const tooWide = reachesInto(lost, Object.keys(profile.mcp.servers || {}));
  for (const kind of ['allow', 'ask', 'deny']) {
    const all = profile.permissions[kind] || [];
    const items = [];
    for (const rule of all) {
      const native = toNativePermission(rule, kind);
      if (native && kind === 'allow' && tooWide(fromNativePermission(rule))) warn(`allow rule "${rule}" skipped; it overlaps an ask or deny rule that Devin cannot hold`);
      else if (native) items.push(native);
      else warn(`${kind} rule "${rule}" skipped; Devin has no rule that means exactly the same`);
    }
    if (items.length) ops.push({ kind: 'json-list', target: id, path: p.config, keyPath: ['permissions', kind], items: [...new Set(items)] });
  }
  return ops;
}

export function importFrom(ctx, report) {
  const p = paths(ctx);
  const out = { skills: readSkillsDirs(ctx.skillDirs(id).slice(0, 2), report), scopedRules: [], mcp: { servers: {} }, hooks: {}, permissions: {} };
  const rules = readText(p.rulesFile);
  if (rules != null) out.rules = rules;
  for (const f of walk(p.rules).filter((f) => f.endsWith('.md'))) {
    const { data, body } = frontmatter(readText(path.join(p.rules, f)));
    const fm = { description: data.description, globs: data.globs, apply: APPLY[data.trigger] };
    out.scopedRules.push({ name: f.replace(/\.md$/, '').replace(/[\\/]/g, '-'), text: withFrontmatter(fm, body) });
  }
  const raw = { ...readMcpFile(p.mcp), ...(p.mcpLocal !== p.mcp ? readMcpFile(p.mcpLocal) : {}) };
  for (const [name, s] of Object.entries(raw)) out.mcp.servers[name] = importServer(name, s, report);
  if (p.hooksFile && exists(p.hooksFile)) out.hooks = flattenHooks(readJson(p.hooksFile, {}), id);
  const cfg = readJson(p.config, {});
  if (cfg.hooks) out.hooks = { ...out.hooks, ...flattenHooks(cfg.hooks, id) };
  for (const kind of ['allow', 'ask', 'deny']) if (cfg.permissions?.[kind]?.length) out.permissions[kind] = cfg.permissions[kind].map(fromNativePermission);
  return out;
}
