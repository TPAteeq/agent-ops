import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const CLI = path.resolve(import.meta.dirname, '../src/cli.js');
const FAKE_GH = 'ghp_' + 'A'.repeat(36);
const FAKE_LIN = 'lin_api_' + 'B'.repeat(24);

function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentops-'));
  const home = path.join(dir, 'home');
  const proj = path.join(dir, 'proj');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(proj, { recursive: true });
  const env = { ...process.env, AGENTOPS_HOME: home, AGENTOPS_STATE_DIR: path.join(dir, 'state'), NO_COLOR: '1' };
  const run = (args, extraEnv = {}) => spawnSync('node', [CLI, ...args], { cwd: proj, env: { ...env, ...extraEnv }, encoding: 'utf8' });
  const put = (rel, text) => { fs.mkdirSync(path.dirname(path.join(proj, rel)), { recursive: true }); fs.writeFileSync(path.join(proj, rel), text); };
  const read = (rel) => fs.readFileSync(path.join(proj, rel), 'utf8');
  const has = (rel) => fs.existsSync(path.join(proj, rel));
  return { dir, home, proj, run, put, read, has };
}

function claudeProject(s) {
  s.put('CLAUDE.md', '# Rules\nRun the tests.\n');
  s.put('.claude/skills/deploy/SKILL.md', '---\nname: deploy\ndescription: Deploy safely\n---\nSteps\n');
  s.put('.claude/commands/notes.md', '---\ndescription: Release notes\n---\nWrite notes\n');
  s.put('.mcp.json', JSON.stringify({ mcpServers: {
    github: { command: 'npx', args: ['-y', 'server-github'], env: { GITHUB_TOKEN: FAKE_GH, LOG: 'info' } },
    linear: { type: 'http', url: 'https://mcp.linear.app/mcp', headers: { Authorization: `Bearer ${FAKE_LIN}` } },
  } }));
  s.put('.claude/settings.json', JSON.stringify({
    permissions: { allow: ['Bash(npm test:*)', 'mcp__github__list_issues'] },
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo pre' }] }] },
  }));
}

const grepTree = (dir, needle) => {
  const hits = [];
  const visit = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) visit(p);
      else if (fs.readFileSync(p, 'utf8').includes(needle)) hits.push(p);
    }
  };
  visit(dir);
  return hits;
};

