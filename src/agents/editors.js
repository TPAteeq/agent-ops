// Agents that live in an editor.
import {
  CLAUDE_EVENTS, CLAUDE_TOOLS, VSCODE_STORAGE, claudeRules, events, joinedFileRule,
} from './shared.js';
import { globList } from '../adapters/generic.js';
import { sha } from '../fsutil.js';

const always = ({ apply, globs, description }) => ({ description, globs: apply === 'glob' ? globs : undefined, alwaysApply: apply === 'always' });
const PART_OF_A_WORD = 'its command lists match part of a word, so a rule would cover more than you wrote';

// Roo Code, and the agents that kept its file layout.
const rooMcp = (file) => ({ file, key: ['mcpServers'], type: { http: 'streamable-http', sse: 'sse' }, cwd: 'cwd', off: ['disabled', true] });
const roo = (id, label, storage, extra = {}) => ({
  id, label, ref: '${env:VAR}', ...extra,
  project: { rules: 'AGENTS.md', ruleDir: { dir: '.roo/rules' }, skills: ['.roo/skills', '.agents/skills', ...(extra.moreSkills || [])], mcp: rooMcp('.roo/mcp.json'), permissionsWhy: PART_OF_A_WORD },
  user: {
    rules: '~/.roo/rules/agentops.md', ruleDir: { dir: '~/.roo/rules' }, skills: ['~/.roo/skills', '~/.agents/skills'],
    ...(storage ? { mcp: rooMcp(storage) } : { mcpWhy: 'its docs do not say where the file is; add servers in its MCP screen' }), permissionsWhy: PART_OF_A_WORD,
  },
});

// Cline: the extension and the CLI share their home folder.
const clineMcp = { file: '~/.cline/data/settings/cline_mcp_settings.json', key: ['mcpServers'], type: { http: 'streamableHttp', sse: 'sse' }, off: ['disabled', true] };
const CLINE_HOOKS = 'each hook is a script file of its own that answers in JSON';
const CLINE_PERMS = 'it has no list of commands; approval is set in its screen';
const cline = (id, label, dir, extra) => ({
  id, label, docs: 'https://docs.cline.bot', ...extra,
  project: {
    rules: 'AGENTS.md', ruleDir: { dir, front: 'pathList' }, skills: ['.cline/skills', '.agents/skills', '.claude/skills'],
    mcpWhy: 'it reads servers from your home folder only. Use --scope user', hooksWhy: CLINE_HOOKS, permissionsWhy: CLINE_PERMS,
  },
  user: { rules: '~/.agents/AGENTS.md', ruleDir: { dir: '~/.cline/rules', front: 'pathList' }, skills: ['~/.cline/skills', '~/.agents/skills'], mcp: clineMcp, hooksWhy: CLINE_HOOKS, permissionsWhy: CLINE_PERMS },
});

// Kiro: one hook entry per tool tag, because a "|" would switch it to matching internal ids.
const kiroHooks = (file, names) => ({
  file, style: 'flat', anchor: false, events: events(...names),
  tools: { shell: 'shell', read: 'read', edit: 'write', write: 'write', search: 'read', web: 'web', mcp: '@mcp' },
  // Kiro and Kiro CLI read the same file, so each adds its own entries to the list.
  write: (out, { file: f, target }) => [{
    kind: 'json-list', target, path: f, keyPath: ['hooks'], defaults: { version: 'v1' },
    items: Object.entries(out).flatMap(([trigger, list]) => list.flatMap(({ matcher, command, timeout }) => {
      const parts = matcher && /^[@\w|]+$/.test(matcher) ? [...new Set(matcher.split('|'))] : [matcher];
      return parts.map((m) => ({ trigger, ...(m ? { matcher: m } : {}), action: { type: 'command', command }, ...(timeout ? { timeout } : {}), enabled: true }));
    })).map((h) => ({ name: `agentops-${sha(JSON.stringify(h)).slice(0, 8)}`, ...h })),
  }],
});
const kiroPerms = {
  file: '~/.kiro/settings/permissions.yaml', kinds: ['allow', 'ask', 'deny'],
  shell: (p) => ({ capability: 'shell', match: [p, `${p} *`] }), shellExact: (p) => ({ capability: 'shell', match: [p] }),
  mcp: (s, t) => ({ capability: 'mcp', match: [`${s}/${t}`] }), mcpServer: (s) => ({ capability: 'mcp', match: [`${s}/*`] }),
  write: ({ items, file, target }) => [{ kind: 'yaml-map', target, path: file, key: 'rules', entries: ['allow', 'ask', 'deny'].flatMap((effect) => items[effect].map((r) => ({ ...r, effect }))) }],
};
const kiroMcp = (file) => ({ file, key: ['mcpServers'], sse: false, off: ['disabled', true] });
const KIRO_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'PostToolUse', 'Stop', 'PreCompact'];
const steering = (dir) => ({ dir, front: 'inclusion' });

