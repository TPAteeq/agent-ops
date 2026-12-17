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
  assert.equal(JSON.parse(s.read('.devin/hooks.v1.json')).PreToolUse[0].matcher, 'exec');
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
  assert.ok(fs.existsSync(path.join(s.home, '.devin/global_rules.md')));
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