test('import keeps secret values out of the profile', () => {
  const s = sandbox();
  claudeProject(s);
  const r = s.run(['import', '--from', 'claude-code']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(grepTree(path.join(s.proj, '.agentops'), FAKE_GH), []);
  assert.deepEqual(grepTree(path.join(s.proj, '.agentops'), FAKE_LIN), []);
  assert.ok(!r.stdout.includes(FAKE_GH) && !r.stdout.includes(FAKE_LIN), 'import must not print secret values');
  const mcp = JSON.parse(s.read('.agentops/mcp.json'));
  assert.equal(mcp.servers.github.env.GITHUB_TOKEN, '${secret:GITHUB_TOKEN}');
  assert.equal(mcp.servers.linear.headers.Authorization, 'Bearer ${secret:LINEAR_TOKEN}');
  assert.ok(s.has('.agentops/skills/notes/SKILL.md'), 'slash command became a skill');
  assert.deepEqual(JSON.parse(s.read('.agentops/hooks.json')).PreToolUse[0].matcher, 'shell');
});

test('apply writes every agent, and a second apply changes nothing', () => {
  const s = sandbox();
  claudeProject(s);
  s.run(['import', '--from', 'claude-code']);
  for (const f of ['CLAUDE.md', '.mcp.json', '.claude/settings.json']) fs.rmSync(path.join(s.proj, f));
  fs.rmSync(path.join(s.proj, '.claude'), { recursive: true });

  const r = s.run(['apply']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(s.read('CLAUDE.md'), '@AGENTS.md\n');
  assert.equal(JSON.parse(s.read('.mcp.json')).mcpServers.github.env.GITHUB_TOKEN, '${GITHUB_TOKEN}');
  assert.equal(JSON.parse(s.read('.cursor/mcp.json')).mcpServers.github.env.GITHUB_TOKEN, '${env:GITHUB_TOKEN}');
  assert.equal(JSON.parse(s.read('.devin/hooks.v1.json')).PreToolUse[0].matcher, '^(exec)$');
  assert.ok(s.has('.agents/skills/deploy/SKILL.md') && !s.has('.codex/skills'), 'Codex skills go to .agents/skills');
  assert.equal(JSON.parse(s.read('.claude/settings.json')).hooks.PreToolUse[0].matcher, 'Bash');
  const toml = s.read('.codex/config.toml');
  assert.match(toml, /env_vars = \["GITHUB_TOKEN"\]/);
  assert.match(toml, /bearer_token_env_var = "LINEAR_TOKEN"/);
  assert.ok(!s.has('.devin/skills'), 'Devin reads .claude/skills, so no duplicate');
  assert.ok(!s.has('.devin/mcp_config.local.json'), 'no empty local file');

  const again = s.run(['apply']);
  assert.match(again.stdout, /Everything already matches/);
});

test('hand edits and unmanaged entries are not overwritten', () => {
  const s = sandbox();
  claudeProject(s);
  s.run(['import', '--from', 'claude-code']);
  // An existing .mcp.json server with the same name that agentops did not write.
  s.put('.mcp.json', JSON.stringify({ mcpServers: { github: { command: 'mine' }, other: { command: 'keep' } } }));
  const r = s.run(['apply', '--to', 'claude-code']);
  assert.equal(r.status, 2);
  assert.match(r.stdout, /mcpServers\.github already exists and was not written by agentops/);
  assert.match(r.stdout, /CLAUDE\.md: exists and was not written by agentops/);
  const doc = JSON.parse(s.read('.mcp.json'));
  assert.equal(doc.mcpServers.github.command, 'mine');
  assert.equal(doc.mcpServers.other.command, 'keep');
  assert.ok(doc.mcpServers.linear, 'non-clashing servers are still added');

  // Hand-edit a file agentops owns: the next apply must refuse.
  fs.rmSync(path.join(s.proj, 'CLAUDE.md'));
  s.run(['apply', '--to', 'claude-code']);
  s.put('AGENTS.md', 'edited by hand\n');
  const r2 = s.run(['apply', '--to', 'claude-code']);
  assert.match(r2.stdout, /AGENTS\.md: edited by hand/);
  assert.equal(s.read('AGENTS.md'), 'edited by hand\n');
});

test('removing items from the profile removes what agentops wrote, and only that', () => {
  const s = sandbox();
  claudeProject(s);
  s.run(['import', '--from', 'claude-code']);
  fs.rmSync(path.join(s.proj, '.claude'), { recursive: true });
  fs.rmSync(path.join(s.proj, '.mcp.json'));
  fs.rmSync(path.join(s.proj, 'CLAUDE.md'));
  s.run(['apply', '--to', 'claude-code,codex']);
  // the user adds their own server next to ours
  const mcp = JSON.parse(s.read('.mcp.json'));
  mcp.mcpServers.mine = { command: 'mine' };
  s.put('.mcp.json', JSON.stringify(mcp));
  s.put('.codex/config.toml', 'model = "x"\n\n' + s.read('.codex/config.toml'));

  fs.rmSync(path.join(s.proj, '.agentops/skills/deploy'), { recursive: true });
  const prof = JSON.parse(s.read('.agentops/mcp.json'));
  delete prof.servers.linear;
  s.put('.agentops/mcp.json', JSON.stringify(prof));
  const r = s.run(['apply', '--to', 'claude-code,codex']);
  assert.equal(r.status, 0, r.stdout);
  assert.ok(!s.has('.claude/skills/deploy'));
  assert.ok(s.has('.claude/skills/notes/SKILL.md'));
  const after = JSON.parse(s.read('.mcp.json')).mcpServers;
  assert.deepEqual(Object.keys(after).sort(), ['github', 'mine']);
  const toml = s.read('.codex/config.toml');
  assert.match(toml, /^model = "x"/);
  assert.doesNotMatch(toml, /linear/);
});

test('--materialize puts real values only in gitignored local files', () => {
  const s = sandbox();
  claudeProject(s);
  s.run(['import', '--from', 'claude-code']);
  fs.rmSync(path.join(s.proj, '.claude'), { recursive: true });
  const r = s.run(['apply', '--to', 'devin', '--materialize'], { GITHUB_TOKEN: 'tok-gh-123', LINEAR_TOKEN: 'tok-lin-456' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(s.read('.devin/mcp_config.local.json'), /tok-gh-123/);
  if (s.has('.devin/mcp_config.json')) assert.doesNotMatch(s.read('.devin/mcp_config.json'), /tok-gh-123/);
  assert.match(s.read('.gitignore'), /^\.devin\/mcp_config\.local\.json$/m);
  assert.ok(!r.stdout.includes('tok-gh-123'));
  const missing = s.run(['apply', '--to', 'devin', '--materialize'], { GITHUB_TOKEN: '', LINEAR_TOKEN: '' });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /GITHUB_TOKEN|LINEAR_TOKEN/);
});

test('check reports secrets without values, and run injects them', () => {
  const s = sandbox();
  claudeProject(s);
  s.run(['import', '--from', 'claude-code']);
  s.put('.agentops/secrets.json', JSON.stringify({
    GITHUB_TOKEN: { from: 'command', ref: 'printf gh-from-command' },
    LINEAR_TOKEN: { from: 'file', ref: path.join(s.dir, 'lin.txt') },
  }));
  fs.writeFileSync(path.join(s.dir, 'lin.txt'), 'lin-from-file\n');
  const c = s.run(['check']);
  assert.equal(c.status, 0, c.stdout);
  assert.match(c.stdout, /✓ GITHUB_TOKEN \(command\)/);
  assert.ok(!c.stdout.includes('gh-from-command'));
  const r = s.run(['run', '--', 'node', '-e', 'process.stdout.write(process.env.GITHUB_TOKEN + "|" + process.env.LINEAR_TOKEN)']);
  assert.equal(r.stdout, 'gh-from-command|lin-from-file');
});

test('a profile holding a literal secret is refused', () => {
  const s = sandbox();
  s.run(['init']);
  s.put('.agentops/mcp.json', JSON.stringify({ servers: { gh: { command: 'x', env: { GITHUB_TOKEN: FAKE_GH } } } }));
  const r = s.run(['plan']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /literal secret/);
});

test('user scope writes into the home folder', () => {
  const s = sandbox();
  s.run(['init', '--scope', 'user']);
  fs.writeFileSync(path.join(s.home, '.claude.json'), JSON.stringify({ numStartups: 5, mcpServers: {} }));
  fs.writeFileSync(path.join(s.home, '.agentops/mcp.json'), JSON.stringify({ servers: { fs: { command: 'mcp-fs' } } }));
  const r = s.run(['apply', '--scope', 'user', '--to', 'claude-code,devin']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const cj = JSON.parse(fs.readFileSync(path.join(s.home, '.claude.json'), 'utf8'));
  assert.equal(cj.numStartups, 5, 'other keys in ~/.claude.json are kept');
  assert.equal(cj.mcpServers.fs.command, 'mcp-fs');
  assert.ok(fs.existsSync(path.join(s.home, '.config/devin/mcp_config.json')));
  assert.ok(!fs.existsSync(path.join(s.home, '.devin/global_rules.md')), 'Devin reads ~/.claude/CLAUDE.md in place');
});


test('Devin gets no second copy of rules and skills it already reads in place', () => {
  const s = sandbox();
  s.put('CLAUDE.md', '# Rules\nRun the tests.\n');
  s.put('AGENTS.md', 'Read CLAUDE.md.\n');
  s.put('.claude/skills/deploy/SKILL.md', '---\nname: deploy\ndescription: Deploy safely\n---\nSteps\n');
  s.run(['import', '--from', 'claude-code']);
  const r = s.run(['plan', '--to', 'devin']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /AGENTS\.md/);
  assert.doesNotMatch(r.stdout, /\.devin\/skills/);
  assert.match(r.stdout, /rules already readable from CLAUDE\.md/);
  assert.match(r.stdout, /1 skill\(s\) already readable/);
});

const skill = (name) => `---\nname: ${name}\ndescription: A skill\n---\nSteps\n`;

test('applying in one project never touches another project or the user setup', () => {
  const s = sandbox();
  const other = path.join(s.dir, 'other');
  fs.mkdirSync(other);
  const setup = (dir) => {
    fs.mkdirSync(path.join(dir, 'skills/one'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'agentops.json'), '{"spec":"0.1","name":"x"}');
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), 'rules\n');
    fs.writeFileSync(path.join(dir, 'mcp.json'), '{"servers":{"a":{"command":"x"}}}');
    fs.writeFileSync(path.join(dir, 'skills/one/SKILL.md'), skill('one'));
  };
  setup(path.join(s.proj, '.agentops')); setup(path.join(other, '.agentops')); setup(path.join(s.home, '.agentops'));
  const all = ['--to', 'devin,codex,cursor'];
  s.run(['apply', ...all, '--scope', 'user']);
  s.run(['apply', ...all]);
  const r = s.run(['apply', ...all, '--root', other]);
  assert.doesNotMatch(r.stdout, /^  - /m);
  for (const f of ['AGENTS.md', '.agents/skills/one/SKILL.md', '.devin/mcp_config.json']) assert.ok(s.has(f), f);
  assert.ok(JSON.parse(s.read('.devin/mcp_config.json')).mcpServers.a);
  assert.ok(fs.existsSync(path.join(s.home, '.agents/skills/one/SKILL.md')));

  // Records written by 0.1.0 have a single target and no owner.
  const file = path.join(s.dir, 'state/state.json');
  const st = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const rec of Object.values(st.files)) { rec.target = rec.targets[0]; delete rec.targets; delete rec.owner; }
  fs.writeFileSync(file, JSON.stringify(st));
  assert.doesNotMatch(s.run(['apply', ...all, '--root', other]).stdout, /^  - /m);
  assert.ok(s.has('AGENTS.md'));
});

test('a file two agents share stays until neither needs it', () => {
  const s = sandbox();
  s.run(['init']);
  s.put('.agentops/skills/one/SKILL.md', skill('one'));
  s.run(['apply', '--to', 'devin,codex']);
  assert.ok(s.has('.agents/skills/one/SKILL.md'));
  s.run(['apply', '--to', 'claude-code,devin']); // Devin now reads .claude/skills
  assert.ok(s.has('.agents/skills/one/SKILL.md'), 'Codex still needs it');
  fs.rmSync(path.join(s.proj, '.agentops/skills/one'), { recursive: true });
  s.run(['apply', '--to', 'codex']);
  assert.ok(!s.has('.agents/skills/one/SKILL.md'));
});

test('Devin does not run a hook twice, or load a scoped rule twice', () => {
  const s = sandbox();
  s.run(['init']);
  s.put('.agentops/rules/sql.md', '---\nglobs: "**/*.sql"\n---\nUse CTEs\n');
  s.put('.agentops/hooks.json', JSON.stringify({
    Stop: [{ command: 'echo stop' }],
    PreToolUse: [{ matcher: 'shell|mcp', command: 'echo pre' }],
    PostToolUse: [{ command: 'echo devin-only', targets: ['devin'] }],
  }));
  const hooks = () => JSON.parse(s.read('.devin/hooks.v1.json'));
  s.run(['apply', '--to', 'devin']);
  assert.ok(hooks().Stop && s.has('.devin/rules/sql.md'));
  assert.equal(hooks().PreToolUse[0].matcher, '^(exec|mcp__.*)$');
  s.run(['apply', '--to', 'claude-code,devin,cursor']);
  assert.equal(hooks().Stop, undefined);
  assert.equal(hooks().PreToolUse[0].matcher, '^(exec)$');
  assert.ok(hooks().PostToolUse);
  assert.ok(!s.has('.devin/rules/sql.md') && s.has('.cursor/rules/sql.mdc'));
  s.run(['apply', '--to', 'devin']); // Claude Code is set up already, though not in this run
  assert.equal(hooks().Stop, undefined);
});

test('permissions reach Devin without getting wider', () => {
  const s = sandbox();
  s.run(['init']);
  s.put('.agentops/permissions.json', JSON.stringify({
    allow: ['shell(npm test:*)', 'shell(git push)', 'mcp__github__list_issues'],
    deny: ['shell(rm -rf:*)', 'read(./.env)'],
  }));
  const r = s.run(['apply', '--to', 'devin']);
  assert.deepEqual(JSON.parse(s.read('.devin/config.json')).permissions, {
    allow: ['Exec(npm test)', 'mcp__github__list_issues'], deny: ['Exec(rm -rf)', 'Read(.env)'],
  });
  assert.match(r.stdout, /allow rule "shell\(git push\)" skipped/);
});

const PERMS = {
  allow: ['shell(npm test:*)', 'shell(git:*)', 'shell(ls)', 'mcp__gh__list', 'mcp__docs__*'],
  ask: ['shell(git push:*)', 'mcp__docs__write'],
  deny: ['shell(rm -rf:*)', 'mcp__gh__delete', 'read(./.env)'],
};
const HOOKS = {
  PreToolUse: [{ matcher: 'shell|edit', command: '${AGENTOPS_PROFILE}/hooks/guard.sh', timeout: 10 }, { matcher: 'mcp', command: 'echo mcp' }, { matcher: 'search', command: 'echo search' }],
  UserPromptSubmit: [{ command: 'echo prompt' }],
  Notification: [{ command: 'echo note' }],
};
function richProfile(s) {
  s.run(['init']);
  s.put('.agentops/mcp.json', JSON.stringify({ servers: { gh: { command: 'gh-mcp' }, docs: { url: 'https://docs.example/mcp' } } }));
  s.put('.agentops/permissions.json', JSON.stringify(PERMS));
  s.put('.agentops/hooks.json', JSON.stringify(HOOKS));
}

test('Codex gets hooks, command rules and MCP approvals', () => {
  const s = sandbox();
  richProfile(s);
  s.put('.codex/hooks.json', JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'mine' }] }] } }));
  const r = s.run(['apply', '--to', 'codex']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const { hooks } = JSON.parse(s.read('.codex/hooks.json'));
  assert.equal(hooks.PreToolUse[0].hooks[0].command, 'mine', 'a hook the user wrote is kept');
  assert.deepEqual(hooks.PreToolUse.slice(1).map((h) => h.matcher), ['^(Bash|apply_patch)$', '^(mcp__.*)$']);
  assert.equal(hooks.PreToolUse[1].hooks[0].command, path.join(fs.realpathSync(s.proj), '.agentops/hooks/guard.sh'));
  assert.ok(hooks.UserPromptSubmit && !hooks.Notification);
  assert.match(r.stdout, /hook on "search" has no matching codex tool/);
  const rules = s.read('.codex/rules/agentops.rules');
  assert.match(rules, /pattern = \["npm","test"\], decision = "allow"/);
  assert.match(rules, /pattern = \["git","push"\], decision = "prompt"/);
  assert.match(rules, /pattern = \["rm","-rf"\], decision = "forbidden"/);
  assert.doesNotMatch(rules, /"ls"/, 'an exact allow must not become a prefix');
  const toml = s.read('.codex/config.toml');
  assert.match(toml, /disabled_tools = \["delete"\]\ntools = \{ list = \{ approval_mode = "approve" \} \}/);
  assert.match(toml, /default_tools_approval_mode = "approve"\ntools = \{ write = \{ approval_mode = "prompt" \} \}/);
  assert.match(r.stdout, /deny rule "read\(\.\/\.env\)" skipped/);
  assert.match(s.run(['apply', '--to', 'codex']).stdout, /Everything already matches/);
});

