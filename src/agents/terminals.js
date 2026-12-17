// Agents that live in a terminal or a window of their own.
import { readText } from '../fsutil.js';
import { tomlValue } from '../toml.js';
import { pureRef } from '../secrets.js';
import { globList, resolvePath } from '../adapters/generic.js';
import { CLAUDE_EVENTS, CLAUDE_TOOLS, claudeFileRule, claudeRules, events, hookName, joinedFileRule } from './shared.js';

const tables = (name, list) => list.map((t) => `[[${name}]]\n${Object.entries(t).filter(([, v]) => v !== undefined).map(([k, v]) => `${k} = ${tomlValue(v)}`).join('\n')}`).join('\n\n');
const toml = (target, path, block, names = []) => [{ kind: 'toml-block', target, path, block, tables: names }];
const both = (f) => (p) => [f(p), f(`${p} *`)]; // agents whose "git *" does not cover a bare "git"

/** Moves "Authorization: Bearer ${secret:X}" into the field that names the variable instead. */
const bearer = (field) => ({ headers, ...e }) => {
  const key = Object.keys(headers || {}).find((k) => k.toLowerCase() === 'authorization');
  const name = key && pureRef(String(headers[key]).replace(/^Bearer /, ''));
  if (!name || !/^Bearer /.test(headers[key])) return headers ? { ...e, headers } : e;
  const { [key]: _, ...rest } = headers;
  return { ...e, ...(Object.keys(rest).length ? { headers: rest } : {}), ...field(name) };
};

const pluginHooks = 'its hooks are code plugins, not commands';
const REPLACES = 'a list there would replace its built-in one';

// Factory Droid: hooks.json, where it exists, hides the same events in settings.json.
const droid = (home) => ({
  hooks: {
    file: [`${home}/hooks.json`], create: `${home}/settings.json`, key: (f) => (f.endsWith('hooks.json') ? [] : ['hooks']),
    events: events('PreToolUse', 'PostToolUse', 'UserPromptSubmit', 'Notification', 'Stop', 'SubagentStop', 'PreCompact', 'SessionStart', 'SessionEnd'),
    tools: { shell: 'Execute', read: 'Read', edit: 'Edit|ApplyPatch', write: 'Create', search: 'Grep|Glob|LS', web: 'FetchUrl|WebSearch', mcp: 'mcp__.*' },
  },
  permissions: {
    file: `${home}/settings.json`, kinds: ['allow', 'ask', 'deny'], shell: (p) => p,
    write: ({ items, file, target }) => [
      { kind: 'json-map', target, path: file, keyPath: ['permissionRules'], entries: { version: 1 } },
      {
        kind: 'json-list', target, path: file, keyPath: ['permissionRules', 'rules'],
        // Droid skips a rule without passing examples of its own.
        items: [['allow', 'allow'], ['ask', 'ask'], ['deny', 'block']].flatMap(([k, decision]) => items[k].map((p) => ({
          id: `agentops/${k}-${p.replace(/[^A-Za-z0-9]+/g, '-')}`, decision, reason: 'From the agentops profile', match: { prefix: p.split(/\s+/) }, tests: { match: [p], noMatch: ['agentops-example'] },
        }))),
      },
    ],
  },
  mcp: { file: `${home}/mcp.json`, key: ['mcpServers'], type: { stdio: 'stdio', http: 'http', sse: 'sse' }, off: ['disabled', true] },
});

const crush = (file) => ({
  mcp: { file, key: ['mcp'], type: { stdio: 'stdio', http: 'http', sse: 'sse' }, off: ['disabled', true] },
  hooks: {
    file, key: ['hooks'], style: 'flat', noType: true, events: events('PreToolUse', 'PostToolUse', 'PermissionRequest', 'SessionStart', 'SessionEnd', 'PreCompact'),
    tools: { shell: 'bash', read: 'view', edit: 'edit|multiedit', write: 'write', search: 'grep|glob|ls', web: 'fetch|agentic_fetch|web_fetch|web_search', mcp: 'mcp_.*' },
  },
  permissions: {
    // safe_commands match the exact line; blocked_commands always ask.
    file, key: ['permissions'], kinds: ['allow', 'ask'], names: { allow: 'safe_commands', ask: 'blocked_commands' },
    shell: (p, kind) => (kind === 'ask' && !p.includes(' ') ? p : null), shellExact: (p, kind) => (kind === 'allow' ? p : null),
  },
});

