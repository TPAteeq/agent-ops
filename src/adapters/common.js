// Pieces several adapters share: rule frontmatter, tool-name mapping, skill files.
import path from 'node:path';
import fs from 'node:fs';
import { exists, readText, readJson, walk, listDirs, frontmatter, withFrontmatter } from '../fsutil.js';
import { scrubServer } from '../profile.js';
import { refsIn } from '../secrets.js';

// Canonical tool names used in hook matchers and permission rules.
export const TOOL_NAMES = {
  'claude-code': { shell: 'Bash', read: 'Read', edit: 'Edit|MultiEdit', write: 'Write', search: 'Grep|Glob', web: 'WebFetch|WebSearch', mcp: 'mcp__.*' },
  devin: { shell: 'exec', read: 'read', edit: 'edit|apply_patch', write: 'write', search: 'grep|glob', web: 'webfetch', mcp: 'mcp__.*' },
  cursor: { shell: 'Shell', read: 'Read', edit: 'Write', write: 'Write', search: 'Grep', web: 'WebFetch|WebSearch', mcp: 'MCP:.*' },
  // Codex runs hooks for these only: it reads and searches files through the shell.
  codex: { shell: 'Bash', edit: 'apply_patch', write: 'apply_patch', mcp: 'mcp__.*' },
};
const NEUTRAL = /^(shell|read|edit|write|search|web|mcp)$/;

/**
 * "shell|edit" -> "Bash|Edit|MultiEdit" for a target. Unknown words pass through. Returns
 * null when the target has none of the tools named, so the hook could never run.
 */
export function mapMatcher(matcher, target, warn, { names = TOOL_NAMES[target] || {}, anchor = target !== 'claude-code' } = {}) {
  if (!matcher) return matcher;
  const words = matcher.split('|');
  const known = words.filter((m) => {
    if (names[m] || !NEUTRAL.test(m)) return true;
    warn(`hook on "${m}" has no matching ${target} tool, so it will not run there`);
    return false;
  });
  if (!known.length) return null;
  const native = [...new Set(known.map((m) => names[m] || m))].join('|');
  // Matchers are unanchored regexes: a bare "exec" would also hit mcp__db__execute_sql.
  return anchor && words.every((m) => NEUTRAL.test(m)) ? `^(${native})$` : native;
}

export function unmapMatcher(matcher, target, names = TOOL_NAMES[target] || {}) {
  if (!matcher) return matcher;
  const reverse = {};
  for (const [canon, native] of Object.entries(names)) for (const n of (native || '').split('|')) reverse[n] ||= canon;
  return [...new Set(matcher.replace(/^\^\((.*)\)\$$/, '$1').split('|').map((m) => reverse[m] || m))].join('|');
}

/** The command as an agent should run it: the profile's folder filled in, secrets as shell variables. */
export const hookCommand = (command, profileDir) => command?.replaceAll('${AGENTOPS_PROFILE}', profileDir)
  .replace(/\$\{(?:secret|env):([A-Za-z_][A-Za-z0-9_]*)\}/g, '${$1}');

/** Profile hooks {Event: [{matcher, command, ...}]} -> nested Claude/Devin shape. */
export function nestedHooks(hooks, target, profileDir, warn, opts) {
  // On Windows the shell, and so the way to read a variable, differs per agent.
  const noShell = opts?.noShell || (process.platform === 'win32' && !opts?.powershell);
  const out = {};
  for (const [event, entries] of Object.entries(hooks || {})) {
    out[event] = entries.map((h) => {
      const { matcher, targets, ...rest } = h;
      const hook = { type: rest.type || 'command', ...rest };
      if (noShell && hook.command && refsIn(hook.command).size) {
        warn(`1 ${event} hook skipped; it uses ${[...refsIn(hook.command)].join(', ')}, and this agent may run hooks without a shell to fill that in`);
        return null;
      }
      if (hook.command) {
        // Kept out of the written file; only agents with a PowerShell field read it.
        const forPowerShell = hook.command.replaceAll('${AGENTOPS_PROFILE}', profileDir).replace(/\$\{secret:(\w+)\}/g, '${env:$1}');
        Object.defineProperty(hook, 'forPowerShell', { value: forPowerShell, enumerable: false });
        hook.command = hookCommand(hook.command, profileDir);
      }
      const entry = { hooks: [hook] };
      if (targets && !targets.includes(target)) return null;
      if (matcher) entry.matcher = mapMatcher(matcher, target, warn, opts);
      return entry.matcher === null ? null : entry;
    }).filter(Boolean);
    if (!out[event].length) delete out[event];
  }
  return out;
}

export function flattenHooks(nested, target, names) {
  const out = {};
  for (const [event, entries] of Object.entries(nested || {})) {
    for (const e of entries || []) {
      for (const h of e.hooks || []) {
        (out[event] ||= []).push({ ...(e.matcher ? { matcher: unmapMatcher(e.matcher, target, names) } : {}), ...h });
      }
    }
  }
  return out;
}

