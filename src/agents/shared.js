// Pieces several agent entries share. An entry's fields:
//   rules, ruleDir, skills, mcp, hooks, permissions   under project and/or user
//   ref / refIn   how, and in which fields, the agent reads an environment variable.
//                 No ref means it is not documented, so secrets are never left as placeholders.
//   *Why          shown when that part cannot be written
// Every path and field name comes from the agent's own docs or source (see docs).

import { sha } from '../fsutil.js';

export const CLAUDE_EVENTS = Object.fromEntries(['SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PreToolUse',
  'PostToolUse', 'PreCompact', 'Stop', 'SubagentStart', 'SubagentStop', 'PermissionRequest', 'Notification'].map((e) => [e, e]));
export const events = (...names) => Object.fromEntries(names.map((n) => [n, CLAUDE_EVENTS[n]]));
export const CLAUDE_TOOLS = { shell: 'Bash', read: 'Read', edit: 'Edit', write: 'Write', search: 'Grep|Glob', web: 'WebFetch|WebSearch', mcp: 'mcp__.*' };

/** A name that differs per hook: agents that merge by name would let one hook replace another. */
export const hookName = (h) => `agentops-${sha(JSON.stringify(h)).slice(0, 8)}`;

const CAP = { read: 'Read', edit: 'Edit', write: 'Write' };
/** Bash(npm test:*), mcp__server__tool: the rule syntax several agents took from Claude Code. */
export const claudeRules = {
  kinds: ['allow', 'ask', 'deny'],
  key: ['permissions'],
  shell: (p) => `Bash(${p}:*)`,
  shellExact: (p) => `Bash(${p})`,
  mcp: (s, t) => `mcp__${s}__${t}`,
};
export const claudeFileRule = (kind, p) => `${CAP[kind]}(${p})`;
/** For agents whose Edit(...) also covers creating files: a write-only allow would grant more. */
export const joinedFileRule = (kind, p, effect) => (kind === 'write' && effect === 'allow' ? null : `${kind === 'read' ? 'Read' : 'Edit'}(${p})`);

const rank = { allow: 0, ask: 1, deny: 2 };
/**
 * Order for agents where the last matching rule wins: the user's catch-all, our allows, the
 * user's other rules, then our asks and denies. Nothing we allow can beat a rule of theirs.
 */
export const lastWins = (others, ours) => {
  const all = others.filter(([k]) => k === '*');
  const strict = ours.filter(([, v]) => rank[v] > 0).sort(([, a], [, b]) => rank[a] - rank[b]);
  return [...all, ...ours.filter(([, v]) => !rank[v]), ...others.filter(([k]) => k !== '*'), ...strict];
};

/** { "bash": { "git push *": "deny" }, "server_tool": "ask" }, where the last match wins. */
export const patternRules = {
  kinds: ['allow', 'ask', 'deny'],
  shell: (p) => ({ in: 'bash', key: `${p} *` }),
  shellExact: (p) => ({ in: 'bash', key: p }),
  mcp: (s, t) => ({ key: `${s}_${t}` }),
  mcpServer: (s) => ({ key: `${s}_*` }),
  // One "edit" rule covers editing and creating, so a write-only allow would grant more.
  fileRule: (kind, p, effect) => (kind === 'write' && effect === 'allow' ? null : { in: kind === 'read' ? 'read' : 'edit', key: p }),
  write({ items, file, target }) {
    const maps = {};
    for (const kind of ['allow', 'ask', 'deny']) {
      for (const r of items[kind]) {
        const m = (maps[r.in || ''] ||= {});
        delete m[r.key]; // so a stricter rule moves to the end
        m[r.key] = kind;
      }
    }
    return Object.entries(maps).map(([k, entries]) => ({ kind: 'json-map', target, path: file, keyPath: k ? ['permission', k] : ['permission'], entries, arrange: lastWins, ...(k ? { promote: (v) => ({ '*': v }) } : {}) }));
  },
};

/** MCP entries of OpenCode and its forks. */
export const opencodeMcp = {
  key: ['mcp'], commandArray: true, env: 'environment', type: { stdio: 'local', http: 'remote', sse: 'remote' }, off: ['enabled', false],
};

/** User settings.json of VS Code, where some extensions keep theirs. */
export const VSCODE_SETTINGS = {
  darwin: '~/Library/Application Support/Code/User/settings.json',
  linux: '~/.config/Code/User/settings.json',
  win32: '%APPDATA%\\Code\\User\\settings.json',
};
export const VSCODE_STORAGE = (ext, file) => ({
  darwin: `~/Library/Application Support/Code/User/globalStorage/${ext}/settings/${file}`,
  linux: `~/.config/Code/User/globalStorage/${ext}/settings/${file}`,
  win32: `%APPDATA%\\Code\\User\\globalStorage\\${ext}\\settings\\${file}`,
});