const gooseHooks = (dir) => ({
  file: `${dir}/agentops/hooks/hooks.json`, wholeFile: (h) => ({ hooks: h }),
  events: events('SessionStart', 'SessionEnd', 'Stop', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse'),
  tools: { shell: 'shell', edit: 'edit', write: 'write', mcp: '.*__.*' },
});

// Strict rules of ours, then the user's own, then our allows, but before a rule of theirs that
// covers a whole tool. Nothing we allow can beat a narrower rule of theirs.
const firstWins = (others, ours) => {
  const strict = ours.filter(([, v]) => v.permission?.type !== 'allow').sort(([, x], [, y]) => (x.permission.type === 'deny' ? 0 : 1) - (y.permission.type === 'deny' ? 0 : 1));
  const whole = others.filter(([, v]) => !v.shellInputRegex && v.permission?.type !== 'deny');
  return [...strict, ...others.filter((o) => !whole.includes(o)), ...ours.filter(([, v]) => v.permission?.type === 'allow'), ...whole];
};
const augmentSettings = (file) => ({
  mcp: { file, key: ['mcpServers'], type: { http: 'http', sse: 'sse' }, cwd: 'cwd' },
  hooks: {
    file, key: ['hooks'], ms: true, events: { PreToolUse: 'PreToolUse', PostToolUse: 'PostToolUse', Stop: 'Stop', SessionStart: 'SessionStart', SessionEnd: 'SessionEnd', UserPromptSubmit: 'PromptSubmit', Notification: 'Notification' },
    tools: { shell: 'bash', read: 'read', edit: 'edit', write: 'write', search: 'grep|find', web: 'web-fetch|web-search' },
  },
  permissions: {
    file, kinds: ['allow', 'ask', 'deny'],
    shell: (p) => ({ toolName: 'bash', shellInputRegex: `^${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\s|$)` }),
    shellExact: (p) => ({ toolName: 'bash', shellInputRegex: `^${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$` }),
    mcp: (s, t) => (`${t}_${s}`.length <= 64 ? { toolName: `${t}_${s}` } : null),
    // The first match wins, so the strictest rules go first.
    write: ({ items, file: f, target }) => [{ kind: 'json-list', target, path: f, keyPath: ['toolPermissions'], arrange: firstWins, items: [['deny', 'deny'], ['ask', 'ask-user'], ['allow', 'allow']].flatMap(([k, type]) => items[k].map((r) => ({ ...r, permission: { type } }))) }],
  },
});
const augmentFront = ({ apply, description }) => (apply === 'glob' ? null : { type: { always: 'always_apply', agent: 'agent_requested', manual: 'manual' }[apply], description });

const qwen = (file) => ({
  mcp: { file, key: ['mcpServers'], url: { http: 'httpUrl', sse: 'url' }, cwd: 'cwd' },
  hooks: {
    file, key: ['hooks'], events: CLAUDE_EVENTS,
    tools: { shell: 'run_shell_command', read: 'read_file', edit: 'edit', write: 'write_file', search: 'grep_search|glob', web: 'web_fetch', mcp: 'mcp__.*' },
  },
  permissions: { file, ...claudeRules, shell: both((p) => `Bash(${p})`), mcp: null, mcpServer: (s) => `mcp__${s}`, fileRule: joinedFileRule },
});

const kimiRules = (file) => ({
  file, kinds: ['allow', 'ask', 'deny'], shell: both((p) => `Bash(${p})`), shellExact: (p) => `Bash(${p})`,
  mcp: (s, t) => `mcp__${s}__${t}`, mcpServer: (s) => `mcp__${s}__*`, fileRule: claudeFileRule,
  write: ({ items, file: f, target }) => toml(target, f, tables('permission.rules', ['allow', 'ask', 'deny'].flatMap((decision) => items[decision].map((pattern) => ({ decision, pattern }))))),
});
const kimiMcp = (file) => ({ file, key: ['mcpServers'], typeField: 'transport', type: { sse: 'sse' }, off: ['enabled', false], finish: bearer((bearerTokenEnvVar) => ({ bearerTokenEnvVar })) });

const codebuddy = (settings, mcpFiles, create) => ({
  mcp: { file: mcpFiles, create, key: ['mcpServers'], type: { stdio: 'stdio', http: 'http', sse: 'sse' } },
  hooks: { file: settings, key: ['hooks'], events: CLAUDE_EVENTS, tools: CLAUDE_TOOLS },
  permissions: { file: settings, ...claudeRules, mcpServer: (s) => `mcp__${s}`, fileRule: joinedFileRule },
});
// "alwaysApply: false" without paths means the rule never loads.
const codebuddyFront = ({ apply, globs, description }) => (apply === 'always' ? { description, alwaysApply: true } : apply === 'glob' ? { description, alwaysApply: false, paths: globs } : null);

const grok = (dir) => ({
  ruleDir: { dir: `${dir}/rules` },
  mcp: { file: `${dir}/config.toml`, format: 'toml', key: ['mcp_servers'], type: { sse: 'sse' }, off: ['enabled', false] },
  hooks: {
    file: `${dir}/hooks/agentops.json`, wholeFile: (h) => ({ hooks: h }), events: events('SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop', 'Notification', 'SubagentStart', 'SubagentStop', 'PreCompact'),
    tools: { shell: 'run_terminal_command', read: 'read_file', edit: 'search_replace', write: 'search_replace|Write', search: 'grep', web: 'web_search', mcp: '.*__.*' },
  },
  permissions: {
    file: `${dir}/config.toml`, kinds: ['allow', 'ask', 'deny'], shell: both((p) => `Bash(${p})`), shellExact: (p) => `Bash(${p})`,
    mcp: (s, t) => `MCPTool(${s}__${t})`, mcpServer: (s) => `MCPTool(${s}__*)`, fileRule: joinedFileRule,
    write: ({ items, file, target }) => toml(target, file, `[permission]\n${['deny', 'ask', 'allow'].filter((k) => items[k].length).map((k) => `${k} = ${tomlValue(items[k])}`).join('\n')}`, ['permission']),
  },
});

const commandCode = (home, mcp) => ({
  mcp: { file: mcp, key: ['mcpServers'], typeField: 'transport', type: { stdio: 'stdio', http: 'http' }, sse: false, off: ['enabled', false] },
  hooks: { file: `${home}/settings.json`, key: ['hooks'], events: events('PreToolUse', 'PostToolUse', 'Stop', 'SessionStart'), tools: { shell: 'shell', read: 'read', edit: 'edit', write: 'write' } },
  permissions: { file: `${home}/settings.json`, ...claudeRules, shell: (p) => `Shell(${p}:*)`, shellExact: (p) => `Shell(${p})`, mcpServer: (s) => `mcp__${s}__*`, fileRule: claudeFileRule },
});

const openhandsHooks = (file) => ({
  file, key: [], noType: true, tools: { shell: 'terminal' },
  events: { PreToolUse: 'pre_tool_use', PostToolUse: 'post_tool_use', UserPromptSubmit: 'user_prompt_submit', Stop: 'stop', SessionStart: 'session_start', SessionEnd: 'session_end' },
});

const vibe = (dir) => ({
  mcp: {
    file: `${dir}/config.toml`, format: 'toml', list: true, key: ['mcp_servers'], typeField: 'transport', type: { stdio: 'stdio', http: 'streamable-http' }, sse: false, off: ['disabled', true],
    finish: bearer((name) => ({ auth: { type: 'static', api_key_env: name, api_key_header: 'Authorization', api_key_format: 'Bearer {token}' } })),
  },
  hooks: {
    file: `${dir}/hooks.toml`, style: 'flat', noType: true,
    events: { PreToolUse: 'pre_tool', PostToolUse: 'post_tool', UserPromptSubmit: 'pre_agent', Stop: 'post_agent', SessionStart: 'session_start', SessionEnd: 'session_end', Notification: 'notification' },
    tools: { shell: 'bash|process_start', read: 'read_file', edit: 'edit', write: 'write_file', search: 'grep', web: 'web_search|web_fetch', mcp: 'mcp_.*' },
    // "strict" turns a failing guard into a refusal; without it Vibe only prints a warning.
    write: (out, { file, target }) => toml(target, file, tables('hooks', Object.entries(out).flatMap(([type, list]) => list.map((h) => ({ type, ...h }))).map(({ type, matcher, command, timeout }) => ({ name: hookName({ type, matcher, command }), type, match: matcher && `re:${matcher}`, command, timeout, strict: type === 'pre_tool' })))),
  },
  permissionsWhy: REPLACES,
});

const mastraHooks = (file) => ({
  file, key: [], style: 'flat', ms: true, events: events('PreToolUse', 'PostToolUse', 'Stop', 'UserPromptSubmit', 'SessionStart', 'SessionEnd', 'Notification', 'PermissionRequest'),
  tools: { shell: 'execute_command', read: 'view', edit: 'string_replace_lsp|ast_smart_edit', write: 'write_file', search: 'search_content|find_files', web: 'web_search|web_extract' },
  map: ({ matcher, ...h }) => (matcher ? { ...h, matcher: { tool_name: matcher } } : h),
});

const cortexHooks = (file) => ({
  file, key: ['hooks'], events: events('PreToolUse', 'PostToolUse', 'PermissionRequest', 'UserPromptSubmit', 'SessionStart', 'SessionEnd', 'PreCompact', 'Stop', 'SubagentStop', 'Notification'),
  tools: { shell: 'bash', read: 'read', edit: 'edit', write: 'write', search: 'grep|glob', mcp: 'mcp__.*' },
});

export default [
  {
    id: 'amp', label: 'Amp', aliases: ['ampcode'], docs: 'https://ampcode.com/manual', ref: '${VAR}', refIn: ['headers', 'url'],
    project: { rules: 'AGENTS.md', skills: ['.agents/skills', '.claude/skills'], mcp: { file: ['.amp/settings.json', '.amp/settings.jsonc'], create: '.amp/settings.json', key: ['amp.mcpServers'], typeField: 'transport', type: { sse: 'sse' } }, hooksWhy: pluginHooks, permissionsWhy: 'Amp runs tools without asking' },
    user: { rules: '~/.config/amp/AGENTS.md', skills: ['~/.config/amp/skills', '~/.agents/skills', '~/.claude/skills'], mcp: { file: ['~/.config/amp/settings.json', '~/.config/amp/settings.jsonc'], create: '~/.config/amp/settings.json', key: ['amp.mcpServers'], typeField: 'transport', type: { sse: 'sse' } }, hooksWhy: pluginHooks, permissionsWhy: 'Amp runs tools without asking' },
  },
  {
    id: 'goose', label: 'Goose', docs: 'https://goose-docs.ai', ref: '${VAR}', refIn: ['headers', 'url'],
    project: { rules: 'AGENTS.md', skills: ['.goose/skills', '.agents/skills', '.claude/skills'], hooks: gooseHooks('.agents/plugins'), mcpWhy: 'it reads servers from your home folder only. Use --scope user', permissionsWhy: 'it can only list whole tools, not commands' },
    user: {
      rules: '~/.config/goose/.goosehints', skills: ['~/.config/goose/skills', '~/.agents/skills', '~/.claude/skills'], hooks: gooseHooks('~/.agents/plugins'), permissionsWhy: 'it can only list whole tools, not commands',
      mcp: {
        file: { darwin: '~/.config/goose/config.yaml', linux: '~/.config/goose/config.yaml', win32: '%APPDATA%\\Block\\goose\\config\\config.yaml' }, format: 'yaml', key: ['extensions'],
        command: 'cmd', argsAlways: true, url: 'uri', env: 'envs', sse: false, type: { stdio: 'stdio', http: 'streamable_http' }, off: ['enabled', false],
        // Goose looks up the names in env_keys itself, in the environment or its keyring.
        finish: ({ envs = {}, enabled = true, ...e }, name) => {
          const own = Object.keys(envs).filter((k) => pureRef(envs[k]) === k);
          return { name, ...e, enabled, timeout: 300, env_keys: own, envs: Object.fromEntries(Object.entries(envs).filter(([k]) => !own.includes(k))) };
        },
      },
    },
  },
  {
    id: 'crush', label: 'Crush', docs: 'https://github.com/charmbracelet/crush', ref: '${VAR}',
    project: { rules: 'AGENTS.md', skills: ['.crush/skills', '.agents/skills', '.claude/skills', '.cursor/skills'], ...crush('crush.json') },
    user: { rules: '~/.config/crush/CRUSH.md', skills: ['~/.config/crush/skills', '~/.agents/skills', '~/.claude/skills'], ...crush('~/.config/crush/crush.json') },
  },
  {
    id: 'droid', label: 'Factory Droid', aliases: ['factory', 'factory-droid'], docs: 'https://docs.factory.com', ref: '${VAR}', refIn: ['env', 'headers'],
    project: { rules: 'AGENTS.md', skills: ['.factory/skills', '.agents/skills'], ...droid('.factory') },
    user: { rules: '~/.factory/AGENTS.md', skills: ['~/.factory/skills', '~/.agents/skills'], ...droid('~/.factory') },
  },
  {
    id: 'claude-desktop', label: 'Claude Desktop', docs: 'https://support.claude.com',
    user: {
      rulesWhy: 'the app keeps them in your account', mcp: { remote: false, key: ['mcpServers'], file: { darwin: '~/Library/Application Support/Claude/claude_desktop_config.json', linux: '~/.config/Claude/claude_desktop_config.json', win32: '%APPDATA%\\Claude\\claude_desktop_config.json' } },
    },
  },
  {
    id: 'augment', label: 'Augment Code (Auggie)', aliases: ['auggie', 'augmentcode'], docs: 'https://docs.augmentcode.com', ref: '${VAR}',
    project: { rules: 'AGENTS.md', ruleDir: { dir: '.augment/rules', front: augmentFront }, skills: ['.augment/skills', '.agents/skills', '.claude/skills'], ...augmentSettings('.augment/settings.json') },
    user: { rules: '~/.augment/rules/agentops.md', rulesFront: { type: 'always_apply' }, ruleDir: { dir: '~/.augment/rules', front: augmentFront }, skills: ['~/.augment/skills', '~/.agents/skills', '~/.claude/skills'], ...augmentSettings('~/.augment/settings.json') },
  },
  {
    id: 'warp', label: 'Warp', docs: 'https://docs.warp.dev', ref: '${VAR}',
    note: 'start its project MCP servers by hand in each session, with every variable they use set',
    project: { rules: 'AGENTS.md', skills: ['.warp/skills', '.agents/skills', '.claude/skills', '.cursor/skills', '.gemini/skills', '.github/skills', '.opencode/skills', '.kiro/skills', '.factory/skills'], mcp: { file: '.warp/.mcp.json', key: ['mcpServers'] }, permissionsWhy: REPLACES },
    user: { rules: '~/.agents/AGENTS.md', skills: ['~/.warp/skills', '~/.agents/skills', '~/.claude/skills'], mcp: { file: '~/.warp/.mcp.json', key: ['mcpServers'] }, permissionsWhy: REPLACES },
  },
  {
    id: 'qwen-code', label: 'Qwen Code', aliases: ['qwen'], docs: 'https://qwenlm.github.io/qwen-code-docs', ref: '${VAR}',
    project: { rules: 'AGENTS.md', ruleDir: { dir: '.qwen/rules', front: 'pathList' }, skills: ['.qwen/skills', '.agents/skills'], ...qwen('.qwen/settings.json') },
    user: { rules: '~/.qwen/QWEN.md', ruleDir: { dir: '~/.qwen/rules', front: 'pathList' }, skills: ['~/.qwen/skills', '~/.agents/skills'], ...qwen('~/.qwen/settings.json') },
  },
  {
    id: 'kimi-code', label: 'Kimi Code', aliases: ['kimi', 'kimi-cli'], docs: 'https://moonshotai.github.io/kimi-code',
    project: { rules: 'AGENTS.md', skills: ['.kimi-code/skills', '.agents/skills'], mcp: kimiMcp('.kimi-code/mcp.json'), permissions: kimiRules('.kimi-code/local.toml'), hooksWhy: 'it runs hooks from your home folder only. Use --scope user' },
    user: {
      rules: '~/.kimi-code/AGENTS.md', skills: ['~/.kimi-code/skills', '~/.agents/skills'], mcp: kimiMcp('~/.kimi-code/mcp.json'), permissions: kimiRules('~/.kimi-code/config.toml'),
      hooks: {
        file: '~/.kimi-code/config.toml', style: 'flat', noType: true, events: events('SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PermissionRequest', 'Stop', 'SubagentStart', 'SubagentStop', 'PreCompact', 'Notification'),
        tools: { shell: 'Bash', read: 'Read', edit: 'Edit', write: 'Write', search: 'Grep|Glob', web: 'FetchURL|WebSearch', mcp: 'mcp__.*' },
        // Any field besides these four stops Kimi from loading its config.
        write: (out, { file, target }) => toml(target, file, tables('hooks', Object.entries(out).flatMap(([event, list]) => list.map(({ matcher, command, timeout }) => ({ event, matcher, command, timeout }))))),
      },
    },
  },
  {
    id: 'codebuddy', label: 'CodeBuddy Code', aliases: ['workbuddy'], docs: 'https://www.codebuddy.ai/docs', ref: '${VAR}',
    project: { rules: 'AGENTS.md', ruleDir: { dir: '.codebuddy/rules', front: codebuddyFront }, skills: ['.codebuddy/skills'], ...codebuddy('.codebuddy/settings.json', ['.mcp.json']) },
    // It reads only the first MCP file it finds, so an older mcp.json must stay the one in use.
    user: { rules: '~/.codebuddy/CODEBUDDY.md', ruleDir: { dir: '~/.codebuddy/rules', front: codebuddyFront }, skills: ['~/.codebuddy/skills'], ...codebuddy('~/.codebuddy/settings.json', ['~/.codebuddy/.mcp.json', '~/.codebuddy/mcp.json'], '~/.codebuddy/.mcp.json') },
  },
  {
    id: 'grok-build', label: 'Grok Build', aliases: ['grok'], docs: 'https://docs.grok.com/build', ref: '${VAR}', readsClaudeHooks: true, readsRulesOf: ['claude-code', 'cursor'],
    project: { rules: 'AGENTS.md', skills: ['.grok/skills', '.agents/skills', '.claude/skills', '.cursor/skills'], ...grok('.grok') },
    user: { rules: '~/.grok/AGENTS.md', skills: ['~/.grok/skills', '~/.agents/skills', '~/.claude/skills', '~/.cursor/skills'], ...grok('~/.grok') },
  },
  {
    id: 'command-code', label: 'Command Code', aliases: ['commandcode'], docs: 'https://commandcode.ai/docs', ref: '${VAR}', refIn: ['env', 'headers'],
    project: { rules: 'AGENTS.md', skills: ['.commandcode/skills', '.agents/skills'], ...commandCode('.commandcode', '.mcp.json') },
    user: { rules: '~/.commandcode/AGENTS.md', skills: ['~/.commandcode/skills', '~/.agents/skills'], ...commandCode('~/.commandcode', '~/.commandcode/mcp.json') },
  },
  {
    id: 'hermes', label: 'Hermes Agent', aliases: ['hermes-agent'], docs: 'https://hermes-agent.nousresearch.com/docs', ref: '${VAR}',
    project: { rules: 'AGENTS.md', skills: ['.hermes/skills', '.agents/skills'], mcpWhy: 'it reads servers from your home folder only. Use --scope user', hooksWhy: 'it runs hooks from your home folder only. Use --scope user' },
    user: {
      rulesWhy: 'its only global file holds the agent\'s personality', skills: ['~/.hermes/skills'],
      mcp: { file: { darwin: '~/.hermes/config.yaml', linux: '~/.hermes/config.yaml', win32: '%LOCALAPPDATA%\\hermes\\config.yaml' }, format: 'yaml', key: ['mcp_servers'], typeField: 'transport', type: { sse: 'sse' }, off: ['enabled', false] },
      hooks: {
        file: { darwin: '~/.hermes/config.yaml', linux: '~/.hermes/config.yaml', win32: '%LOCALAPPDATA%\\hermes\\config.yaml' }, style: 'flat', noType: true,
        noShell: true, events: { PreToolUse: 'pre_tool_call', PostToolUse: 'post_tool_call', SessionStart: 'on_session_start', SessionEnd: 'on_session_end', SubagentStart: 'subagent_start', SubagentStop: 'subagent_stop' },
        tools: { shell: 'terminal', read: 'read_file', edit: 'patch', write: 'write_file', search: 'search_files', web: 'web_search|web_extract', mcp: 'mcp__.*' },
        write: (out, { file, target }) => [{ kind: 'yaml-map', target, path: file, key: 'hooks', entries: out }],
      },
      permissionsWhy: 'its lists sit deep inside config.yaml, which agent-ops does not edit there yet',
    },
  },
  {
    id: 'openclaw', label: 'OpenClaw', aliases: ['clawdbot', 'moltbot', 'claw'], docs: 'https://docs.openclaw.ai', ref: '${VAR}',
    project: { rulesWhy: 'it reads AGENTS.md from its own workspace. Use --scope user', skills: ['.agents/skills'], mcpWhy: 'it reads servers from your home folder only. Use --scope user', hooksWhy: pluginHooks },
    user: { rules: '~/.openclaw/workspace/AGENTS.md', skills: ['~/.openclaw/skills', '~/.agents/skills'], mcp: { file: '~/.openclaw/openclaw.json', key: ['mcp', 'servers'], typeField: 'transport', type: { http: 'streamable-http', sse: 'sse' }, off: ['enabled', false] }, hooksWhy: pluginHooks, permissionsWhy: 'it keeps them in a database' },
  },
  {
    id: 'openhands', label: 'OpenHands', docs: 'https://docs.openhands.dev',
    project: { rules: 'AGENTS.md', skills: ['.openhands/skills', '.agents/skills'], hooks: openhandsHooks('.openhands/hooks.json'), mcpWhy: 'add servers in its settings screen' },
    user: { rulesWhy: 'it documents no global rules file', skills: ['~/.openhands/skills', '~/.agents/skills'], hooks: openhandsHooks('~/.openhands/hooks.json'), mcp: { file: '~/.openhands/mcp.json', key: ['mcpServers'], typeField: 'transport', type: { stdio: 'stdio', http: 'http', sse: 'sse' }, off: ['enabled', false] } },
  },
  {
    id: 'mistral-vibe', label: 'Mistral Vibe', aliases: ['vibe', 'mistral'], docs: 'https://docs.mistral.ai/vibe',
    project: { rules: 'AGENTS.md', skills: ['.vibe/skills', '.agents/skills'], ...vibe('.vibe') },
    user: { rules: '~/.vibe/AGENTS.md', skills: ['~/.vibe/skills', '~/.agents/skills'], ...vibe('~/.vibe') },
  },
  {
    id: 'rovodev', label: 'Rovo Dev CLI', aliases: ['rovo-dev', 'acli'], docs: 'https://support.atlassian.com/rovo/docs/use-rovo-dev-cli',
    project: { rules: 'AGENTS.md', skills: ['.rovodev/skills', '.agents/skills'], mcpWhy: 'it reads servers from your home folder only. Use --scope user', hooksWhy: 'their format is not published' },
    user: {
      rules: '~/.rovodev/AGENTS.md', skills: ['~/.rovodev/skills', '~/.agents/skills'], hooksWhy: 'their format is not published', permissionsWhy: 'they sit deep inside config.yml, which agent-ops does not edit there yet',
      mcp: {
        key: ['mcpServers'], typeField: 'transport', type: { stdio: 'stdio', http: 'http', sse: 'sse' },
        // Its docs name two default files, so follow its own setting when there is one.
        file: (ctx) => {
          const set = /^\s*mcpConfigPath:\s*["']?([^"'\n#]+)/m.exec(readText(resolvePath('~/.rovodev/config.yml', ctx)) || '');
          return resolvePath(set ? set[1].trim() : '~/.rovodev/mcp.json', ctx);
        },
      },
    },
  },
  {
    id: 'pi', label: 'Pi', aliases: ['pi-agent'], docs: 'https://github.com/earendil-works/pi', ref: '${VAR}', refIn: ['env', 'headers'],
    project: { rules: 'AGENTS.md', skills: ['.pi/skills', '.agents/skills'], mcp: { file: '.pi/mcp.json', key: ['mcpServers'], sse: false, off: ['enabled', false] }, hooksWhy: pluginHooks, permissionsWhy: 'Pi runs tools without asking' },
    user: { rules: '~/.pi/agent/AGENTS.md', skills: ['~/.pi/agent/skills', '~/.agents/skills'], mcp: { file: '~/.pi/agent/mcp.json', key: ['mcpServers'], sse: false, off: ['enabled', false] }, hooksWhy: pluginHooks, permissionsWhy: 'Pi runs tools without asking' },
  },
  ...[['oh-my-pi', 'oh-my-pi', '.omp', '~/.omp/agent', ['omp']], ['gajae-code', 'Gajae Code', '.gjc', '~/.gjc/agent', ['gjc']]].map(([id, label, dir, home, aliases]) => {
    const own = id === 'gajae-code';
    // A rule with neither alwaysApply nor a description is not shown to the model.
    const front = ({ apply, globs, description, name }) => (apply === 'always' ? { description, alwaysApply: true } : { description: description || name, globs: apply === 'glob' ? globList(globs) : undefined });
    const mcp = (file) => ({ file, key: ['mcpServers'], type: own ? { stdio: 'stdio', http: 'http', sse: 'sse' } : { http: 'http', sse: 'sse' }, off: ['enabled', false] });
    return {
      id, label, aliases, docs: own ? 'https://github.com/Yeachan-Heo/gajae-code' : 'https://github.com/can1357/oh-my-pi', ref: '${VAR}',
      project: { rules: 'AGENTS.md', ruleDir: { dir: `${dir}/rules`, front }, skills: own ? [`${dir}/skills`] : [`${dir}/skills`, '.agents/skills', '.claude/skills'], mcp: mcp(`${dir}/mcp.json`), hooksWhy: pluginHooks },
      user: { rules: `${home}/AGENTS.md`, ruleDir: { dir: `${home}/rules`, front }, skills: own ? [`${home}/skills`] : [`${home}/skills`, '~/.agents/skills'], mcp: mcp(`${home}/mcp.json`), hooksWhy: pluginHooks },
    };
  }),
  {
    id: 'mastracode', label: 'Mastra Code', aliases: ['mastra'], docs: 'https://mastra.ai/docs', ref: '${VAR}', refIn: ['env', 'headers', 'url'],
    project: { rules: 'AGENTS.md', skills: ['.mastracode/skills', '.agents/skills', '.claude/skills'], mcp: { file: '.mastracode/mcp.json', key: ['mcpServers'] }, hooks: mastraHooks('.mastracode/hooks.json') },
    user: { rules: '~/.mastracode/AGENTS.md', skills: ['~/.mastracode/skills', '~/.agents/skills', '~/.claude/skills'], mcp: { file: '~/.mastracode/mcp.json', key: ['mcpServers'] }, hooks: mastraHooks('~/.mastracode/hooks.json') },
  },
  {
    id: 'mcporter', label: 'MCPorter', docs: 'https://github.com/openclaw/mcporter', ref: '${VAR}', refIn: ['env', 'headers'],
    project: { rulesWhy: 'it is an MCP client, not a coding agent', mcp: { file: 'config/mcporter.json', key: ['mcpServers'], url: 'baseUrl', sse: false } },
    user: { rulesWhy: 'it is an MCP client, not a coding agent', mcp: { file: '~/.mcporter/mcporter.json', key: ['mcpServers'], url: 'baseUrl', sse: false } },
  },
  {
    id: 'deepagents', label: 'Deep Agents Code', aliases: ['dcode', 'deepagents-cli', 'deep-agents'], docs: 'https://docs.langchain.com', ref: '${VAR}',
    project: { rules: 'AGENTS.md', skills: ['.deepagents/skills', '.agents/skills', '.claude/skills'], mcp: { file: '.mcp.json', key: ['mcpServers'], type: { http: 'http', sse: 'sse' } }, hooks: { file: '.deepagents/hooks.json', key: ['hooks'], events: CLAUDE_EVENTS, tools: { ...CLAUDE_TOOLS, web: undefined } } },
    user: { rulesWhy: 'the agent edits that file itself, as its memory', skills: ['~/.deepagents/agent/skills', '~/.agents/skills', '~/.claude/skills'], mcp: { file: '~/.deepagents/.mcp.json', key: ['mcpServers'], type: { http: 'http', sse: 'sse' } }, hooks: { file: '~/.deepagents/hooks.json', key: ['hooks'], events: CLAUDE_EVENTS, tools: { ...CLAUDE_TOOLS, web: undefined } } },
  },
  {
    id: 'cortex-code', label: 'Snowflake Cortex Code', aliases: ['cortex'], docs: 'https://docs.snowflake.com/user-guide/cortex-code', ref: '${VAR}',
    project: { rules: 'AGENTS.md', skills: ['.cortex/skills', '.agents/skills', '.claude/skills'], hooks: cortexHooks('.cortex/settings.json'), mcpWhy: 'it reads servers from your home folder only. Use --scope user', permissionsWhy: 'its docs describe that file in three different ways' },
    user: { rulesWhy: 'it documents no global rules file', skills: ['~/.snowflake/cortex/skills', '~/.claude/skills'], hooks: cortexHooks('~/.snowflake/cortex/hooks.json'), mcp: { file: '~/.snowflake/cortex/mcp.json', key: ['mcpServers'], type: { stdio: 'stdio', http: 'http', sse: 'sse' } }, permissionsWhy: 'its docs describe that file in three different ways' },
  },
  {
    id: 'muse-code', label: 'Meta Muse Code', aliases: ['muse'], docs: 'https://dev.meta.ai/docs/muse-code', ref: '${VAR}', refIn: ['env', 'headers', 'url'],
    project: { rules: 'AGENTS.md', skills: ['.agents/skills', '.claude/skills'], mcpWhy: 'Meta does not document the project file. Use --scope user', hooksWhy: 'their format is not documented' },
    user: {
      rulesWhy: 'it documents no global rules file of its own', skills: ['~/.config/muse/skills', '~/.agents/skills', '~/.claude/skills'], hooksWhy: 'their format is not documented',
      // Without schema_version no command starts, and a server not marked optional can stop a run.
      mcp: { file: '~/.config/muse/settings.json', key: ['mcp_servers'], typeField: 'transport', type: { stdio: 'stdio', http: 'streamable_http' }, sse: false, off: ['enabled', false], extra: { mode: 'optional' }, defaults: { schema_version: 1 } },
    },
  },
];
