// Smaller or newer agents, and the generic entry for anything that follows the open formats.
import { exists } from '../fsutil.js';
import { tomlValue, tomlKey } from '../toml.js';
import { pureRef, refsIn } from '../secrets.js';
import { globList, resolvePath } from '../adapters/generic.js';
import { CLAUDE_EVENTS, CLAUDE_TOOLS, claudeRules, events, opencodeMcp, patternRules } from './shared.js';

const toml = (target, path, block, tables = []) => [{ kind: 'toml-block', target, path, block, tables }];
const row = (name, t) => `[[${name}]]\n${Object.entries(t).filter(([, v]) => v !== undefined).map(([k, v]) => `${k} = ${tomlValue(v)}`).join('\n')}`;
const typed = { stdio: 'stdio', http: 'http', sse: 'sse' };
const alwaysGlobs = ({ apply, globs, description }) => (apply === 'manual' ? null : { description, globs: apply === 'glob' ? globList(globs) : undefined, alwaysApply: apply === 'always' });
const claudeLike = (file, tools, names) => ({ file, key: ['hooks'], tools, events: names ? events(...names) : CLAUDE_EVENTS });
const pluginHooks = 'its hooks are code plugins, not commands';

// Xum (formerly Mux) starts a server from one shell command, with no args or env of its own.
const quote = (v) => (refsIn(v).size ? `"${v.replace(/(["\\`])/g, '\\$1')}"` : /^[\w@%+=:,./-]+$/.test(v) ? v : `'${v.replace(/'/g, "'\\''")}'`);
const xumMcp = (file) => ({
  file, key: ['servers'], typeField: 'transport', type: { http: 'http', sse: 'sse' }, refIn: ['command'], off: ['disabled', true],
  finish: ({ command, args = [], env = {}, ...e }) => (command ? { command: [...Object.entries(env).map(([k, v]) => `${k}=${quote(v)}`), ...[command, ...args].map(quote)].join(' '), ...e } : e),
});

// CodeWhale: a file with both "servers" and "mcpServers" does not load.
const whaleMcp = (file) => ({
  file, key: (f, doc) => (doc?.mcpServers ? ['mcpServers'] : ['servers']), typeField: 'transport', type: { sse: 'sse' }, off: ['disabled', true],
  finish: ({ headers, ...e }) => {
    const left = { ...headers };
    const out = { ...e };
    for (const [k, v] of Object.entries(headers || {})) {
      const bearer = k.toLowerCase() === 'authorization' && /^Bearer /.test(v) && pureRef(v.slice(7));
      if (bearer) { out.bearer_token_env_var = bearer; delete left[k]; } else if (pureRef(v)) { (out.env_headers ||= {})[k] = pureRef(v); delete left[k]; }
    }
    return Object.keys(left).length ? { ...out, headers: left } : out;
  },
});
const whaleHooks = (file, table) => ({
  file, style: 'flat', noType: true, anchor: false,
  events: { SessionStart: 'session_start', SessionEnd: 'session_end', UserPromptSubmit: 'message_submit', PreToolUse: 'tool_call_before', PostToolUse: 'tool_call_after', Stop: 'turn_end', PreCompact: 'pre_compact' },
  tools: { shell: 'bash', read: 'read_file', edit: 'edit_file|apply_patch', write: 'write_file', mcp: 'mcp_*' },
  write: (out, { file: f, target }) => toml(target, f, Object.entries(out).flatMap(([event, list]) => list.map(({ matcher, command, timeout }) => {
    const names = matcher ? matcher.split('|').map((name) => ({ type: 'tool_name', name })) : [];
    return row(table, { event, command, timeout_secs: timeout, condition: names.length > 1 ? { type: 'any', conditions: names } : names[0] });
  })).join('\n\n')),
});

const makiPerms = (file) => ({
  file, kinds: ['allow', 'deny'],
  shell: (p) => [{ t: 'bash', v: p }, { t: 'bash', v: `${p} *` }], shellExact: (p) => ({ t: 'bash', v: p }), mcp: (s, t) => ({ t: `mcp.${tomlKey(s)}`, v: t }),
  write: ({ items, file: f, target }) => {
    const byTable = {};
    for (const k of ['allow', 'deny']) for (const { t, v } of items[k]) ((byTable[t] ||= {})[k] ||= []).push(v);
    return toml(target, f, Object.entries(byTable).map(([t, lists]) => `[${t}]\n${Object.entries(lists).map(([k, v]) => `${k} = ${tomlValue(v)}`).join('\n')}`).join('\n\n'), Object.keys(byTable));
  },
});
const makiMcp = (file) => ({ file, format: 'toml', key: ['mcp'], commandArray: true, env: 'environment', sse: false, off: ['enabled', false] });

// Autohand keeps servers and hooks as lists.
const autohand = (file, perms) => ({
  mcp: { file, list: true, key: ['mcp', 'servers'], typeField: 'transport', type: typed, off: ['autoConnect', false] },
  hooks: {
    file, style: 'flat', noType: true, ms: true,
    events: { PreToolUse: 'pre-tool', PostToolUse: 'post-tool', UserPromptSubmit: 'pre-prompt', Stop: 'stop', SessionStart: 'session-start', SessionEnd: 'session-end', SubagentStart: 'subagent-start', SubagentStop: 'subagent-stop', PermissionRequest: 'permission-request', Notification: 'notification' },
    tools: { shell: 'run_command', read: 'read_file', edit: 'apply_patch', write: 'write_file', mcp: 'mcp__.*' },
    write: (out, { file: f, target }) => [
      { kind: 'json-map', target, path: f, keyPath: ['hooks'], entries: { enabled: true } },
      { kind: 'json-list', target, path: f, keyPath: ['hooks', 'hooks'], items: Object.entries(out).flatMap(([event, list]) => list.map((h) => ({ event, ...h }))) },
    ],
  },
  permissions: {
    file: perms, kinds: ['allow', 'ask', 'deny'], shell: (p) => [p, `${p} *`], shellExact: (p) => p,
    write: ({ items, file: f, target }) => [
      ...[['allow', 'allowList'], ['deny', 'denyList']].filter(([k]) => items[k].length).map(([k, list]) => ({ kind: 'json-list', target, path: f, keyPath: ['permissions', list], items: items[k].map((p) => `run_command:${p}`) })),
      ...(items.ask.length ? [{ kind: 'json-list', target, path: f, keyPath: ['permissions', 'rules'], items: items.ask.map((pattern) => ({ tool: 'run_command', pattern, action: 'prompt' })) }] : []),
    ],
  },
});

const bobHooks = (file) => ({ ...claudeLike(file, { shell: 'execute_command', read: 'read_file', edit: 'apply_diff|insert_content|search_and_replace', write: 'write_file' }, ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PreCompact', 'Stop']) });
const bobMcp = (file) => ({ file, key: ['mcpServers'], type: { http: 'streamable-http' }, sse: false, cwd: 'cwd', off: ['disabled', true] });

const tabnine = (dir) => ({
  mcp: { file: `${dir}/settings.json`, key: ['mcpServers'], type: { http: 'http', sse: 'sse' }, cwd: 'cwd' },
  hooks: {
    file: `${dir}/settings.json`, key: ['hooks'], ms: true,
    events: { SessionStart: 'SessionStart', SessionEnd: 'SessionEnd', UserPromptSubmit: 'BeforeAgent', Stop: 'AfterAgent', PreToolUse: 'BeforeTool', PostToolUse: 'AfterTool', PreCompact: 'PreCompress', Notification: 'Notification' },
    tools: { shell: 'run_shell_command', read: 'read_file', edit: 'replace', write: 'write_file', search: 'grep_search', web: 'web_fetch', mcp: 'mcp_.*' },
  },
  permissionsWhy: 'it can only list whole tools, not commands',
});

/** ForgeCode uses ~/forge if that folder exists, else ~/.forge. */
const forge = (rest) => (ctx) => resolvePath(`${exists(resolvePath('~/forge', ctx)) ? '~/forge' : '~/.forge'}/${rest}`, ctx);
const forgeMcp = (file) => ({ file, key: ['mcpServers'], off: ['disable', true] });

const letta = (dir) => ({
  hooks: { ...claudeLike(`${dir}/settings.json`, { shell: 'Bash', read: 'Read', search: 'Grep' }, Object.keys(CLAUDE_EVENTS).filter((e) => e !== 'SubagentStart')), ms: true, anchor: false },
  permissions: { file: `${dir}/settings.json`, ...claudeRules, kinds: ['allow', 'deny'], mcp: null, fileRule: (kind, p) => (kind === 'read' ? `Read(${p})` : null) },
});

const minimaxHooks = (file, defaults) => ({ ...claudeLike(file, { shell: 'bash', read: 'read', edit: 'edit', write: 'write', mcp: 'mcp__.*' }, Object.keys(CLAUDE_EVENTS).filter((e) => e !== 'Notification')), defaults });
const KODE_EVENTS = ['PreToolUse', 'PostToolUse', 'PreCompact', 'Stop', 'SubagentStop', 'UserPromptSubmit', 'SessionStart', 'SessionEnd'];
const posit = (file) => ({
  mcp: { file, key: ['mcpServers'], commandArray: true, type: { stdio: 'local', http: 'remote' }, sse: false, off: ['enabled', false] },
  hooks: claudeLike(file, { shell: 'bash', read: 'read', edit: 'edit', mcp: 'mcp__.*' }, ['SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop', 'SubagentStart', 'SubagentStop', 'Notification']),
  permissions: { file, ...patternRules, mcp: null, mcpServer: null },
});
const gitlab = (dir, extra) => ({
  mcp: { file: `${dir}/mcp.json`, key: ['mcpServers'], type: typed }, hooks: claudeLike(`${dir}/hooks.json`, {}, ['SessionStart']), permissionsWhy: 'it has no list of commands', ...extra,
});
const settingsScreen = 'add servers in its settings screen';
const rulesOnly = (id, label, docs, extra = {}) => ({ id, label, docs, project: { rules: 'AGENTS.md', mcpWhy: settingsScreen }, ...extra });

export default [
  {
    id: 'agents-md', label: 'Any agent that reads AGENTS.md and .agents/skills', aliases: ['universal', 'agents', 'agentsmd'], docs: 'https://agents.md',
    project: { rules: 'AGENTS.md', skills: ['.agents/skills'], mcpWhy: 'there is no shared standard for MCP files' },
    user: { rulesWhy: 'the standard names no home-folder file', skills: ['~/.agents/skills'], mcpWhy: 'there is no shared standard for MCP files' },
  },
  {
    id: 'aider', label: 'Aider', docs: 'https://aider.chat/docs',
    project: {
      rules: 'AGENTS.md', mcpWhy: 'Aider has no MCP support',
      // Aider loads only the files its config names.
      more: ({ profile, target, resolve }) => (profile.rules == null ? [] : [{ kind: 'yaml-map', target, path: resolve('.aider.conf.yml'), key: 'read', entries: ['AGENTS.md'] }]),
    },
  },
  {
    id: 'bob', label: 'IBM Bob', docs: 'https://bob.ibm.com/docs',
    project: { rules: 'AGENTS.md', ruleDir: { dir: '.bob/rules' }, skills: ['.bob/skills'], mcp: bobMcp('.bob/mcp.json'), hooks: bobHooks('.bob/settings.json'), permissionsWhy: 'its lists match part of a command, and a tie means allow' },
    user: { rules: '~/.bob/AGENTS.md', ruleDir: { dir: '~/.bob/rules' }, skills: ['~/.bob/skills'], mcp: bobMcp('~/.bob/settings/mcp.json'), hooks: bobHooks('~/.bob/settings/settings.json'), permissionsWhy: 'its lists match part of a command, and a tie means allow' },
  },
  {
    id: 'aiderdesk', label: 'AiderDesk', aliases: ['aider-desk'], docs: 'https://aiderdesk.hotovo.com/docs',
    note: 'turn on its MCP servers and "Use Skills Tools" in an agent profile, or it does not use them',
    project: { rules: 'AGENTS.md', ruleDir: { dir: '.aider-desk/rules' }, skills: ['.aider-desk/skills'], mcp: { file: '.aider-desk/mcp-servers.json', key: ['mcpServers'], sse: false }, hooksWhy: pluginHooks, permissionsWhy: 'they live inside each agent profile' },
    user: { rules: '~/.aider-desk/rules/agentops.md', ruleDir: { dir: '~/.aider-desk/rules' }, skills: ['~/.aider-desk/skills'], mcp: { file: '~/.aider-desk/mcp-servers.json', key: ['mcpServers'], sse: false }, hooksWhy: pluginHooks, permissionsWhy: 'they live inside each agent profile' },
  },
  {
    id: 'forgecode', label: 'ForgeCode', aliases: ['forge', 'forge-code'], docs: 'https://forgecode.dev/docs', ref: '{{env.VAR}}', refIn: ['headers'],
    project: { rules: 'AGENTS.md', skills: ['.forge/skills'], mcp: forgeMcp('.mcp.json'), hooksWhy: 'it has none you can set', permissionsWhy: 'they do nothing unless its restricted mode is on' },
    user: { rules: forge('AGENTS.md'), skills: [forge('skills'), '~/.agents/skills'], mcp: forgeMcp(forge('.mcp.json')), hooksWhy: 'it has none you can set', permissionsWhy: 'they do nothing unless its restricted mode is on' },
  },
  {
    id: 'xum', label: 'Xum (formerly Coder Mux)', aliases: ['mux'], docs: 'https://github.com/coder/xum', ref: '${VAR}',
    project: { rules: 'AGENTS.md', skills: ['.xum/skills', '.agents/skills'], mcp: xumMcp('.xum/mcp.jsonc'), hooksWhy: 'it runs one script for every tool, with its own variables' },
    user: { rules: '~/.xum/AGENTS.md', skills: ['~/.xum/skills', '~/.agents/skills'], mcp: xumMcp('~/.xum/mcp.jsonc'), hooksWhy: 'it runs one script for every tool, with its own variables' },
  },
  {
    id: 'zcode', label: 'ZCode (Z.ai)', docs: 'https://zcode.z.ai',
    note: 'once it has a server in its own file, it ignores .agents/mcp.json in the same place',
    project: { rules: 'AGENTS.md', skills: ['.zcode/skills', '.agents/skills'], mcp: { file: '.zcode/config.json', key: ['mcp', 'servers'], type: typed, off: ['enabled', false] }, hooksWhy: 'its docs do not name its shell tool', permissionsWhy: 'it can only list whole tools, not commands' },
    user: { rules: '~/.zcode/AGENTS.md', skills: ['~/.zcode/skills', '~/.agents/skills'], mcp: { file: '~/.zcode/cli/config.json', key: ['mcp', 'servers'], type: typed, off: ['enabled', false] }, hooksWhy: 'its docs do not name its shell tool', permissionsWhy: 'it can only list whole tools, not commands' },
  },
  {
    id: 'gitlab-duo', label: 'GitLab Duo', aliases: ['duo'], docs: 'https://docs.gitlab.com/user/duo_agent_platform',
    project: { rules: 'AGENTS.md', skills: ['.agents/skills'], ...gitlab('.gitlab/duo') },
    user: { rules: '~/.gitlab/duo/AGENTS.md', skills: ['~/.gitlab/duo/skills', '~/.agents/skills'], ...gitlab('~/.gitlab/duo') },
  },
  {
    id: 'jcode', label: 'jcode', docs: 'https://github.com/1jehuang/jcode', ref: '${VAR}',
    project: { rules: 'AGENTS.md', skills: ['.jcode/skills', '.agents/skills', '.claude/skills'], mcp: { file: '.jcode/mcp.json', key: ['mcpServers'], type: { http: 'http', sse: 'sse' }, off: ['disabled', true] }, hooksWhy: 'it runs one script for every tool, with its own variables' },
    user: { rules: '~/AGENTS.md', skills: ['~/.jcode/skills', '~/.agents/skills'], mcp: { file: '~/.jcode/mcp.json', key: ['mcpServers'], type: { http: 'http', sse: 'sse' }, off: ['disabled', true] }, hooksWhy: 'it runs one script for every tool, with its own variables' },
  },
  {
    id: 'codebuff', label: 'Freebuff (formerly Codebuff)', aliases: ['freebuff'], docs: 'https://github.com/CodebuffAI/freebuff', ref: '$VAR', refIn: ['env'],
    project: { rules: 'AGENTS.md', skills: ['.agents/skills', '.claude/skills'], mcp: { file: '.agents/mcp.json', key: ['mcpServers'], type: typed }, hooksWhy: 'its docs do not say how a hook blocks a call' },
    user: { rules: '~/.AGENTS.md', skills: ['~/.agents/skills', '~/.claude/skills'], mcp: { file: '~/.agents/mcp.json', key: ['mcpServers'], type: typed }, hooksWhy: 'its docs do not say how a hook blocks a call' },
  },
  {
    id: 'tabnine', label: 'Tabnine CLI', aliases: ['tabnine-cli'], docs: 'https://docs.tabnine.com', ref: '${VAR}', refIn: ['env', 'headers'],
    note: 'it is being retired after 2026-12-31 in favour of a plugin for OpenCode',
    project: { rules: 'TABNINE.md', skills: ['.tabnine/agent/skills', '.agents/skills'], ...tabnine('.tabnine/agent') },
    user: { rulesWhy: 'its docs do not name one', skills: ['~/.tabnine/agent/skills', '~/.agents/skills'], ...tabnine('~/.tabnine/agent') },
  },
  {
    id: 'letta-code', label: 'Letta Code', aliases: ['letta'], docs: 'https://docs.letta.com/letta-code',
    project: { rulesWhy: 'its instructions live in the agent\'s memory', skills: ['.agents/skills'], mcpWhy: 'it stores servers for each agent; add them with /mcp', ...letta('.letta') },
    user: { rulesWhy: 'its instructions live in the agent\'s memory', skills: ['~/.letta/skills'], mcpWhy: 'it stores servers for each agent; add them with /mcp', ...letta('~/.letta') },
  },
  {
    id: 'reasonix', label: 'Reasonix', docs: 'https://github.com/esengine/reasonix', ref: '${VAR}', note: 'it is no longer maintained; its last version still works',
    project: { rules: 'AGENTS.md', skills: ['.reasonix/skills', '.agents/skills', '.claude/skills'], mcp: { file: '.mcp.json', key: ['mcpServers'], type: { http: 'http', sse: 'sse' } } },
    user: { rules: '~/.reasonix/AGENTS.md', skills: ['~/.reasonix/skills', '~/.agents/skills', '~/.claude/skills'] },
  },
  {
    id: 'theia', label: 'Eclipse Theia AI', docs: 'https://theia-ide.org/docs/user_ai',
    project: { rules: 'AGENTS.md', skills: ['.prompts/skills', '.agents/skills'], mcp: { file: '.theia/settings.json', key: ['ai-features.mcp.mcpServers'], url: 'serverUrl' }, permissionsWhy: 'a list there may replace its built-in one' },
    user: { rulesWhy: 'it documents no global rules file', skills: ['~/.agents/skills'], mcp: { file: '~/.theia-ide/settings.json', key: ['ai-features.mcp.mcpServers'], url: 'serverUrl' }, permissionsWhy: 'a list there may replace its built-in one' },
  },
  {
    id: 'codewhale', label: 'CodeWhale', docs: 'https://github.com/codewhale-ai/codewhale',
    note: 'approve its MCP file and hooks with /mcp approve and /hooks approve, again after every change',
    project: { rules: 'AGENTS.md', ruleDir: { dir: '.codewhale/rules' }, skills: ['.codewhale/skills', '.agents/skills', '.claude/skills', '.cursor/skills'], mcp: whaleMcp('.codewhale/mcp.json'), hooks: whaleHooks('.codewhale/hooks.toml', 'hooks'), permissionsWhy: 'it reads them from your home folder only. Use --scope user' },
    user: {
      rules: '~/.codewhale/AGENTS.md', skills: ['~/.codewhale/skills', '~/.agents/skills', '~/.claude/skills'], mcp: whaleMcp('~/.codewhale/mcp.json'), hooks: whaleHooks('~/.codewhale/config.toml', 'hooks.hooks'),
      permissions: {
        file: '~/.codewhale/permissions.toml', kinds: ['allow', 'ask', 'deny'],
        shell: (command) => ({ tool: 'exec_shell', command }), shellExact: (command) => ({ tool: 'exec_shell', command, command_exact: true }), mcp: (s, t) => ({ tool: `mcp_${s}_${t}` }),
        write: ({ items, file, target }) => toml(target, file, ['allow', 'ask', 'deny'].flatMap((action) => items[action].map((r) => row('rules', { ...r, action }))).join('\n\n')),
      },
    },
  },
  {
    id: 'maki', label: 'Maki', docs: 'https://maki.sh/docs', ref: '${VAR}', refIn: ['env', 'headers'],
    project: { rules: 'AGENTS.md', skills: ['.maki/skills', '.agents/skills', '.claude/skills', '.opencode/skills'], mcp: makiMcp('.maki/mcp.toml'), permissions: makiPerms('.maki/permissions.toml'), hooksWhy: 'its hooks are Lua code, not commands' },
    user: {
      rules: '~/.config/maki/AGENTS.md', skills: ['~/.config/maki/skills', '~/.agents/skills', '~/.claude/skills'], permissions: makiPerms('~/.config/maki/permissions.toml'), hooksWhy: 'its hooks are Lua code, not commands',
      mcp: makiMcp({ darwin: '~/.config/maki/mcp.toml', linux: '~/.config/maki/mcp.toml', win32: '%APPDATA%\\maki\\mcp.toml' }),
    },
  },
  {
    id: 'fx', label: 'fx', docs: 'https://github.com/vercel-labs/fx', ref: '${VAR}', refIn: ['command', 'args', 'env', 'headers'],
    project: { rules: 'AGENTS.md', skills: ['.fx/skills', '.agents/skills', '.claude/skills', '.codex/skills', '.opencode/skills'], mcp: { file: '.mcp.json', key: ['mcpServers'], type: typed, sse: false, off: ['enabled', false] }, hooksWhy: 'they are an undocumented experiment', permissionsWhy: 'it reads them from your home folder only. Use --scope user' },
    user: {
      rules: '~/.fx/AGENTS.md', skills: ['~/.fx/skills', '~/.agents/skills', '~/.claude/skills'], hooksWhy: 'they are an undocumented experiment',
      permissions: { file: '~/.fx/settings.json', ...patternRules, mcp: (s, t) => ({ key: `mcp_${s}_${t}` }), mcpServer: (s) => ({ key: `mcp_${s}_*` }) },
      mcp: {
        file: '~/.fx/mcp.json', key: ['mcpServers'], type: typed, sse: false, off: ['enabled', false],
        finish: ({ headers, ...e }) => {
          const name = pureRef(String(headers?.Authorization || '').replace(/^Bearer /, ''));
          if (!name) return headers ? { ...e, headers } : e;
          const { Authorization, ...rest } = headers;
          return { ...e, ...(Object.keys(rest).length ? { headers: rest } : {}), bearer_token_env: name };
        },
      },
    },
  },
  {
    id: 'openbitfun', label: 'OpenBitFun', aliases: ['bitfun'], docs: 'https://github.com/openbitfun',
    note: 'turn on project hooks in its settings, or it skips them',
    project: { rules: 'AGENTS.md', skills: ['.openbitfun/skills', '.agents/skills', '.claude/skills', '.codex/skills', '.cursor/skills', '.opencode/skills'], mcpWhy: 'add servers in Settings > MCP', hooks: claudeLike('.openbitfun/config/hooks.json', { shell: 'Bash', edit: 'Edit', write: 'Write' }, ['PreToolUse', 'PostToolUse', 'PermissionRequest', 'UserPromptSubmit', 'PreCompact', 'SessionStart', 'SessionEnd', 'SubagentStart', 'SubagentStop', 'Stop']), permissionsWhy: 'its docs describe rules for files only' },
    user: { rules: '~/.openbitfun/AGENTS.md', skills: ['~/.agents/skills', '~/.claude/skills'], mcpWhy: 'add servers in Settings > MCP' },
  },
  {
    id: 'mimo-code', label: 'MiMo Code', aliases: ['mimo', 'mcode'], docs: 'https://github.com/XiaomiMiMo/MiMo-Code', ref: '{env:VAR}',
    project: { rules: 'AGENTS.md', skills: ['.mimocode/skills', '.agents/skills'], mcp: { file: ['.mimocode/mimocode.jsonc', '.mimocode/mimocode.json'], ...opencodeMcp, sse: false }, permissions: { file: ['.mimocode/mimocode.jsonc', '.mimocode/mimocode.json'], ...patternRules }, hooksWhy: pluginHooks },
    user: { rules: '~/.config/mimocode/AGENTS.md', skills: ['~/.config/mimocode/skills', '~/.agents/skills'], mcp: { file: ['~/.config/mimocode/mimocode.jsonc', '~/.config/mimocode/mimocode.json'], ...opencodeMcp, sse: false }, permissions: { file: ['~/.config/mimocode/mimocode.jsonc', '~/.config/mimocode/mimocode.json'], ...patternRules }, hooksWhy: pluginHooks },
  },
  {
    id: 'bb', label: 'bb', docs: 'https://getbb.app',
    project: { rules: '.bb/AGENTS.md', skills: ['.bb/skills'], mcpWhy: 'it runs other agents, and each reads its own servers' },
    user: { rules: '~/.bb/AGENTS.md', skills: ['~/.bb/skills'], mcpWhy: 'it runs other agents, and each reads its own servers' },
  },
  {
    id: 'autohand-code', label: 'Autohand Code', aliases: ['autohand'], docs: 'https://autohand.ai/docs',
    project: { rules: 'AGENTS.md', skills: ['.autohand/skills', '.agents/skills', '.claude/skills'], ...autohand('.autohand/config.json', '.autohand/settings.local.json') },
    user: { rulesWhy: 'it reads one only when AUTOHAND_HOME is set', skills: ['~/.autohand/skills', '~/.agents/skills', '~/.claude/skills'], ...autohand('~/.autohand/config.json', '~/.autohand/config.json') },
  },
  {
    id: 'codearts', label: 'Huawei CodeArts Agent', aliases: ['codearts-agent'], docs: 'https://support.huaweicloud.com/codeartsdoer',
    note: 'this covers its command-line tool; in the IDE, add servers in Settings > MCP',
    project: { rules: 'AGENTS.md', skills: ['.codeartsdoer/skills'], mcp: { file: ['.codeartsdoer/codearts_cli.jsonc', '.codeartsdoer/codearts_cli.json'], ...opencodeMcp, sse: false }, hooksWhy: pluginHooks, permissionsWhy: 'its app manages that file' },
    user: { rules: '~/.codeartsdoer/AGENTS.md', skills: ['~/.codeartsdoer/skills'], mcp: { file: ['~/.codeartsdoer/codearts_cli.jsonc', '~/.codeartsdoer/codearts_cli.json'], ...opencodeMcp, sse: false }, hooksWhy: pluginHooks, permissionsWhy: 'its app manages that file' },
  },
  {
    id: 'codestudio', label: 'BoldCreate (formerly Syncfusion Code Studio)', aliases: ['boldcreate', 'code-studio'], docs: 'https://docs.boldcreate.ai', ref: '${VAR}', refIn: ['env', 'headers'],
    project: { rules: 'AGENTS.md', skills: ['.boldcreate/skills', '.agents/skills', '.claude/skills', '.github/skills'], mcp: { file: '.boldcreate/mcp.json', key: ['mcpServers'], type: { sse: 'sse' }, off: ['enabled', false] }, permissionsWhy: 'it reads them from your home folder only. Use --scope user' },
    user: {
      rules: '~/.boldcreate/AGENTS.md', skills: ['~/.boldcreate/skills', '~/.agents/skills', '~/.claude/skills'], mcp: { file: '~/.boldcreate/mcp.json', key: ['mcpServers'], type: { sse: 'sse' }, off: ['enabled', false] },
      permissions: { file: '~/.boldcreate/settings.json', key: [], kinds: ['allow'], names: { allow: 'autoApproveTools' }, mcp: (s, t) => `mcp__${s}__${t}`, mcpServer: (s) => `mcp__${s}__*` },
    },
  },
  {
    id: 'kimchi', label: 'Kimchi', docs: 'https://github.com/kimchi-dev/kimchi', ref: '${VAR}', refIn: ['env', 'headers', 'url'],
    project: {
      rules: 'AGENTS.md', ruleDir: { dir: '.agents/rules', ext: '.mdc', front: alwaysGlobs }, skills: ['.kimchi/skills', '.agents/skills', '.claude/skills'], mcp: { file: '.kimchi/mcp.json', key: ['mcpServers'], sse: false, off: ['disabled', true] },
      hooks: claudeLike('.kimchi/hooks.json', { shell: 'Bash', read: 'Read', edit: 'Edit', write: 'Write' }, ['PreToolUse', 'PostToolUse', 'SessionStart', 'SessionEnd', 'PreCompact', 'UserPromptSubmit', 'Stop', 'SubagentStart', 'SubagentStop']),
      permissions: { file: '.kimchi/permissions.json', key: [], kinds: ['allow', 'deny'], shell: (p) => `bash(${p}:*)`, shellExact: (p) => `bash(${p})`, fileRule: (k, p) => `${k}(${p})` },
    },
    user: { rules: '~/.config/kimchi/harness/AGENTS.md', skills: ['~/.config/kimchi/harness/skills'], mcp: { file: '~/.config/kimchi/harness/mcp.json', key: ['mcpServers'], sse: false, off: ['disabled', true] }, hooksWhy: 'there each hook is a script file of its own', permissions: { file: '~/.config/kimchi/harness/permissions.json', key: [], kinds: ['allow', 'deny'], shell: (p) => `bash(${p}:*)`, shellExact: (p) => `bash(${p})`, fileRule: (k, p) => `${k}(${p})` } },
  },
  {
    id: 'kode', label: 'Kode CLI', docs: 'https://github.com/shareAI-lab/Kode-cli',
    project: { rules: 'AGENTS.md', skills: ['.kode/skills', '.claude/skills'], mcp: { file: '.mcp.json', key: ['mcpServers'], type: typed }, hooks: claudeLike('.kode/settings.json', { ...CLAUDE_TOOLS, web: 'WebFetch' }, KODE_EVENTS), permissions: { file: '.kode/settings.json', ...claudeRules } },
    user: { rulesWhy: 'it documents no global rules file', skills: ['~/.kode/skills', '~/.claude/skills'], mcp: { file: '~/.kode.json', key: ['mcpServers'], type: typed }, hooks: claudeLike('~/.kode/settings.json', { ...CLAUDE_TOOLS, web: 'WebFetch' }, KODE_EVENTS), permissions: { file: '~/.kode/settings.json', ...claudeRules } },
  },
  {
    id: 'jazz', label: 'Jazz', docs: 'https://github.com/lvndry/jazz', note: 'give an agent its MCP servers with "jazz agent edit"',
    project: { rules: 'AGENTS.md', skills: ['skills'], mcp: { file: '.agents/mcp.json', key: ['mcpServers'], sse: false, off: ['enabled', false] } },
    user: {
      rules: '~/.agents/AGENTS.md', skills: ['~/.jazz/skills', '~/.agents/skills'], mcp: { file: '~/.agents/mcp.json', key: ['mcpServers'], sse: false, off: ['enabled', false] },
      // It compares the program and one more word, so longer rules would cover too much.
      permissions: { file: '~/.jazz/config.json', key: [], kinds: ['allow'], names: { allow: 'autoApprovedCommands' }, shell: (p) => (p.split(/\s+/).length <= 2 ? p : null) },
    },
  },
  {
    id: 'minimax-code', label: 'MiniMax Code', aliases: ['minimax'], docs: 'https://agent.minimax.io/docs', ref: '${VAR}',
    project: { rules: 'AGENTS.md', skills: ['.minimax/skills', '.agents/skills', '.claude/skills'], mcp: { file: '.mcp.json', key: ['mcpServers'], type: { http: 'http' }, sse: false, off: ['enabled', false] }, hooks: minimaxHooks('.minimax/hooks.json'), permissionsWhy: 'it has one mode for everything, and no list' },
    user: { rules: '~/.minimax/AGENTS.md', skills: ['~/.minimax/skills', '~/.agents/skills', '~/.claude/skills'], mcp: { file: '~/.minimax/mcp.json', key: ['mcpServers'], type: { stdio: 'stdio', http: 'streamable-http' }, sse: false, off: ['enabled', false] }, hooks: minimaxHooks('~/.minimax/hooks.json', { enabled: true }), permissionsWhy: 'it has one mode for everything, and no list' },
  },
  {
    id: 'neovate', label: 'Neovate Code', docs: 'https://neovateai.dev', note: 'its last update was in March 2026',
    project: { rules: 'AGENTS.md', skills: ['.neovate/skills', '.claude/skills'], mcp: { file: '.neovate/config.json', key: ['mcpServers'], type: typed, off: ['disable', true] }, permissionsWhy: 'it has one mode for everything, and no list' },
    user: { rules: '~/.neovate/AGENTS.md', skills: ['~/.neovate/skills', '~/.claude/skills'], mcp: { file: '~/.neovate/config.json', key: ['mcpServers'], type: typed, off: ['disable', true] }, permissionsWhy: 'it has one mode for everything, and no list' },
  },
  {
    id: 'ona', label: 'Ona (formerly Gitpod)', aliases: ['gitpod'], docs: 'https://ona.com/docs', ref: '${exec:printenv VAR}', refIn: ['env', 'headers'],
    project: { rules: 'AGENTS.md', skills: ['.ona/skills', '.agents/skills', '.claude/skills'], mcp: { file: '.ona/mcp-config.json', key: ['mcpServers'], sse: false, off: ['disabled', true] } },
  },
  {
    id: 'pochi', label: 'Pochi', docs: 'https://docs.getpochi.com',
    project: { rules: 'AGENTS.md', skills: ['.pochi/skills', '.agents/skills'], mcp: { file: '.pochi/config.jsonc', key: ['mcp'], argsAlways: true, cwd: 'cwd', off: ['disabled', true] }, permissionsWhy: 'they live in its settings screen' },
    user: { rules: '~/.pochi/README.pochi.md', skills: ['~/.pochi/skills', '~/.agents/skills'], mcp: { file: '~/.pochi/config.jsonc', key: ['mcp'], argsAlways: true, cwd: 'cwd', off: ['disabled', true] }, permissionsWhy: 'they live in its settings screen' },
  },
  {
    id: 'posit-assistant', label: 'Posit Assistant', aliases: ['posit', 'positron'], docs: 'https://docs.posit.co/ai/assistant', ref: '{env:VAR}',
    project: { rules: 'AGENTS.md', skills: ['.posit/assistant/skills', '.agents/skills'], ...posit('.posit/assistant/settings.json') },
    user: { rules: '~/.posit/assistant/AGENTS.md', skills: ['~/.posit/assistant/skills', '~/.agents/skills'], ...posit('~/.posit/assistant/settings.json') },
  },
  {
    id: 'verdent', label: 'Verdent', docs: 'https://docs.verdent.ai', ref: '${VAR}', refIn: ['env'],
    project: { rules: 'AGENTS.md', skills: ['.verdent/skills'], mcp: { file: '.mcp.json', key: ['mcpServers'], remote: false }, permissionsWhy: 'they live in its settings screen' },
    user: { rules: '~/.verdent/VERDENT.md', skills: ['~/.verdent/skills'], mcp: { file: '~/.verdent/mcp.json', key: ['mcpServers'], remote: false }, permissionsWhy: 'they live in its settings screen' },
  },
  {
    id: 'docker-agent', label: 'Docker Agent (formerly cagent)', aliases: ['cagent'], docs: 'https://docs.docker.com/ai/docker-agent',
    project: { rules: 'AGENTS.md', skills: ['.agents/skills', '.github/skills', '.claude/skills'], mcpWhy: 'servers live inside each agent\'s own YAML file', hooksWhy: 'they live inside each agent\'s own YAML file', permissionsWhy: 'they live inside each agent\'s own YAML file' },
    user: { rules: '~/AGENTS.md', skills: ['~/.agents/skills', '~/.claude/skills'], mcpWhy: 'servers live inside each agent\'s own YAML file' },
  },
  {
    id: 'shai', label: 'shai (OVHcloud)', docs: 'https://github.com/ovh/shai',
    project: { rules: 'AGENTS.md', skills: ['.shai/skills'], mcpWhy: 'servers live inside each custom agent\'s own file' },
    user: { rulesWhy: 'it documents no global rules file', skills: ['~/.config/shai/skills'], mcpWhy: 'servers live inside each custom agent\'s own file' },
  },
  {
    id: 'deepseek-harness', label: 'DeepSeek Harness', aliases: ['dsh', 'deepseek'], docs: 'https://github.com/deepseek-ai/deepseek-harness',
    project: { rules: 'AGENTS.md', skills: ['.dsh/skills', '.agents/skills'], mcpWhy: 'its format is a preview that still changes' },
    user: { rules: '~/.dsh/AGENTS.md', skills: ['~/.dsh/skills', '~/.agents/skills'], mcpWhy: 'its format is a preview that still changes' },
  },
  {
    id: 'dexto', label: 'Dexto', docs: 'https://docs.dexto.ai',
    project: { rules: 'AGENTS.md', skills: ['.dexto/skills', '.agents/skills'], mcpWhy: 'servers live inside each agent\'s own YAML file', hooksWhy: pluginHooks },
    user: { rulesWhy: 'it documents no global rules file', skills: ['~/.dexto/skills', '~/.agents/skills'], mcpWhy: 'servers live inside each agent\'s own YAML file' },
  },
  {
    id: 'cherry-studio', label: 'Cherry Studio', docs: 'https://docs.cherry-ai.com',
    project: { rules: 'AGENTS.md', skills: ['.agents/skills', '.claude/skills'], mcpWhy: 'it keeps servers in a database; use Settings > MCP > Import' },
  },
  {
    id: 'boltai', label: 'BoltAI', docs: 'https://docs.boltai.com',
    project: { rulesWhy: 'it documents no rules file', skills: ['.agents/skills'], mcpWhy: settingsScreen },
    user: { rulesWhy: 'it documents no rules file', skills: ['~/.agents/skills'], mcpWhy: settingsScreen },
  },
  {
    id: 'lm-studio', label: 'LM Studio', aliases: ['lmstudio'], docs: 'https://lmstudio.ai/docs',
    user: { rulesWhy: 'it is a chat app with no rules file', mcp: { key: ['mcpServers'], sse: false, missing: 'start LM Studio once first', file: (ctx) => ['~/.lmstudio', '~/.cache/lm-studio'].map((d) => resolvePath(d, ctx)).filter(exists).map((d) => `${d}/mcp.json`)[0] || null } },
  },
  {
    id: 'replit', label: 'Replit Agent', docs: 'https://docs.replit.com',
    project: { rules: 'replit.md', skills: ['.agents/skills'], mcpWhy: 'add servers in Settings > Integrations' },
  },
  rulesOnly('lovable', 'Lovable', 'https://docs.lovable.dev'),
  rulesOnly('playcode', 'Playcode Agent', 'https://playcode.io'),
  rulesOnly('vercel-agent', 'Vercel Agent', 'https://vercel.com/docs/agent'),
  rulesOnly('comate', 'Baidu Comate', 'https://comate.baidu.com'),
  ...[
    ['loaf', 'Loaf', 'https://github.com/veyzyn/loaf', ['.agents/skills'], ['~/.loaf/skills', '~/.agents/skills']],
    ['mcpjam', 'MCPJam', 'https://docs.mcpjam.com', ['.mcpjam/skills', '.agents/skills', '.claude/skills'], ['~/.mcpjam/skills', '~/.agents/skills', '~/.claude/skills']],
    ['adal', 'AdaL CLI', 'https://github.com/SylphAI-Inc', ['.adal/skills'], ['~/.adal/skills']],
    ['cuga', 'IBM CUGA', 'https://github.com/cuga-project/cuga-agent', ['.cuga/skills'], null],
    ['eve', 'eve', 'https://eve.dev/docs', ['agent/skills'], null],
  ].map(([id, label, docs, project, user]) => {
    const why = { rulesWhy: 'only its skills folder is documented', mcpWhy: 'only its skills folder is documented' };
    return { id, label, docs, project: { skills: project, ...why }, ...(user ? { user: { skills: user, ...why } } : {}) };
  }),
];

/** Products other tools list that have nothing a tool could safely write, and why. */
export const UNSUPPORTED = {
  jules: 'Google shuts it down on 2026-12-31',
  firebender: 'it ended on 2026-10-31',
  iflow: 'it shut down on 2026-04-17',
  witsy: 'it is discontinued',
  tabby: 'it is discontinued; its successor is "pochi"',
  bolt: 'Bolt.new has no config files; import skills in its project settings',
  codegpt: 'its docs do not say where its MCP file is',
  cody: 'it is Enterprise only, with MCP switched on by the server',
  raycast: 'it has no config file; use its Import MCP Servers command',
  'inference-sh': 'everything lives in its cloud',
  astrbot: 'it is a chat-bot server with no fixed config folder',
  takt: 'it runs other agents; set those up instead',
  promptscript: 'it is a config tool, not an agent',
  xcode: 'Apple names its config folders but not the files in them',
  zencoder: 'its docs could not be read, so its paths are not confirmed',
  zenflow: 'its docs could not be read, so its paths are not confirmed',
  'sarvam-code': 'it is announced but not released',
  moxby: 'it documents no config files',
  purecode: 'its docs do not say where its files are',
  terramind: 'it documents no config files',
  tinycloud: 'its docs do not say where its files are',
  codemaker: 'it has no public docs',
  alquimia: 'no coding agent by that name was found',
};