/**
 * Devin and Cursor also run the hooks in .claude/settings.json. Drops what they already run
 * from there. `alsoHere` lists the tools whose Claude Code matcher does not work in the
 * target, so a hook on those still needs its own copy.
 */
export function withoutClaudeHooks(profile, ctx, target, label, alsoHere) {
  const base = ctx.scope === 'user' ? ctx.home : ctx.root;
  const inClaude = readJson(path.join(base, '.claude', 'settings.json'), {}).hooks || {};
  const out = {};
  let skipped = 0;
  for (const [event, list] of Object.entries(profile.hooks)) {
    out[event] = list.flatMap((h) => {
      if (h.targets && !h.targets.includes(target)) return [];
      const command = hookCommand(h.command, profile.dir);
      const matcher = mapMatcher(h.matcher, 'claude-code', () => {});
      const claudeHas = (ctx.targets.includes('claude-code') && (!h.targets || h.targets.includes('claude-code')))
        || (inClaude[event] || []).some((e) => (e.matcher || '') === (matcher || '') && e.hooks?.some((x) => x.command === command));
      if (!claudeHas) return [h];
      const left = (h.matcher || '').split('|').filter((w) => alsoHere.includes(w));
      if (left.length) return [{ ...h, matcher: left.join('|') }];
      skipped++;
      return [];
    });
  }
  if (skipped) ctx.notes.push(`${label}: ${skipped} hook(s) already run from .claude/settings.json; not written again`);
  return out;
}

/** "shell(npm test:*)" -> { tool: 'shell', prefix: 'npm test', exact: false }; null if it is not a plain prefix. */
export function shellRule(rule) {
  const m = /^shell\((.+)\)$/.exec(rule);
  if (!m) return null;
  const prefix = m[1].replace(/(:| )\*$/, ''); // not trimmed: a space at the end can be escaped
  return !prefix.trim() || /[*?]/.test(prefix) ? null : { prefix, exact: prefix === m[1] };
}

/** "mcp__github__list_issues" -> { server: 'github', tool: 'list_issues' }; tool "*" for a whole server. */
export function mcpRule(rule, names) {
  if (!rule.startsWith('mcp__')) return null;
  const rest = rule.slice(5);
  if (rest === '*') return { server: '*', tool: '*' };
  const server = [...names].sort((a, b) => b.length - a.length).find((n) => rest === n || rest.startsWith(`${n}__`));
  if (server) return { server, tool: rest.slice(server.length + 2) || '*' };
  const i = rest.indexOf('__');
  return i < 0 ? { server: rest, tool: '*' } : { server: rest.slice(0, i), tool: rest.slice(i + 2) || '*' };
}

