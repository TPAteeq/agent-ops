import path from 'node:path';
import { readText, walk, frontmatter, withFrontmatter } from '../fsutil.js';
import { mapRefs } from '../secrets.js';
import { ruleApply, sharedSkillOps, sharedSkillsDir, servers, readSkillsDirs, importServer, readMcpFile } from './common.js';

export const id = 'cursor';
export const label = 'Cursor';

function paths(ctx) {
  const base = ctx.scope === 'user' ? path.join(ctx.home, '.cursor') : path.join(ctx.root, '.cursor');
  return {
    rulesFile: ctx.scope === 'user' ? null : path.join(ctx.root, 'AGENTS.md'),
    rules: path.join(base, 'rules'),
    skills: path.join(base, 'skills'),
    mcp: path.join(base, 'mcp.json'),
  };
}

export function plan(profile, ctx) {
  const p = paths(ctx);
  const ops = [];
  const warn = (m) => ctx.warnings.push(`${label}: ${m}`);

  if (profile.rules != null) {
    if (p.rulesFile) ops.push({ kind: 'file', target: id, path: p.rulesFile, content: profile.rules });
    else warn('user-level rules live in Cursor Settings > Rules, not in a file; paste AGENTS.md there');
  }
  if (ctx.scope === 'project') {
    for (const r of profile.scopedRules) {
      const apply = ruleApply(r.data);
      const data = { description: r.data.description, globs: r.data.globs, alwaysApply: apply === 'always' ? 'true' : 'false' };
      ops.push({ kind: 'file', target: id, path: path.join(p.rules, `${r.name}.mdc`), content: withFrontmatter(data, r.body) });
    }
  }
  ops.push(...sharedSkillOps(profile, ctx, id, label));

  const entries = {};
  for (const [name, s] of servers(profile, id)) {
    if (s.disabled) continue;
    const e = {};
    if (s.command) { e.type = 'stdio'; e.command = s.command; e.args = s.args || []; if (s.env) e.env = s.env; }
    if (s.url) { e.url = s.url; if (s.headers) e.headers = s.headers; }
    entries[name] = mapRefs(e, (n) => `\${env:${n}}`);
  }
  ops.push({ kind: 'json-map', target: id, path: p.mcp, keyPath: ['mcpServers'], entries });

  if (Object.keys(profile.hooks).length) warn('hooks are not converted yet (Cursor uses different event names)');
  if (Object.keys(profile.permissions).length) warn('permissions are not converted yet');
  return ops;
}

export function importFrom(ctx, report) {
  const p = paths(ctx);
  const out = { skills: readSkillsDirs([p.skills, sharedSkillsDir(ctx)], report), scopedRules: [], mcp: { servers: {} }, hooks: {}, permissions: {} };
  if (p.rulesFile) { const r = readText(p.rulesFile); if (r != null) out.rules = r; }
  for (const f of walk(p.rules).filter((f) => /\.mdc?$/.test(f))) {
    const { data, body } = frontmatter(readText(path.join(p.rules, f)));
    const apply = data.alwaysApply === 'true' ? 'always' : data.globs ? 'glob' : data.description ? 'agent' : 'manual';
    out.scopedRules.push({ name: f.replace(/\.mdc?$/, '').replace(/[\\/]/g, '-'), text: withFrontmatter({ description: data.description, globs: data.globs, apply }, body) });
  }
  for (const [name, s] of Object.entries(readMcpFile(p.mcp))) out.mcp.servers[name] = importServer(name, s, report);
  return out;
}