test('Cursor gets hooks and only the allow rules it can hold safely', () => {
  const s = sandbox();
  richProfile(s);
  const r = s.run(['apply', '--to', 'cursor']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const doc = JSON.parse(s.read('.cursor/hooks.json'));
  assert.equal(doc.version, 1);
  assert.deepEqual(doc.hooks.preToolUse.map((h) => h.matcher), ['^(Shell|Write)$', '^(MCP:.*)$', '^(Grep)$']);
  assert.equal(doc.hooks.preToolUse[0].timeout, 10);
  assert.ok(doc.hooks.beforeSubmitPrompt);
  // "git" would also allow "git push", and docs:* would also allow docs:write
  assert.deepEqual(JSON.parse(s.read('.cursor/permissions.json')), { terminalAllowlist: ['npm test'], mcpAllowlist: ['gh:list'] });
  assert.match(r.stdout, /"shell\(git:\*\)" skipped; it overlaps/);
  assert.match(r.stdout, /5 ask\/deny rule\(s\) cannot be enforced/);

  // Cursor runs Claude Code's hooks too, but not one for every MCP tool.
  s.run(['apply', '--to', 'claude-code,cursor']);
  assert.deepEqual(JSON.parse(s.read('.cursor/hooks.json')).hooks.preToolUse.map((h) => h.matcher), ['^(MCP:.*)$']);
});

test('Cursor hooks and allowlists import back', () => {
  const s = sandbox();
  s.put('.cursor/hooks.json', JSON.stringify({ version: 1, hooks: { preToolUse: [{ command: 'echo x', matcher: 'Shell|Write' }], afterAgentThought: [{ command: 'y' }] } }));
  s.put('.cursor/permissions.json', JSON.stringify({ terminalAllowlist: ['git status'], mcpAllowlist: ['gh:*'] }));
  const r = s.run(['import', '--from', 'cursor']);
  assert.match(r.stdout, /afterAgentThought hook\(s\) skipped/);
  assert.equal(JSON.parse(s.read('.agentops/hooks.json')).PreToolUse[0].matcher, 'shell|edit');
  assert.deepEqual(JSON.parse(s.read('.agentops/permissions.json')).allow, ['shell(git status:*)', 'mcp__gh__*']);
});

test('removing every hook removes them, even when the file still holds something else', () => {
  const s = sandbox();
  s.run(['init']);
  s.put('.agentops/permissions.json', JSON.stringify({ allow: ['shell(ls:*)'] }));
  s.put('.agentops/hooks.json', JSON.stringify({ Stop: [{ command: 'old-hook' }] }));
  s.run(['apply', '--to', 'claude-code']);
  assert.match(s.read('.claude/settings.json'), /old-hook/);
  fs.rmSync(path.join(s.proj, '.agentops/hooks.json'));
  s.run(['apply', '--to', 'claude-code']);
  assert.doesNotMatch(s.read('.claude/settings.json'), /old-hook/);
  assert.match(s.read('.claude/settings.json'), /Bash\(ls:\*\)/);
});