/** Whether two patterns with * can match the same thing. Says yes when unsure. */
function overlap(a, b) {
  const start = (p) => p.split(/[*?{[]/)[0];
  const exact = (p) => start(p) === p;
  if (exact(a) && exact(b)) return a === b;
  return start(a).startsWith(start(b)) || start(b).startsWith(start(a));
}

const fileRule = (rule) => /^(read|edit|write)\((.+)\)$/.exec(rule);

/**
 * Given the ask and deny rules an agent cannot hold, says whether an allow rule reaches into
 * one of them. Such an allow must be left out: the agent could not stop that part.
 */
export function reachesInto(limits, names) {
  // Only the plain words at the start of a limit are certain; a wildcard or quote after them
  // could be anything. "shell(git p*sh:*)" counts as "git", and "shell(*)" as everything.
  const tidy = (p) => p.replace(/\s+/g, ' ').trim();
  const words = (rule) => {
    const text = (/^shell\((.+)\)$/.exec(rule)?.[1] || '').replace(/(:| )\*$/, '');
    const plain = text.split(/[*?"'\\$`]/)[0];
    return tidy(plain === text ? plain : plain.replace(/\S+$/, ''));
  };
  const shell = limits.filter((r) => /^shell\b/.test(r)).map(words);
  const mcp = limits.map((r) => mcpRule(r, names)).filter(Boolean);
  const files = limits.map(fileRule).filter(Boolean);
  const word = (long, short) => !short || long === short || long.startsWith(`${short} `);
  const clean = (p) => p.replace(/^\.\//, '');
  return (rule) => {
    if (/^shell\b/.test(rule)) {
      const p = tidy(shellRule(rule)?.prefix ?? '');
      return shell.some((l) => word(l, p) || word(p, l));
    }
    const tool = mcpRule(rule, names);
    if (tool) return mcp.some((l) => overlap(l.server, tool.server) && overlap(l.tool, tool.tool));
    const f = fileRule(rule);
    return !!f && files.some((l) => (l[1] === 'read') === (f[1] === 'read') && overlap(clean(l[2]), clean(f[2])));
  };
}

// Canonical rule frontmatter: description, globs, apply (always | glob | agent | manual).
export function ruleApply(data) {
  if (data.apply) return data.apply;
  if (data.globs) return 'glob';
  return 'always';
}

export function skillOps(profile, dir, target) {
  return profile.skills.flatMap((s) => s.files.map((f) => ({
    kind: 'file', target, path: path.join(dir, s.name, f.rel), content: f.data,
  })));
}

/**
 * Picks one skills folder per agent, so no agent lists a skill twice. Agents read several
 * folders; .agents/skills is the one most of them share. `readers` is [{ id, dirs }], with
 * dirs absolute and the agent's own folder first.
 */
export function chooseSkillDirs(readers, shared) {
  const used = new Set();
  const out = new Map();
  const choose = (r, fallback) => {
    const dir = r.dirs.find((d) => used.has(d)) || fallback;
    used.add(dir);
    out.set(r.id, dir);
  };
  for (const r of readers) if (r.dirs.length && !r.dirs.includes(shared)) choose(r, r.dirs[0]);
  for (const r of readers) if (r.dirs.includes(shared)) choose(r, shared);
  return out;
}

/** Writes the skills an agent needs, except those it can already read somewhere else. */
export function skillOpsFor(profile, ctx, { id, label }) {
  const dir = ctx.skillHome.get(id);
  const others = ctx.skillDirs(id).filter((d) => d !== dir);
  const found = new Set();
  const there = (s) => others.some((d) => {
    const file = path.join(d, s.name, 'SKILL.md');
    if (!exists(file) || !fs.readFileSync(file).equals(s.files.find((f) => f.rel === 'SKILL.md').data)) return false;
    found.add(path.relative(ctx.scope === 'user' ? ctx.home : ctx.root, d));
    return true;
  });
  const readable = profile.skills.filter(there);
  if (readable.length) ctx.notes.push(`${label}: ${readable.length} skill(s) already readable from ${[...found].join(', ')}; no second copy (${readable.map((s) => s.name).join(', ')})`);
  return skillOps({ skills: profile.skills.filter((s) => !readable.includes(s)) }, dir, id);
}

/** First folder wins when two hold a skill of the same name. */
export function readSkillsDirs(dirs, report) {
  const seen = new Set();
  return dirs.flatMap((d) => readSkillsDir(d, report)).filter((s) => !seen.has(s.name) && seen.add(s.name));
}

export function servers(profile, target) {
  return Object.entries(profile.mcp.servers || {})
    .filter(([, s]) => !s.targets || s.targets.includes(target));
}

export const transportOf = (s) => s.transport || (s.url ? 'http' : 'stdio');

// ---- import helpers ----

export function readSkillsDir(dir, report) {
  return listDirs(dir).filter((n) => exists(path.join(dir, n, 'SKILL.md'))).map((name) => {
    const files = walk(path.join(dir, name)).map((rel) => ({ rel, data: fs.readFileSync(path.join(dir, name, rel)) }));
    // The Agent Skills format needs name and description; some agents infer them. Fill them in.
    const md = files.find((f) => f.rel === 'SKILL.md');
    const { data, body } = frontmatter(md.data.toString('utf8'));
    if (!data.name || !data.description) {
      const description = data.description || body.split('\n').find((l) => l.trim())?.replace(/^#+\s*/, '').slice(0, 200) || name;
      md.data = Buffer.from(withFrontmatter({ ...data, name: data.name || name, description }, body));
      report?.notes.push(`skill "${name}" had no ${data.name ? '' : 'name'}${!data.name && !data.description ? ' or ' : ''}${data.description ? '' : 'description'}; filled in from its folder and first line`);
    }
    return { name, files };
  });
}

/** Claude-style slash commands (.claude/commands/*.md) become skills. */
export function commandsAsSkills(dir) {
  return walk(dir).filter((f) => f.endsWith('.md')).map((f) => {
    const name = f.replace(/\.md$/, '').replace(/[\\/]/g, '-').toLowerCase().replace(/[^a-z0-9-]/g, '-');
    const { data, body } = frontmatter(readText(path.join(dir, f)));
    const description = data.description || body.split('\n').find((l) => l.trim())?.replace(/^#+\s*/, '').slice(0, 200) || name;
    return { name, files: [{ rel: 'SKILL.md', data: Buffer.from(withFrontmatter({ name, description }, body)) }] };
  });
}

/** Normalise one client's server entry to the profile shape, removing literal secrets. */
export function importServer(name, raw, report) {
  const s = {};
  if (raw.command) { s.command = raw.command; if (raw.args?.length) s.args = raw.args; }
  if (raw.url || raw.serverUrl) s.url = raw.url || raw.serverUrl;
  const t = raw.type || raw.transport;
  if (t === 'sse') s.transport = 'sse';
  if (raw.env && Object.keys(raw.env).length) s.env = raw.env;
  if (raw.headers && Object.keys(raw.headers).length) s.headers = raw.headers;
  if (raw.cwd) s.cwd = raw.cwd;
  if (raw.disabled) s.disabled = true;
  const { server, found } = scrubServer(name, s);
  for (const n of found) report.secrets.add(n);
  return server;
}

export function readMcpFile(file, key = 'mcpServers') {
  const doc = readJson(file, null);
  return (doc && doc[key]) || {};
}
