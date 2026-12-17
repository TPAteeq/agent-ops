// Gemini CLI, Antigravity, Android Studio, Firebase Studio.
const geminiHooks = (file) => ({
  file, key: ['hooks'], ms: true,
  events: { SessionStart: 'SessionStart', SessionEnd: 'SessionEnd', UserPromptSubmit: 'BeforeAgent', PreToolUse: 'BeforeTool', PostToolUse: 'AfterTool', Stop: 'AfterAgent', PreCompact: 'PreCompress', Notification: 'Notification' },
  tools: { shell: 'run_shell_command', read: 'read_file', edit: 'replace', write: 'write_file', search: 'grep_search|glob', web: 'web_fetch|google_web_search', mcp: 'mcp_.*' },
});
const geminiMcp = (file) => ({ file, key: ['mcpServers'], url: { http: 'httpUrl', sse: 'url' }, type: { sse: 'sse' }, cwd: 'cwd' });

const antigravity = (id, label, extra) => {
  const rest = { ruleDir: null };
  const mcp = (file) => ({ file, key: ['mcpServers'], url: 'serverUrl', sse: false, off: ['disabled', true] });
  const hooks = (file) => ({
    file, key: ['agentops'], style: 'mixed', cannotBlock: true,
    events: { SessionStart: 'SessionStart', PreToolUse: 'PreToolUse', PostToolUse: 'PostToolUse', Stop: 'Stop' },
    tools: { shell: 'run_command', read: 'read_file', edit: 'edit_file', write: 'write_file', web: 'search_web', mcp: 'call_mcp_tool|mcp_.*' },
  });
  return {
    id, label, docs: 'https://antigravity.google/docs', ...extra.top,
    project: { ...rest, rules: 'AGENTS.md', ruleDir: { dir: '.agents/rules', front: 'trigger' }, skills: ['.agents/skills'], mcp: mcp('.agents/mcp_config.json'), hooks: hooks('.agents/hooks.json') },
    user: { rules: '~/.gemini/AGENTS.md', ruleDir: { dir: '~/.gemini/config/rules', front: 'trigger' }, skills: ['~/.gemini/config/skills', '~/.agents/skills'], mcp: mcp('~/.gemini/config/mcp_config.json'), hooks: hooks('~/.gemini/config/hooks.json'), ...extra.user },
  };
};

export default [
  {
    id: 'gemini-cli', label: 'Gemini CLI', aliases: ['gemini'], docs: 'https://geminicli.com/docs', ref: '${VAR}',
    project: {
      // It reads GEMINI.md, not AGENTS.md, and supports @imports.
      rules: 'GEMINI.md', rulesImport: '@./AGENTS.md\n', skills: ['.gemini/skills', '.agents/skills'],
      mcp: geminiMcp('.gemini/settings.json'), hooks: geminiHooks('.gemini/settings.json'),
      permissionsWhy: 'it ignores policies kept in a project. Use --scope user',
    },
    user: {
      rules: '~/.gemini/GEMINI.md', skills: ['~/.gemini/skills', '~/.agents/skills'],
      mcp: geminiMcp('~/.gemini/settings.json'), hooks: geminiHooks('~/.gemini/settings.json'),
      permissions: {
        file: '~/.gemini/policies/agentops.toml', kinds: ['allow', 'ask', 'deny'],
        shell: (p) => `toolName = "run_shell_command"\ncommandPrefix = ${JSON.stringify(p)}`,
        mcp: (s, t) => `mcpName = ${JSON.stringify(s)}\ntoolName = ${JSON.stringify(t)}`,
        mcpServer: (s) => `mcpName = ${JSON.stringify(s)}`,
        // The highest priority wins, so the strictest kind gets the highest number.
        write: ({ items, file, target }) => [{ kind: 'file', target, path: file, content: `# Written by agentops from permissions.json. Edit the profile, not this file.\n\n${[['deny', 'deny', 900], ['ask', 'ask_user', 800], ['allow', 'allow', 700]]
          .flatMap(([k, decision, n]) => items[k].map((r) => `[[rule]]\n${r}\ndecision = "${decision}"\npriority = ${n}\n`)).join('\n')}` }],
      },
    },
  },
  antigravity('antigravity', 'Google Antigravity', { top: {}, user: { permissionsWhy: 'they live in its settings screen' } }),
  antigravity('antigravity-cli', 'Antigravity CLI', {
    top: { aliases: ['agy'] },
    user: {
      permissions: {
        file: '~/.gemini/antigravity-cli/settings.json', key: ['permissions'], kinds: ['allow', 'ask', 'deny'],
        shell: (p) => `command(${p})`, mcp: (s, t) => `mcp(${s}/${t})`, mcpServer: (s) => `mcp(${s}/*)`,
      },
    },
  }),
  {
    id: 'android-studio', label: 'Gemini in Android Studio', docs: 'https://developer.android.com/studio/gemini',
    project: { rules: 'AGENTS.md', skills: ['.android-studio/skills', '.agents/skills'], mcpWhy: 'it has no project MCP file; add servers in Settings > Tools > AI' },
    user: { skills: ['~/.android-studio/skills', '~/.agents/skills'], mcpWhy: 'its folder name changes with every version; add servers in Settings > Tools > AI' },
  },
  {
    id: 'firebase-studio', label: 'Firebase Studio', aliases: ['firebase'], docs: 'https://firebase.google.com/docs/studio', ref: '${env:VAR}', refIn: ['headers'],
    note: 'it shuts down on 2027-03-22; Google points users to Antigravity',
    project: { rules: '.idx/airules.md', mcp: { file: '.idx/mcp.json', key: ['mcpServers'] } },
  },
];
