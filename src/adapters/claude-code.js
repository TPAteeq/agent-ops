import path from 'node:path';
import { exists, readText, readJson, walk, frontmatter, withFrontmatter } from '../fsutil.js';
import { mapRefs } from '../secrets.js';
import {
  nestedHooks, flattenHooks, ruleApply, skillOpsFor, servers, transportOf,
  readSkillsDir, commandsAsSkills, importServer, readMcpFile,
} from './common.js';

export const id = 'claude-code';
export const label = 'Claude Code';
export const skillDirs = { project: ['.claude/skills'], user: ['~/.claude/skills'] };

function paths(ctx) {
  const claudeDir = ctx.scope === 'user' ? path.join(ctx.home, '.claude') : path.join(ctx.root, '.claude');
  return {
    memory: ctx.scope === 'user' ? path.join(claudeDir, 'CLAUDE.md') : path.join(ctx.root, 'CLAUDE.md'),
    rules: path.join(claudeDir, 'rules'),
    skills: path.join(claudeDir, 'skills'),
    commands: path.join(claudeDir, 'commands'),
    mcp: ctx.scope === 'user' ? path.join(ctx.home, '.claude.json') : path.join(ctx.root, '.mcp.json'),
    settings: path.join(claudeDir, 'settings.json'),
  };
}

const PERM = { shell: 'Bash', read: 'Read', edit: 'Edit', write: 'Write', web: 'WebFetch', search: 'Grep' };

export function toNativePermission(rule) {
  const m = /^([a-z]+)(\(.*\))?$/.exec(rule);
  if (m && PERM[m[1]]) return PERM[m[1]] + (m[2] || '');
  return rule; // mcp__server__tool and anything already native
}

function fromNativePermission(rule) {
  const m = /^([A-Za-z]+)(\(.*\))?$/.exec(rule);
  const back = Object.fromEntries(Object.entries(PERM).map(([k, v]) => [v, k]));
  if (m && back[m[1]]) return back[m[1]] + (m[2] || '');
  return rule;
}

export function plan(profile, ctx) {
  const p = paths(ctx);
  const ops = [];
  const warn = (m) => ctx.warnings.push(`${label}: ${m}`);

  if (profile.rules != null) {
    if (ctx.scope === 'project') {
      // Claude Code reads CLAUDE.md; point it at the shared AGENTS.md instead of copying.
      ops.push({ kind: 'file', target: id, path: path.join(ctx.root, 'AGENTS.md'), content: profile.rules });
      ops.push({ kind: 'file', target: id, path: p.memory, content: '@AGENTS.md\n' });
    } else {
      ops.push({ kind: 'file', target: id, path: p.memory, content: profile.rules });
    }
  }
  for (const r of profile.scopedRules) {
    const apply = ruleApply(r.data);
    const data = { description: r.data.description };
    if (apply === 'glob') data.paths = r.data.globs;
    if (apply === 'manual') warn(`rule "${r.name}" is manual-only; Claude Code loads rules automatically, so it is written as a normal rule`);
    ops.push({ kind: 'file', target: id, path: path.join(p.rules, `${r.name}.md`), content: withFrontmatter(data, r.body) });
  }

  ops.push(...skillOpsFor(profile, ctx, { id, label }));

  const entries = {};
  for (const [name, s] of servers(profile, id)) {
    const e = { type: transportOf(s) };
    if (s.command) { e.command = s.command; e.args = s.args || []; }
    if (s.url) e.url = s.url;
    if (s.env) e.env = s.env;
    if (s.headers) e.headers = s.headers;
    if (s.disabled) warn(`server "${name}" is disabled in the profile; Claude Code has no disabled flag, so it is left out`);
    if (!s.disabled) entries[name] = mapRefs(e, (n) => `\${${n}}`);
  }
  ops.push({ kind: 'json-map', target: id, path: p.mcp, keyPath: ['mcpServers'], entries });

  const hooks = nestedHooks(profile.hooks, id, profile.dir, warn);
  for (const [event, list] of Object.entries(hooks)) {
    ops.push({ kind: 'json-list', target: id, path: p.settings, keyPath: ['hooks', event], items: list });
  }
  for (const kind of ['allow', 'ask', 'deny']) {
    const rules = (profile.permissions[kind] || []).map(toNativePermission);
    if (rules.length) ops.push({ kind: 'json-list', target: id, path: p.settings, keyPath: ['permissions', kind], items: rules });
  }
  return ops;
}

export function importFrom(ctx, report) {
  const p = paths(ctx);
  const out = { skills: [], scopedRules: [], mcp: { servers: {} }, hooks: {}, permissions: {} };

  let rules = readText(p.memory);
  if (rules != null && /^\s*@AGENTS\.md\s*$/.test(rules)) rules = readText(path.join(ctx.root, 'AGENTS.md'));
  if (rules == null && ctx.scope === 'project') rules = readText(path.join(ctx.root, 'AGENTS.md'));
  if (rules != null) {
    out.rules = rules;
    if (/^@\S+/m.test(rules)) report.notes.push('CLAUDE.md has @imports; imported files are not copied. Inline them into AGENTS.md if every agent needs them');
  }

  for (const f of walk(p.rules).filter((f) => f.endsWith('.md'))) {
    const { data, body } = frontmatter(readText(path.join(p.rules, f)));
    const fm = { description: data.description };
    if (data.paths) { fm.globs = data.paths; fm.apply = 'glob'; }
    out.scopedRules.push({ name: f.replace(/\.md$/, '').replace(/[\\/]/g, '-'), text: withFrontmatter(fm, body) });
  }

  out.skills.push(...readSkillsDir(p.skills, report));
  const cmds = commandsAsSkills(p.commands).filter((c) => !out.skills.some((s) => s.name === c.name));
  if (cmds.length) report.notes.push(`${cmds.length} slash command(s) became skills (${cmds.map((c) => c.name).join(', ')})`);
  out.skills.push(...cmds);
  if (exists(path.join(path.dirname(p.skills), 'agents'))) report.notes.push('subagents (.claude/agents) are not portable yet and were skipped');

  for (const [name, raw] of Object.entries(readMcpFile(p.mcp))) out.mcp.servers[name] = importServer(name, raw, report);

  const settings = readJson(p.settings, {});
  out.hooks = flattenHooks(settings.hooks, id);
  for (const list of Object.values(out.hooks)) {
    for (const h of list) {
      if (h.command && /(^|\s)(\/|~\/)/.test(h.command)) report.notes.push(`hook "${h.command.slice(0, 60)}" uses an absolute path; move the script into the profile's hooks/ folder and call it as \${AGENTOPS_PROFILE}/hooks/...`);
    }
  }
  for (const kind of ['allow', 'ask', 'deny']) {
    const rules = settings.permissions?.[kind];
    if (rules?.length) out.permissions[kind] = rules.map(fromNativePermission);
  }
  return out;
}

