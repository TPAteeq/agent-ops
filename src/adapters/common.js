// Pieces several adapters share: rule frontmatter, tool-name mapping, skill files.
import path from 'node:path';
import fs from 'node:fs';
import { exists, readText, readJson, walk, listDirs, frontmatter, withFrontmatter } from '../fsutil.js';
import { scrubServer } from '../profile.js';

// Canonical tool names used in hook matchers and permission rules.
export const TOOL_NAMES = {
  'claude-code': { shell: 'Bash', read: 'Read', edit: 'Edit|MultiEdit', write: 'Write', search: 'Grep|Glob', web: 'WebFetch|WebSearch', mcp: 'mcp__.*' },
  devin: { shell: 'exec', read: 'read', edit: 'edit|apply_patch', write: 'write', search: 'grep|glob', web: 'webfetch', mcp: 'mcp__.*' },
};
const NEUTRAL = /^(shell|read|edit|write|search|web|mcp)$/;

/** "shell|edit" -> "Bash|Edit|MultiEdit" for a target. Unknown words pass through. */
export function mapMatcher(matcher, target, warn) {
  if (!matcher) return matcher;
  const names = TOOL_NAMES[target] || {};
  const words = matcher.split('|');
  const native = words.map((m) => {
    if (names[m]) return names[m];
    if (NEUTRAL.test(m)) warn(`hook matcher "${m}" has no known ${target} tool name; passed through as is`);
    return m;
  }).join('|');
  // Devin matchers are unanchored regexes: a bare "exec" would also hit mcp__db__execute_sql.
  return target === 'devin' && words.every((m) => NEUTRAL.test(m)) ? `^(${native})$` : native;
}

export function unmapMatcher(matcher, target) {
  if (!matcher) return matcher;
  const names = TOOL_NAMES[target] || {};
  const reverse = {};
  for (const [canon, native] of Object.entries(names)) for (const n of native.split('|')) reverse[n] = canon;
  return [...new Set(matcher.replace(/^\^\((.*)\)\$$/, '$1').split('|').map((m) => reverse[m] || m))].join('|');
}

/** Profile hooks {Event: [{matcher, command, ...}]} -> nested Claude/Devin shape. */
export function nestedHooks(hooks, target, profileDir, warn) {
  const out = {};
  for (const [event, entries] of Object.entries(hooks || {})) {
    out[event] = entries.map((h) => {
      const { matcher, targets, ...rest } = h;
      const hook = { type: rest.type || 'command', ...rest };
      if (hook.command) hook.command = hook.command.replaceAll('${AGENTOPS_PROFILE}', profileDir);
      const entry = { hooks: [hook] };
      if (matcher) entry.matcher = mapMatcher(matcher, target, warn);
      return { entry, targets };
    }).filter(({ targets }) => !targets || targets.includes(target)).map(({ entry }) => entry);
    if (!out[event].length) delete out[event];
  }
  return out;
}

export function flattenHooks(nested, target) {
  const out = {};
  for (const [event, entries] of Object.entries(nested || {})) {
    for (const e of entries || []) {
      for (const h of e.hooks || []) {
        (out[event] ||= []).push({ ...(e.matcher ? { matcher: unmapMatcher(e.matcher, target) } : {}), ...h });
      }
    }
  }
  return out;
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

// Codex, Cursor and Devin all read .agents/skills, so they share one copy of each skill.
export const sharedSkillsDir = (ctx) => path.join(ctx.scope === 'user' ? ctx.home : ctx.root, '.agents', 'skills');

/**
 * Skills for an agent that reads both .claude/skills and .agents/skills in place. A skill
 * Claude Code has (or gets in this run) is not copied, or the agent would list it twice.
 */
export function sharedSkillOps(profile, ctx, target, label) {
  const claudeDir = path.join(ctx.scope === 'user' ? ctx.home : ctx.root, '.claude', 'skills');
  const there = (s) => {
    if (ctx.targets.includes('claude-code')) return true;
    const file = path.join(claudeDir, s.name, 'SKILL.md');
    return exists(file) && fs.readFileSync(file).equals(s.files.find((f) => f.rel === 'SKILL.md').data);
  };
  const readable = profile.skills.filter(there);
  if (readable.length) ctx.notes.push(`${label}: ${readable.length} skill(s) already readable from .claude/skills; no second copy (${readable.map((s) => s.name).join(', ')})`);
  return skillOps({ skills: profile.skills.filter((s) => !readable.includes(s)) }, sharedSkillsDir(ctx), target);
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
