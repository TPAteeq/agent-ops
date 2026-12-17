// Agents added last: Zero, Pool, the two DeepCodes, and Warp's command-line agent.
import { pureRef } from '../secrets.js';
import { CLAUDE_EVENTS, events, hookName, lastWins } from './shared.js';

// Zero runs a hook without a shell, for one tool name at a time, and only reads lists.
const zeroHooks = (file) => ({
  file, style: 'flat', noType: true, anchor: false,
  events: { PreToolUse: 'beforeTool', PostToolUse: 'afterTool', SessionStart: 'sessionStart', SessionEnd: 'sessionEnd', SubagentStart: 'specialistStart', SubagentStop: 'specialistStop' },
  tools: { shell: 'bash|exec_command', read: 'read_file|read_minified_file', edit: 'edit_file|apply_patch', write: 'write_file', search: 'grep|glob', web: 'web_fetch|web_search', mcp: 'mcp_*' },
  write: (out, { file: f, target }) => {
    const items = Object.entries(out).flatMap(([event, list]) => list.flatMap(({ matcher, command }) => (matcher ? [...new Set(matcher.split('|'))] : [undefined])
      .map((m) => ({ event, ...(m ? { matcher: m } : {}), command: '/bin/sh', args: ['-c', command], enabled: true }))));
    return [{ kind: 'json-list', target, path: f, keyPath: ['hooks'], items: items.map((h) => ({ id: hookName(h), ...h })), defaults: { enabled: true } }];
  },
});
const zeroHooksHere = (file) => (process.platform === 'win32' ? { hooksWhy: 'it starts them without a shell, which agent-ops supports on macOS and Linux only' } : { hooks: zeroHooks(file) });
const zeroMcp = (file) => ({ file, key: ['mcp', 'servers'], type: { stdio: 'stdio', http: 'http', sse: 'sse' }, off: ['disabled', true] });

// Pool keeps servers, hooks and tool rules in one YAML file.
const pool = (file) => ({
  mcp: {
    file, format: 'yaml', key: ['mcp_servers'], off: ['disabled', true], type: { http: 'http', sse: 'sse' },
    finish: ({ type, url, headers, ...e }) => (url ? { transport: { type, url, ...(headers ? { headers: Object.entries(headers).map(([k, v]) => `${k}: ${v}`) } : {}) }, ...e } : e),
  },
  hooks: {
    file, style: 'flat', noType: true, anchor: false, events: events('PreToolUse', 'PostToolUse', 'UserPromptSubmit', 'Stop', 'PreCompact', 'SessionStart'),
    tools: { shell: 'shell', read: 'read', edit: 'edit', write: 'write', web: 'web_fetch|web_search' },
    write: (out, { file: f, target }) => [{ kind: 'yaml-map', target, path: f, key: 'hooks', entries: Object.fromEntries(Object.entries(out).map(([event, list]) => [event, list.map(({ matcher = '*', ...h }) => ({ name: hookName({ event, matcher, ...h }), matcher, ...h }))])) }],
  },
  permissions: {
    file, kinds: ['allow', 'deny'], shell: (p) => [p, `${p} *`], shellExact: (p) => p,
    write: ({ items, file: f, target }) => [{ kind: 'yaml-map', target, path: f, key: 'tools', entries: { shell: Object.fromEntries(['allow', 'deny'].filter((k) => items[k].length).map((k) => [k, items[k]])) } }],
  },
});

const hkuds = (dir, config) => ({
  mcp: {
    file: config, key: ['mcpServers'], type: { stdio: 'stdio', http: 'streamableHttp', sse: 'sse' }, off: ['enabled', false],
    finish: ({ headers, ...e }) => {
      const name = /^Bearer /.test(headers?.Authorization || '') && pureRef(headers.Authorization.slice(7));
      if (!name) return headers ? { ...e, headers } : e;
      const { Authorization, ...rest } = headers;
      return { ...e, ...(Object.keys(rest).length ? { headers: rest } : {}), bearerTokenEnvVar: name };
    },
  },
  hooks: {
    file: `${dir}/hooks.json`, key: ['hooks'], events: Object.fromEntries(Object.entries(CLAUDE_EVENTS).filter(([k]) => k !== 'Notification')),
    tools: { shell: 'bash', read: 'read', edit: 'edit', write: 'write', search: 'grep|glob', web: 'web_fetch|web_search', mcp: 'mcp__.*' },
  },
  permissions: {
    file: config, kinds: ['allow', 'ask', 'deny'], shell: (p) => [p, `${p} *`], shellExact: (p) => p,
    // The last match wins, so the strictest rules go last.
    write: ({ items, file, target }) => {
      const entries = {};
      for (const k of ['allow', 'ask', 'deny']) for (const p of items[k]) { delete entries[p]; entries[p] = k; }
      return [{ kind: 'json-map', target, path: file, keyPath: ['security', 'permissions', 'bash'], entries, arrange: lastWins, promote: (v) => ({ '*': v }) }];
    },
  },
});

