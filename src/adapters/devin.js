// Devin CLI / Devin Desktop (local). Formats from docs.devin.ai/cli/extensibility.
import path from 'node:path';
import fs from 'node:fs';
import { exists, readText, readJson, walk, frontmatter, withFrontmatter } from '../fsutil.js';

const readBytes = (p) => (exists(p) ? fs.readFileSync(p) : null);
import { mapRefs, refsIn } from '../secrets.js';
import {
  nestedHooks, flattenHooks, ruleApply, skillOps, servers, transportOf,
  readSkillsDir, importServer, readMcpFile,
} from './common.js';

export const id = 'devin';
export const label = 'Devin';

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

export function plan(profile, ctx) {
  const p = paths(ctx);
  const ops = [];
  const warn = (m) => ctx.warnings.push(`${label}: ${m}`);
  // Devin reads CLAUDE.md, AGENTS.md, .claude/skills and .agents/skills in place. Anything
  // already there (or written there by Claude Code in this run) must not get a second copy.
  const claudeToo = ctx.targets.includes('claude-code');
  const inPlace = (rel, data) => ctx.scope === 'project' && (() => {
    const cur = readBytes(path.join(ctx.root, rel));
    return cur != null && Buffer.from(data).equals(cur);
  })();

  if (profile.rules != null) {
    const viaClaude = ['CLAUDE.md', 'AGENTS.md'].find((f) => inPlace(f, profile.rules));
    if (viaClaude && viaClaude !== 'AGENTS.md') ctx.notes.push(`Devin: rules already readable from ${viaClaude}; not written again`);
    else if (!(claudeToo && ctx.scope === 'project')) ops.push({ kind: 'file', target: id, path: p.rulesFile, content: profile.rules });
  }
  for (const r of profile.scopedRules) {
    const data = { trigger: TRIGGER[ruleApply(r.data)], description: r.data.description, globs: r.data.globs };
    ops.push({ kind: 'file', target: id, path: path.join(p.rules, `${r.name}.md`), content: withFrontmatter(data, r.body) });
  }

  const readable = [];
  for (const sk of profile.skills) {
    const md = sk.files.find((f) => f.rel === 'SKILL.md').data;
    const there = (claudeToo && ctx.scope === 'project')
      || ['.claude/skills', '.agents/skills'].some((d) => inPlace(`${d}/${sk.name}/SKILL.md`, md));
    if (there) readable.push(sk.name);
    else ops.push(...skillOps({ skills: [sk] }, p.skills, id));
  }
  if (readable.length) ctx.notes.push(`Devin: ${readable.length} skill(s) already readable from .claude/skills or .agents/skills; no second copy (${readable.join(', ')})`);

  const shared = {};
  const local = {};
  for (const [name, s] of servers(profile, id)) {
    const e = {};
    if (s.command) { e.command = s.command; if (s.args) e.args = s.args; if (s.env) e.env = s.env; }
    if (s.url) { e.url = s.url; e.transport = transportOf(s) === 'sse' ? 'sse' : 'http'; if (s.headers) e.headers = s.headers; }
    if (s.disabled) e.disabled = true;
    const names = [...refsIn(e)];
    if (names.length && ctx.materialize) {
      // Devin documents ${env:VAR} only for OAuth fields, so put real values in the
      // gitignored local file and keep the shared file free of them.
      local[name] = mapRefs(e, (n) => ctx.resolve(n));
    } else {
      if (names.length) warn(`server "${name}" uses ${names.join(', ')} via \${env:...}; Devin documents that only for OAuth fields. If it fails, re-run with --materialize`);
      shared[name] = mapRefs(e, (n) => `\${env:${n}}`);
    }
  }
  ops.push({ kind: 'json-map', target: id, path: p.mcp, keyPath: ['mcpServers'], entries: shared });
  if (p.mcpLocal !== p.mcp) ops.push({ kind: 'json-map', target: id, path: p.mcpLocal, keyPath: ['mcpServers'], entries: local });
  else if (Object.keys(local).length) {
    warn('--materialize at user scope writes secret values into ~/.config/devin/mcp_config.json');
    ops.at(-1).entries = { ...shared, ...local };
  }

  const hooks = nestedHooks(profile.hooks, id, profile.dir, warn);
  if (p.hooksFile) {
    if (Object.keys(hooks).length) ops.push({ kind: 'file', target: id, path: p.hooksFile, content: JSON.stringify(hooks, null, 2) + '\n' });
  } else {
    for (const [event, list] of Object.entries(hooks)) ops.push({ kind: 'json-list', target: id, path: p.config, keyPath: ['hooks', event], items: list });
  }

  for (const kind of ['allow', 'ask', 'deny']) {
    const all = profile.permissions[kind] || [];
    const mcp = all.filter((r) => r.startsWith('mcp__'));
    if (mcp.length < all.length) warn(`${all.length - mcp.length} ${kind} rule(s) skipped; Devin's documented permission rules cover MCP tools only`);
    if (mcp.length) ops.push({ kind: 'json-list', target: id, path: p.config, keyPath: ['permissions', kind], items: mcp });
  }
  return ops;
}

export function importFrom(ctx, report) {
  const p = paths(ctx);
  const out = { skills: readSkillsDir(p.skills, report), scopedRules: [], mcp: { servers: {} }, hooks: {}, permissions: {} };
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
  for (const kind of ['allow', 'ask', 'deny']) if (cfg.permissions?.[kind]?.length) out.permissions[kind] = cfg.permissions[kind];
  return out;
}
