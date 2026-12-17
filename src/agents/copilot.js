// GitHub Copilot in its different homes. They share rules, skills and hooks files.
import { VSCODE_SETTINGS } from './shared.js';

const ALL = {
  SessionStart: 'sessionStart', SessionEnd: 'sessionEnd', UserPromptSubmit: 'userPromptSubmitted', PreToolUse: 'preToolUse', PostToolUse: 'postToolUse',
  PermissionRequest: 'permissionRequest', Stop: 'agentStop', SubagentStart: 'subagentStart', SubagentStop: 'subagentStop', PreCompact: 'preCompact', Notification: 'notification',
};
const hooks = (file, names = Object.keys(ALL)) => ({
  // Every Copilot reads this folder, so each adds its entries to one shared file.
  file, key: ['hooks'], defaults: { version: 1 }, style: 'flat', command: ['bash', 'powershell'], timeout: 'timeoutSec',
  events: Object.fromEntries(names.map((n) => [n, ALL[n]])),
  // No pattern covers every MCP tool: they are named <server>-<tool>.
  tools: { shell: 'bash|powershell', read: 'view', edit: 'edit', write: 'create', search: 'grep|glob', web: 'web_fetch' },
});
const ruleDir = (dir) => ({ dir, ext: '.instructions.md', front: 'applyTo' });
const mcp = (file) => ({ file, key: ['mcpServers'], type: { stdio: 'stdio', http: 'http', sse: 'sse' }, extra: { tools: ['*'] } });
const repo = { rules: 'AGENTS.md', ruleDir: ruleDir('.github/instructions'), skills: ['.github/skills', '.agents/skills', '.claude/skills'], hooks: hooks('.github/hooks/agentops.json') };
const home = { rules: '~/.copilot/copilot-instructions.md', ruleDir: ruleDir('~/.copilot/instructions'), hooks: hooks('~/.copilot/hooks/agentops.json'), mcp: mcp('~/.copilot/mcp-config.json') };
const local = (file) => ({ file, key: ['servers'], type: { stdio: 'stdio', http: 'http', sse: 'sse' }, ref: '${env:VAR}' });

export default [
  {
    id: 'vscode-copilot', label: 'GitHub Copilot in VS Code', aliases: ['copilot', 'github-copilot', 'vscode'], docs: 'https://code.visualstudio.com/docs/copilot',
    ref: '${VAR}', refIn: ['env', 'headers', 'args'], readsClaudeHooks: true,
    project: { ...repo, mcp: mcp('.mcp.json'), permissionsWhy: 'VS Code keeps them in your own settings. Use --scope user' },
    user: {
      ...home, skills: ['~/.copilot/skills', '~/.agents/skills', '~/.claude/skills'],
      permissions: {
        file: VSCODE_SETTINGS, kinds: ['allow', 'ask'],
        shell: (p) => p, shellExact: (p) => `/^${p.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}$/`,
        write: ({ items, file, target }) => [{ kind: 'json-map', target, path: file, keyPath: ['chat.tools.terminal.autoApprove'], entries: Object.fromEntries([...items.allow.map((r) => [r, true]), ...items.ask.map((r) => [r, false])]) }],
      },
    },
  },
  {
    id: 'vscode-legacy', label: 'VS Code, older versions (.vscode/mcp.json)', aliases: ['vscode-local'], docs: 'https://code.visualstudio.com/docs/copilot/customization/mcp-servers',
    project: { rules: 'AGENTS.md', ruleDir: ruleDir('.github/instructions'), skills: repo.skills, mcp: local('.vscode/mcp.json') },
  },
  {
    id: 'copilot-cli', label: 'GitHub Copilot CLI', aliases: ['github-copilot-cli'], readsRulesOf: ['claude-code'], docs: 'https://docs.github.com/copilot/how-tos/copilot-cli', ref: '${VAR}', refIn: ['env', 'headers'], readsClaudeHooks: true,
    project: { ...repo, mcp: mcp('.mcp.json') },
    user: { ...home, skills: ['~/.copilot/skills', '~/.agents/skills'], permissionsWhy: 'Copilot CLI manages that file itself; approve commands in the app' },
  },
  {
    id: 'copilot-cloud', label: 'GitHub Copilot cloud agent', docs: 'https://docs.github.com/copilot/concepts/agents/coding-agent',
    project: { ...repo, hooks: hooks('.github/hooks/agentops.json', Object.keys(ALL).filter((n) => !/Permission|Notification/.test(n))), mcpWhy: 'a repo admin adds servers in the GitHub repository settings, under Copilot' },
  },
  {
    id: 'jetbrains-copilot', label: 'GitHub Copilot for JetBrains', aliases: ['intellij'], docs: 'https://docs.github.com/copilot',
    project: { rules: 'AGENTS.md', skills: repo.skills, hooks: hooks('.github/hooks/agentops.json', ['UserPromptSubmit', 'PreToolUse', 'PostToolUse']), mcp: { file: '.mcp.json', key: ['mcpServers'], remote: false } },
    user: {
      rules: '~/.config/github-copilot/intellij/global-copilot-instructions.md', skills: ['~/.copilot/skills', '~/.agents/skills'],
      mcp: {
        file: { darwin: '~/.config/github-copilot/intellij/mcp.json', linux: '~/.config/github-copilot/intellij/mcp.json', win32: '%LOCALAPPDATA%\\github-copilot\\intellij\\mcp.json' },
        key: ['servers'], sse: false, finish: ({ headers, ...e }) => (headers ? { ...e, requestInit: { headers } } : e),
      },
    },
  },
  {
    id: 'visual-studio', label: 'GitHub Copilot in Visual Studio', docs: 'https://learn.microsoft.com/visualstudio/ide/mcp-servers',
    // It documents "servers" in .mcp.json, which clashes with every other reader of that file; it reads .vscode/mcp.json too.
    project: { rules: 'AGENTS.md', ruleDir: ruleDir('.github/instructions'), skills: repo.skills, mcp: { ...local('.vscode/mcp.json'), ref: undefined } },
    user: { skills: ['~/.copilot/skills', '~/.agents/skills', '~/.claude/skills'], rules: '~/copilot-instructions.md', mcpWhy: 'Windows only, and it shares ~/.mcp.json with other tools' },
  },
];