const scopes = 'its permissions are a few fixed kinds, not commands';
const deepcode = (file) => ({ file, key: ['mcpServers'], remote: false });

export default [
  {
    id: 'zero', label: 'Zero', docs: 'https://github.com/Twigpine/zero',
    note: 'run "zero trust" in the folder, or it skips project hooks',
    project: { rules: 'AGENTS.md', skillsWhy: 'it reads skills from your home folder only. Use --scope user', mcp: zeroMcp('.zero/config.json'), ...zeroHooksHere('.zero/hooks.json'), permissionsWhy: 'it has no rules you can write' },
    user: {
      rules: '~/.config/zero/ZERO.md', skills: ['~/.local/share/zero/skills', '~/.agents/skills'], permissionsWhy: 'it has no rules you can write',
      mcp: zeroMcp({ darwin: '~/.config/zero/config.json', linux: '~/.config/zero/config.json', win32: '%APPDATA%\\zero\\config.json' }),
      ...zeroHooksHere('~/.config/zero/hooks.json'),
    },
  },
  {
    id: 'pool', label: 'Pool (Poolside)', aliases: ['poolside'], docs: 'https://docs.poolside.ai',
    project: { rules: 'AGENTS.md', skills: ['.poolside/skills', '.agents/skills'], ...pool('.poolside/settings.yaml') },
    user: { rules: '~/.config/poolside/AGENTS.md', skills: ['~/.config/poolside/skills', '~/.agents/skills'], ...pool('~/.config/poolside/settings.yaml') },
  },
  {
    id: 'deepcode', label: 'Deep Code (lessweb)', aliases: ['deep-code'], docs: 'https://github.com/lessweb/deepcode-cli',
    note: 'two products are called DeepCode; for the one from HKUDS use "deepcode-hkuds"',
    project: { rules: 'AGENTS.md', skills: ['.deepcode/skills', '.agents/skills'], mcp: deepcode('.deepcode/settings.json'), hooksWhy: 'it has none', permissionsWhy: scopes },
    user: { rules: '~/.deepcode/AGENTS.md', skills: ['~/.deepcode/skills', '~/.agents/skills'], mcp: deepcode('~/.deepcode/settings.json'), hooksWhy: 'it has none', permissionsWhy: scopes },
  },
  {
    id: 'deepcode-hkuds', label: 'DeepCode (HKUDS)', docs: 'https://github.com/HKUDS/DeepCode', readsClaudeHooks: true,
    note: 'approve new or changed hooks with "deepcode hooks approve"',
    project: { rules: 'AGENTS.md', skills: ['.deepcode/skills', '.agents/skills', '.claude/skills'], ...hkuds('.deepcode', 'deepcode_config.json') },
    user: { rules: '~/.deepcode/AGENTS.md', skills: ['~/.deepcode/skills', '~/.agents/skills', '~/.claude/skills'], ...hkuds('~/.deepcode', '~/.deepcode/deepcode_config.json') },
  },
  {
    id: 'warp-cli', label: 'Warp Agent CLI', docs: 'https://docs.warp.dev', ref: '${VAR}',
    project: { rules: 'AGENTS.md', skills: ['.warp/skills', '.agents/skills', '.claude/skills', '.cursor/skills', '.gemini/skills', '.github/skills', '.opencode/skills', '.kiro/skills', '.factory/skills'], mcpWhy: 'it reads servers from your home folder only. Use --scope user', permissionsWhy: 'a list there would replace its built-in one' },
    user: {
      rules: '~/.agents/AGENTS.md', skills: ['~/.warp/skills', '~/.agents/skills', '~/.claude/skills'], permissionsWhy: 'a list there would replace its built-in one',
      mcp: { file: { darwin: '~/.warp_cli/.mcp.json', linux: '~/.config/warp-terminal/cli/.mcp.json', win32: '%LOCALAPPDATA%\\warp\\Warp\\config\\cli\\.mcp.json' }, key: ['mcpServers'] },
    },
  },
];