// Trae and Trae CN differ only in their home folder.
const trae = (id, label, home, extra) => {
  const hooks = (file) => ({
    file, key: ['hooks'], defaults: { version: 1 }, events: events('SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop', 'Notification'),
    tools: { shell: 'RunCommand', read: 'Read', edit: 'Edit', write: 'Write', search: 'Grep|Glob|LS', web: 'WebFetch|WebSearch', mcp: 'mcp__.*' },
  });
  return {
    id, label, ...extra,
    project: {
      rules: 'AGENTS.md', ruleDir: { dir: '.trae/rules', front: always }, skills: ['.trae/skills'], hooks: hooks('.trae/hooks.json'),
      mcp: { file: '.trae/mcp.json', key: ['mcpServers'] }, permissionsWhy: 'it keeps them in your home folder, and its docs do not say which rule wins',
    },
    user: { rulesWhy: 'its docs do not describe the file format', skills: [`${home}/skills`], hooks: hooks(`${home}/hooks.json`), mcpWhy: 'its docs do not say where the file is; add servers in Settings > MCP', permissionsWhy: 'its docs do not say which rule wins' },
    note: 'turn on "Project MCP" and the AGENTS.md import in its settings, or it skips those files',
  };
};

// Qoder and Qoder CN (formerly Lingma) share the project folder.
const qoder = (id, label, home, extra) => {
  const settings = (file) => ({
    hooks: { file, key: ['hooks'], events: CLAUDE_EVENTS, tools: CLAUDE_TOOLS },
    permissions: { file, ...claudeRules, mcpServer: (s) => `mcp__${s}__*`, fileRule: joinedFileRule },
  });
  const front = ({ apply, globs, description }) => ({ trigger: { always: 'always_on', glob: 'glob', agent: 'model_decision', manual: 'manual' }[apply], description, glob: apply === 'glob' ? globList(globs) : undefined });
  const mcp = (file) => ({ file, key: ['mcpServers'], type: { http: 'http', sse: 'sse' }, cwd: 'cwd', off: ['disabled', true] });
  return {
    id, label, ...extra,
    project: { rules: 'AGENTS.md', ruleDir: { dir: '.qoder/rules', front }, skills: extra.skills, mcp: mcp('.mcp.json'), ...settings('.qoder/settings.json') },
    user: { rules: `${home}/AGENTS.md`, ruleDir: { dir: `${home}/rules`, front }, skills: [`${home}/skills`, '~/.agents/skills'], mcp: mcp(`${home}/settings.json`), ...settings(`${home}/settings.json`) },
  };
};

// Zed matches commands with a regular expression.
const words = (p) => p.trim().split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
const zedMcp = (file) => ({ file, key: ['context_servers'], sse: false, off: ['enabled', false] });

