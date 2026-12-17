import path from 'node:path';
import { exists, readText, readJson, walk, frontmatter, withFrontmatter } from '../fsutil.js';
import { mapRefs } from '../secrets.js';
import {
  nestedHooks, flattenHooks, withoutClaudeHooks, shellRule, mcpRule, ruleApply, skillOpsFor, servers, readSkillsDirs, importServer, readMcpFile,
} from './common.js';

export const id = 'cursor';
export const label = 'Cursor';
export const skillDirs = { project: ['.cursor/skills', '.agents/skills', '.claude/skills'], user: ['~/.cursor/skills', '~/.agents/skills', '~/.claude/skills'] };

function paths(ctx) {
  const base = ctx.scope === 'user' ? path.join(ctx.home, '.cursor') : path.join(ctx.root, '.cursor');
  return {
    rulesFile: ctx.scope === 'user' ? null : path.join(ctx.root, 'AGENTS.md'),
    rules: path.join(base, 'rules'),
    skills: path.join(base, 'skills'),
    mcp: path.join(base, 'mcp.json'),
    hooks: path.join(base, 'hooks.json'),
    permissions: path.join(base, 'permissions.json'),
  };
}

const EVENTS = {
  SessionStart: 'sessionStart', SessionEnd: 'sessionEnd', UserPromptSubmit: 'beforeSubmitPrompt',
  PreToolUse: 'preToolUse', PostToolUse: 'postToolUse', PreCompact: 'preCompact',
  Stop: 'stop', SubagentStart: 'subagentStart', SubagentStop: 'subagentStop',
};

function hookOps(profile, ctx, file, warn) {
  // Cursor translates Claude Code's matchers itself, except one for every MCP tool.
  const hooks = nestedHooks(withoutClaudeHooks(profile, ctx, id, label, ['mcp']), id, profile.dir, warn);
  return Object.entries(hooks).flatMap(([event, list]) => {
    if (!EVENTS[event]) { warn(`${list.length} ${event} hook(s) skipped; Cursor has no such event`); return []; }
    const items = list.map(({ matcher, hooks: [{ type, ...hook }] }) => ({ ...(type === 'command' ? {} : { type }), ...hook, ...(matcher ? { matcher } : {}) }));
    return [{ kind: 'json-list', target: id, path: file, keyPath: ['hooks', EVENTS[event]], items, defaults: { version: 1 } }];
  });
}

/**
 * Cursor's desktop agent has allowlists only. A rule is left out when it would also allow
 * something the profile asks about or denies, because Cursor could not stop that part.
 */
function permissionOps(profile, file, warn) {
  const names = Object.keys(profile.mcp.servers || {});
  const limits = [...(profile.permissions.ask || []), ...(profile.permissions.deny || [])];
  // A limit we cannot parse could cover anything, so it counts as a clash.
  const shellLimits = limits.filter((r) => /^shell\b/.test(r)).map((r) => shellRule(r)?.prefix ?? '');
  const mcpLimits = limits.map((r) => mcpRule(r, names)).filter(Boolean);
  const word = (long, short) => !short || long === short || long.startsWith(`${short} `);
  const glob = (x, y) => x.includes('*') || y.includes('*') || x === y;
  const terminal = [];
  const mcp = [];
  for (const rule of profile.permissions.allow || []) {
    const sh = shellRule(rule);
    const tool = mcpRule(rule, names);
    if (sh && !sh.exact && !sh.prefix.includes(':')) {
      if (shellLimits.some((l) => word(l, sh.prefix) || word(sh.prefix, l))) warn(`allow rule "${rule}" skipped; it overlaps an ask or deny rule, and Cursor has only an allowlist`);
      else terminal.push(sh.prefix);
    } else if (tool) {
      if (mcpLimits.some((l) => glob(l.server, tool.server) && glob(l.tool, tool.tool))) warn(`allow rule "${rule}" skipped; it overlaps an ask or deny rule, and Cursor has only an allowlist`);
      else mcp.push(`${tool.server}:${tool.tool}`);
    } else warn(`allow rule "${rule}" skipped; Cursor has no rule that means exactly the same`);
  }
  if (limits.length) warn(`${limits.length} ask/deny rule(s) cannot be enforced; Cursor has only an allowlist. Use a PreToolUse hook to block something there`);
  const ops = [];
  if (terminal.length) ops.push({ kind: 'json-list', target: id, path: file, keyPath: ['terminalAllowlist'], items: [...new Set(terminal)] });
  if (mcp.length) ops.push({ kind: 'json-list', target: id, path: file, keyPath: ['mcpAllowlist'], items: [...new Set(mcp)] });
  return ops;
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
  ops.push(...skillOpsFor(profile, ctx, { id, label }));

  const entries = {};
  for (const [name, s] of servers(profile, id)) {
    if (s.disabled) continue;
    const e = {};
    if (s.command) { e.type = 'stdio'; e.command = s.command; e.args = s.args || []; if (s.env) e.env = s.env; }
    if (s.url) { e.url = s.url; if (s.headers) e.headers = s.headers; }
    entries[name] = mapRefs(e, (n) => `\${env:${n}}`);
  }
  ops.push({ kind: 'json-map', target: id, path: p.mcp, keyPath: ['mcpServers'], entries });

  ops.push(...hookOps(profile, ctx, p.hooks, warn));
  const perms = permissionOps(profile, p.permissions, warn);
  if (perms.length) ctx.notes.push('Cursor: the allowlists in .cursor/permissions.json replace the ones in Cursor Settings while they exist');
  ops.push(...perms);
  return ops;
}

export function importFrom(ctx, report) {
  const p = paths(ctx);
  const out = { skills: readSkillsDirs(ctx.skillDirs(id).slice(0, 2), report), scopedRules: [], mcp: { servers: {} }, hooks: {}, permissions: {} };
  if (p.rulesFile) { const r = readText(p.rulesFile); if (r != null) out.rules = r; }
  for (const f of walk(p.rules).filter((f) => /\.mdc?$/.test(f))) {
    const { data, body } = frontmatter(readText(path.join(p.rules, f)));
    const apply = data.alwaysApply === 'true' ? 'always' : data.globs ? 'glob' : data.description ? 'agent' : 'manual';
    out.scopedRules.push({ name: f.replace(/\.mdc?$/, '').replace(/[\\/]/g, '-'), text: withFrontmatter({ description: data.description, globs: data.globs, apply }, body) });
  }
  for (const [name, s] of Object.entries(readMcpFile(p.mcp))) out.mcp.servers[name] = importServer(name, s, report);
  const back = Object.fromEntries(Object.entries(EVENTS).map(([k, v]) => [v, k]));
  const nested = {};
  for (const [event, list] of Object.entries(readJson(p.hooks, {}).hooks || {})) {
    if (!list.length) continue;
    if (!back[event]) { report.notes.push(`${list.length} ${event} hook(s) skipped; only Cursor has that event`); continue; }
    nested[back[event]] = list.map(({ matcher, ...hook }) => ({ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', ...hook }] }));
  }
  out.hooks = flattenHooks(nested, id);
  if (exists(p.permissions)) {
    const c = readJson(p.permissions, {});
    const allow = [
      ...(c.terminalAllowlist || []).filter((r) => !/[:*]/.test(r)).map((r) => `shell(${r}:*)`),
      ...(c.mcpAllowlist || []).filter((r) => r.includes(':')).map((r) => (r === '*:*' ? 'mcp__*' : `mcp__${r.replace(':', '__')}`)),
    ];
    if (allow.length) out.permissions.allow = allow;
  }
  return out;
}