export default [
  {
    id: 'windsurf', label: 'Windsurf, older versions', aliases: ['cascade', 'codeium'], docs: 'https://docs.devin.ai/desktop/cascade',
    note: 'Windsurf is now Devin Desktop, which reads the "devin" files; use this only for an older install',
    project: { rules: 'AGENTS.md', ruleDir: { dir: '.windsurf/rules', front: 'trigger' }, skills: ['.windsurf/skills', '.agents/skills'], mcpWhy: 'it reads servers from your home folder only. Use --scope user', hooksWhy: 'its old hook format is no longer documented' },
    user: { rulesWhy: 'its old global rules file is no longer documented', skills: ['~/.codeium/windsurf/skills', '~/.agents/skills'], mcp: { file: '~/.codeium/windsurf/mcp_config.json', key: ['mcpServers'], remote: false }, hooksWhy: 'its old hook format is no longer documented' },
  },
  cline('cline', 'Cline', '.clinerules', { ref: '${env:VAR}' }),
  cline('cline-cli', 'Cline CLI', '.cline/rules', {}),
  roo('roo', 'Roo Code', VSCODE_STORAGE('rooveterinaryinc.roo-cline', 'mcp_settings.json'), { aliases: ['roo-code', 'roocode'], docs: 'https://docs.roocode.com', note: 'it was shut down in May 2026; Zoo Code continues it and reads the same project files' }),
  roo('zoo', 'Zoo Code', VSCODE_STORAGE('zoocodeorganization.zoo-code', 'mcp_settings.json'), { aliases: ['zoo-code'], docs: 'https://github.com/Zoo-Code-Org/Zoo-Code' }),
  roo('costrict', 'CoStrict', null, { docs: 'https://docs.costrict.ai', moreSkills: ['.claude/skills'] }),
  {
    id: 'sourcecraft', label: 'SourceCraft Code Assistant', aliases: ['codeassistant'], docs: 'https://sourcecraft.dev/portal/docs', ref: '${env:VAR}', refIn: ['args'],
    project: { rules: 'AGENTS.md', ruleDir: { dir: '.codeassistant/rules' }, skills: ['.codeassistant/skills', '.agents/skills'], mcp: rooMcp('.codeassistant/mcp.json') },
    user: { rules: '~/.codeassistant/rules/agentops.md', ruleDir: { dir: '~/.codeassistant/rules' }, skills: ['~/.codeassistant/skills', '~/.agents/skills'], mcpWhy: 'its docs do not say where the file is' },
  },
  {
    id: 'continue', label: 'Continue', aliases: ['cn'], docs: 'https://docs.continue.dev', ref: '${VAR}', refIn: ['env'], readsClaudeHooks: true,
    note: 'it is no longer maintained; its last version still works',
    project: {
      rules: 'AGENTS.md', ruleDir: { dir: '.continue/rules', front: always }, skills: ['.continue/skills', '.claude/skills'],
      mcp: { file: '.continue/mcpServers/mcp.json', key: ['mcpServers'], type: { stdio: 'stdio', http: 'http', sse: 'sse' } },
      hooks: { file: '.continue/settings.json', key: ['hooks'], events: events('SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop', 'Notification', 'PreCompact'), tools: { shell: 'Bash', read: 'Read', edit: 'Edit|MultiEdit', write: 'Write', search: 'Search', web: 'Fetch' } },
    },
    user: {
      rules: '~/.continue/rules/agentops.md', ruleDir: { dir: '~/.continue/rules', front: always }, skills: ['~/.continue/skills'],
      mcp: { file: '~/.continue/config.yaml', format: 'yaml', list: true, key: ['mcpServers'], type: { stdio: 'stdio', http: 'streamable-http', sse: 'sse' }, refIn: [] },
      hooks: { file: '~/.continue/settings.json', key: ['hooks'], events: events('SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop', 'Notification', 'PreCompact'), tools: { shell: 'Bash', read: 'Read', edit: 'Edit|MultiEdit', write: 'Write', search: 'Search', web: 'Fetch' } },
    },
  },
  {
    id: 'kiro', label: 'Kiro', docs: 'https://kiro.dev/docs', ref: '${VAR}', refIn: ['env', 'headers'],
    project: { rules: 'AGENTS.md', ruleDir: steering('.kiro/steering'), skills: ['.kiro/skills'], mcp: kiroMcp('.kiro/settings/mcp.json'), hooks: kiroHooks('.kiro/hooks/agentops.json', KIRO_EVENTS), permissionsWhy: 'a project cannot ship them. Use --scope user' },
    user: { rules: '~/.kiro/steering/AGENTS.md', ruleDir: steering('~/.kiro/steering'), skills: ['~/.kiro/skills'], mcp: kiroMcp('~/.kiro/settings/mcp.json'), hooksWhy: 'its docs describe them for a project only', permissions: kiroPerms },
  },
  {
    id: 'kiro-cli', label: 'Kiro CLI', docs: 'https://kiro.dev/docs/cli', ref: '${VAR}', refIn: ['env', 'headers'],
    project: { rules: 'AGENTS.md', ruleDir: steering('.kiro/steering'), skills: ['.kiro/skills', '.agents/skills'], mcp: kiroMcp('.kiro/settings/mcp.json'), hooks: kiroHooks('.kiro/hooks/agentops.json', [...KIRO_EVENTS, 'SessionEnd', 'SubagentStop']), permissionsWhy: 'a project cannot ship them. Use --scope user' },
    user: { rules: '~/.kiro/steering/AGENTS.md', ruleDir: steering('~/.kiro/steering'), skills: ['~/.kiro/skills', '~/.agents/skills'], mcp: kiroMcp('~/.kiro/settings/mcp.json'), hooks: kiroHooks('~/.kiro/hooks/agentops.json', [...KIRO_EVENTS, 'SessionEnd', 'SubagentStop']), permissions: kiroPerms },
  },
  {
    id: 'amazon-q', label: 'Amazon Q Developer', aliases: ['q', 'amazonq'], docs: 'https://docs.aws.amazon.com/amazonq', ref: '${env:VAR}', refIn: ['env'],
    note: 'its command-line tool is now Kiro CLI; use "kiro-cli" for that',
    project: { rules: 'AGENTS.md', ruleDir: { dir: '.amazonq/rules' }, mcp: { file: '.amazonq/mcp.json', key: ['mcpServers'], type: { http: 'http' }, sse: false, off: ['disabled', true] }, hooksWhy: 'they live inside a named agent file', permissionsWhy: 'they live inside a named agent file' },
    user: { rulesWhy: 'it documents no global rules', mcp: { file: '~/.aws/amazonq/mcp.json', key: ['mcpServers'], type: { http: 'http' }, sse: false, off: ['disabled', true] }, hooksWhy: 'they live inside a named agent file', permissionsWhy: 'they live inside a named agent file' },
  },
  {
    id: 'junie', label: 'JetBrains Junie', docs: 'https://junie.jetbrains.com/docs',
    project: { rules: 'AGENTS.md', ruleDir: { dir: '.junie/rules' }, skills: ['.junie/skills', '.agents/skills'], mcp: { file: '.junie/mcp/mcp.json', key: ['mcpServers'], sse: false }, hooksWhy: 'it runs hooks from your home folder only. Use --scope user', permissionsWhy: PART_OF_A_WORD },
    user: {
      rules: '~/.junie/AGENTS.md', skills: ['~/.junie/skills', '~/.agents/skills'], mcp: { file: '~/.junie/mcp/mcp.json', key: ['mcpServers'], sse: false },
      hooks: { file: '~/.junie/config.json', key: ['hooks'], events: events('SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop', 'PermissionRequest'), tools: { shell: 'Bash', read: 'Read', edit: 'Edit|apply_patch', write: 'Write', search: 'Grep|Glob' } },
      permissionsWhy: PART_OF_A_WORD,
    },
  },
  {
    id: 'jetbrains-ai', label: 'JetBrains AI Assistant', docs: 'https://www.jetbrains.com/help/ai-assistant',
    project: { rules: 'AGENTS.md', ruleDir: { dir: '.aiassistant/rules' }, skills: ['.agents/skills'], mcpWhy: 'add servers in Settings > Tools > AI Assistant' },
  },
  {
    id: 'zed', label: 'Zed', docs: 'https://zed.dev/docs/ai',
    project: { rules: 'AGENTS.md', skills: ['.agents/skills'], mcp: zedMcp('.zed/settings.json'), permissionsWhy: 'it reads them from your own settings. Use --scope user' },
    user: {
      rules: '~/.config/zed/AGENTS.md', skills: ['~/.agents/skills'],
      mcp: zedMcp({ darwin: '~/.config/zed/settings.json', linux: '~/.config/zed/settings.json', win32: '%APPDATA%\\Zed\\settings.json' }),
      permissions: {
        file: { darwin: '~/.config/zed/settings.json', linux: '~/.config/zed/settings.json', win32: '%APPDATA%\\Zed\\settings.json' }, kinds: ['allow', 'ask', 'deny'],
        shell: (p) => ({ pattern: `^${words(p)}(\\s|$)` }), shellExact: (p) => ({ pattern: `^${words(p)}$` }), mcp: (s, t) => ({ mcp: `mcp:${s}:${t}` }),
        write: ({ items, file, target }) => {
          const at = ['agent', 'tool_permissions', 'tools'];
          const tools = {}; // a tool has one setting, so the strictest rule must come last
          for (const [k, word] of [['allow', 'allow'], ['ask', 'confirm'], ['deny', 'deny']]) for (const r of items[k]) if (r.mcp) tools[r.mcp] = { default: word };
          const lists = [['allow', 'always_allow'], ['ask', 'always_confirm'], ['deny', 'always_deny']].map(([k, list]) => [list, items[k].filter((r) => r.pattern)]);
          return [
            ...lists.filter(([, l]) => l.length).map(([list, l]) => ({ kind: 'json-list', target, path: file, keyPath: [...at, 'terminal', list], items: l })),
            ...(Object.keys(tools).length ? [{ kind: 'json-map', target, path: file, keyPath: at, entries: tools }] : []),
          ];
        },
      },
    },
  },
  trae('trae', 'Trae', '~/.trae', { docs: 'https://docs.trae.ai' }),
  trae('trae-cn', 'Trae CN', '~/.trae-cn', { docs: 'https://docs.trae.cn' }),
  qoder('qoder', 'Qoder', '~/.qoder', { docs: 'https://docs.qoder.com', skills: ['.qoder/skills'] }),
  qoder('qoder-cn', 'Qoder CN (formerly Lingma)', '~/.qoder-cn', { aliases: ['lingma'], docs: 'https://docs.qoder.cn', skills: ['.qoder/skills', '.agents/skills'] }),
];
