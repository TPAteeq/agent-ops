// Files people already have, files several agents share, and rules whose order matters.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { setYamlBlock } from '../src/yaml.js';
import { parseJsonc } from '../src/jsonc.js';

const CLI = path.resolve(import.meta.dirname, '../src/cli.js');
function box(profile = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentops-own-')));
  const home = path.join(dir, 'home');
  const proj = path.join(dir, 'proj');
  fs.mkdirSync(home); fs.mkdirSync(proj);
  const env = { ...process.env, AGENTOPS_HOME: home, AGENTOPS_STATE_DIR: path.join(dir, 'state'), NO_COLOR: '1' };
  const s = {
    dir,
    put: (rel, v) => { const f = path.join(proj, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, typeof v === 'string' ? v : JSON.stringify(v)); },
    read: (rel) => fs.readFileSync(path.join(proj, rel), 'utf8'),
    json: (rel) => parseJsonc(fs.readFileSync(path.join(proj, rel), 'utf8')),
    home: (rel) => parseJsonc(fs.readFileSync(path.join(home, rel), 'utf8')),
    set: (parts) => { for (const [k, v] of Object.entries(parts)) s.put(`.agentops/${k}.json`, v); },
    apply: (to, ...more) => spawnSync('node', [CLI, 'apply', '--to', to, ...more], { cwd: proj, env, encoding: 'utf8' }).stdout,
  };
  s.set({ agentops: { spec: '0.1', name: 'x' }, ...profile });
  return s;
}
const server = (command, ...targets) => ({ command, ...(targets.length ? { targets } : {}) });

test('YAML: a key written with a space before the colon is still that key', () => {
  const r = setYamlBlock('extensions :\n  old: {cmd: old}\n', 'extensions', { db: {} });
  assert.equal(r.text.match(/^extensions/gm).length, 1);
  assert.match(setYamlBlock('extensions:\n  db : 1\n', 'extensions', { db: {} }).clashes[0], /already exists/);
});

test('a blanket setting is never replaced by narrower rules', () => {
  const s = box({ permissions: { allow: ['shell(npm test:*)'] } });
  s.put('opencode.json', { permission: 'deny' });
  assert.match(s.apply('opencode'), /"permission" is already set to something else/);
  assert.deepEqual(s.json('opencode.json'), { permission: 'deny' });
  // One level down the same thing can be said as a map, so nothing is lost.
  s.put('opencode.json', { permission: { bash: 'ask' } });
  s.apply('opencode');
  assert.deepEqual(Object.entries(s.json('opencode.json').permission.bash), [['*', 'ask'], ['npm test *', 'allow']]);
});

test('a secret in a hook command becomes a shell variable, or the hook is skipped', () => {
  const s = box({ hooks: { PreToolUse: [{ matcher: 'shell', command: 'check ${secret:TOKEN}' }] } });
  for (const [agent, file] of [['gemini-cli', '.gemini/settings.json'], ['claude-code', '.claude/settings.json'], ['codex', '.codex/hooks.json']]) {
    s.apply(agent);
    assert.ok(s.read(file).includes('check ${TOKEN}') && !s.read(file).includes('secret:'), agent);
  }
  assert.match(s.apply('hermes', '--scope', 'user', '--profile', '.agentops'), /without a shell/);
});

test('when a tool is both allowed and denied, deny wins', () => {
  const s = box({ mcp: { servers: { db: server('x') } }, permissions: { allow: ['mcp__db__drop'], deny: ['mcp__db__drop'] } });
  s.apply('zed', '--scope', 'user', '--profile', '.agentops');
  assert.equal(s.home('.config/zed/settings.json').agent.tool_permissions.tools['mcp:db:drop'].default, 'deny');
});

test('rules keep their order when the profile changes later', () => {
  const a = box({ permissions: { allow: ['shell(git:*)'] } });
  a.put('.augment/settings.json', '{\n  // mine\n  "toolPermissions": [\n    { "toolName": "bash", "shellInputRegex": "^git tag", "permission": { "type": "deny" } } // no tags\n  ]\n}\n');
  a.apply('augment');
  a.set({ permissions: { allow: ['shell(git:*)'], deny: ['shell(git push:*)'] } });
  a.apply('augment');
  assert.deepEqual(a.json('.augment/settings.json').toolPermissions.map((r) => `${r.permission.type} ${r.shellInputRegex}`), ['deny ^git push(\\s|$)', 'deny ^git tag', 'allow ^git(\\s|$)']);
  assert.ok(a.read('.augment/settings.json').includes('// no tags') && a.read('.augment/settings.json').includes('// mine'));

  const o = box({ permissions: { deny: ['shell(git push:*)'] } });
  o.put('opencode.json', { permission: { bash: { '*': 'ask', 'git tag *': 'deny' } } });
  o.apply('opencode');
  o.set({ permissions: { allow: ['shell(git:*)'], deny: ['shell(git push:*)'] } });
  o.apply('opencode');
  assert.deepEqual(Object.keys(o.json('opencode.json').permission.bash), ['*', 'git *', 'git tag *', 'git push *']);
  assert.match(o.apply('opencode'), /Everything already matches/);
});

test('a write-only allow does not become permission to edit', () => {
  const s = box({ permissions: { allow: ['write(**)'], deny: ['write(.env)'] } });
  for (const [agent, file] of [['opencode', 'opencode.json'], ['devin', '.devin/config.json'], ['qoder', '.qoder/settings.json']]) {
    assert.match(s.apply(agent), /allow rule "write\(\*\*\)" skipped/, agent);
    assert.ok(!s.read(file).includes('**') && s.read(file).includes('.env'), `${agent} keeps the deny`);
  }
});

test('applying one agent keeps what another agent has in the same file', () => {
  const s = box({ mcp: { servers: { a: server('a', 'claude-code'), b: server('b', 'copilot-cli'), both: server('c') } } });
  s.apply('claude-code,copilot-cli');
  s.apply('claude-code');
  const { mcpServers } = s.json('.mcp.json');
  assert.deepEqual(Object.keys(mcpServers).sort(), ['a', 'b', 'both']);
  assert.deepEqual(mcpServers.both.tools, ['*'], 'and the fields only that agent needs');
  s.set({ mcp: { servers: {} } });
  s.apply('copilot-cli');
  assert.deepEqual(Object.keys(s.json('.mcp.json').mcpServers).sort(), ['a', 'both'], 'Claude Code still owns these');
  s.apply('claude-code');
  assert.deepEqual(s.json('.mcp.json').mcpServers, {});
});

test('hooks for different agents share a file, and all of them can be removed', () => {
  const pre = (command, target) => ({ matcher: 'shell', command, targets: [target] });
  const s = box({ hooks: { PreToolUse: [pre('a.sh', 'qoder'), pre('b.sh', 'qoder-cn')] } });
  s.apply('qoder,qoder-cn');
  assert.ok(s.read('.qoder/settings.json').includes('a.sh') && s.read('.qoder/settings.json').includes('b.sh'));
  s.set({ hooks: {} });
  s.apply('qoder,qoder-cn');
  assert.doesNotMatch(s.read('.qoder/settings.json'), /[ab]\.sh/);

  for (const [x, y, file] of [['vscode-copilot', 'copilot-cli', '.github/hooks/agentops.json'], ['kiro', 'kiro-cli', '.kiro/hooks/agentops.json']]) {
    const c = box({ hooks: { PreToolUse: [pre('audit.js', x), pre('guard.js', y)] } });
    c.apply(`${x},${y}`);
    assert.ok(c.read(file).includes('audit.js') && c.read(file).includes('guard.js'), file);
  }
});

test('Copilot guards also match the shell it uses on Windows', () => {
  const s = box({ hooks: { PreToolUse: [{ matcher: 'shell', command: 'node guard.js' }] } });
  s.apply('copilot-cli');
  const [h] = s.json('.github/hooks/agentops.json').hooks.preToolUse;
  assert.equal(h.powershell, 'node guard.js');
  assert.match('powershell', new RegExp(h.matcher));
});

test('records from 0.2.0 still clean up', () => {
  const s = box({ mcp: { servers: { a: server('a') } }, permissions: { allow: ['shell(ls:*)'] } });
  s.apply('claude-code');
  const state = path.join(s.dir, 'state/state.json');
  const st = JSON.parse(fs.readFileSync(state, 'utf8'));
  for (const r of Object.values(st.files)) { // the old shape: plain names and items
    delete r.v;
    for (const part of ['maps', 'lists']) for (const k of Object.keys(r[part] || {})) r[part][k] = r[part][k].map(([x]) => x);
  }
  fs.writeFileSync(state, JSON.stringify(st));
  s.set({ mcp: { servers: {} }, permissions: {} });
  s.apply('claude-code');
  assert.deepEqual(s.json('.mcp.json').mcpServers, {});
  assert.deepEqual(s.json('.claude/settings.json').permissions.allow, []);
});

test('YAML: a byte-order mark is fine, several documents are refused', () => {
  const r = setYamlBlock('\uFEFFextensions:\n  old: {cmd: old}\n', 'extensions', { db: {} });
  assert.equal(r.text.match(/extensions:/g).length, 1);
  assert.ok(r.text.startsWith('\uFEFF'));
  for (const src of ['mode: auto\n...\n', 'mode: auto\n... # end\n', 'a: 1\n---\nb: 2\n', '---\na: 1\n---\nextensions:\n  x: 1\n']) {
    const no = setYamlBlock(src, 'extensions', { db: {} });
    assert.ok(no.clashes.length && no.text === src, src);
  }
  assert.deepEqual(setYamlBlock('# c\n---\na: 1\n', 'extensions', { db: {} }).clashes, []);
});

test('two agents on one YAML file: the rules go when the second lets go', () => {
  const s = box({ permissions: { allow: ['shell(git:*)'] } });
  const at = ['--scope', 'user', '--profile', '.agentops'];
  const file = path.join(s.dir, 'home/.kiro/settings/permissions.yaml');
  s.apply('kiro,kiro-cli', ...at);
  s.set({ permissions: {} });
  s.apply('kiro', ...at);
  assert.match(fs.readFileSync(file, 'utf8'), /git/);
  s.apply('kiro-cli', ...at);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /git/);
});

test('entries the user repeats stay repeated, and odd names can be removed', () => {
  const mine = { hooks: [{ type: 'command', command: 'mine.sh' }] };
  const s = box({ hooks: { PreToolUse: [{ command: 'ours.sh' }] } });
  s.put('.claude/settings.json', { hooks: { PreToolUse: [mine, mine] } });
  s.apply('claude-code');
  assert.deepEqual(s.json('.claude/settings.json').hooks.PreToolUse.map((h) => h.hooks[0].command), ['mine.sh', 'mine.sh', 'ours.sh']);
  s.set({ hooks: {}, mcp: { servers: { constructor: server('x') } } });
  s.apply('claude-code,opencode');
  assert.deepEqual(s.json('.claude/settings.json').hooks.PreToolUse, [mine, mine]);
  s.set({ mcp: { servers: {} } });
  s.apply('opencode');
  assert.deepEqual(s.json('opencode.json').mcp, {});
});

test('an allow that reaches into a rule the agent cannot hold is left out', () => {
  const s = box({ mcp: { servers: { db: server('x') } }, permissions: { allow: ['mcp__db__*', 'mcp__db__list', 'shell(ls:*)', 'read(**)', 'read(src/**)'], ask: ['read(.env)'], deny: ['mcp__db__delete*'] } });
  const o = s.apply('opencode');
  const p = s.json('opencode.json').permission;
  assert.ok(!('db_*' in p) && p.db_list === 'allow', 'list is clear of delete*');
  assert.match(o, /allow rule "mcp__db__\*" skipped; it overlaps/);
  const k = s.apply('kimchi');
  assert.match(k, /allow rule "read\(\*\*\)" skipped; it overlaps/);
  assert.ok(s.json('.kimchi/permissions.json').allow.includes('read(src/**)'));
  s.set({ permissions: { allow: ['shell(git:*)'], deny: ['shell(git p*sh:*)'] } });
  for (const a of ['codex', 'devin', 'claude-code']) {
    const out = s.apply(a);
    if (a !== 'claude-code') assert.match(out, /allow rule "shell\(git:\*\)" skipped; it overlaps/, a);
  }
});

test('hooks keep their own names across scopes, and PowerShell gets its own variable syntax', () => {
  const s = box({ hooks: { PreToolUse: [{ matcher: 'shell', command: 'user.sh ${secret:TOKEN}' }] } });
  s.apply('pool', '--scope', 'user', '--profile', '.agentops');
  s.apply('copilot-cli');
  const [h] = s.json('.github/hooks/agentops.json').hooks.preToolUse;
  assert.deepEqual([h.bash, h.powershell], ['user.sh ${TOKEN}', 'user.sh ${env:TOKEN}']);
  s.set({ hooks: { PreToolUse: [{ matcher: 'shell', command: 'project.sh' }] } });
  s.apply('pool');
  const name = (text) => /"name":"([^"]+)"/.exec(text)[1];
  assert.notEqual(name(s.read('.poolside/settings.yaml')), name(fs.readFileSync(path.join(s.dir, 'home/.config/poolside/settings.yaml'), 'utf8')));
});

test('overlaps are seen through quotes, server patterns and native rules', () => {
  const servers = { production: server('x') };
  const s = box({ mcp: { servers }, permissions: { allow: ['shell(git push:*)', 'shell(ls:*)', 'mcp__production__*'], deny: ['shell(git "push" --force:*)', 'mcp__prod*__delete'] } });
  s.apply('codex');
  assert.match(s.read('.codex/rules/agentops.rules'), /"ls"/);
  assert.doesNotMatch(s.read('.codex/rules/agentops.rules'), /"git"/);
  assert.doesNotMatch(s.read('.codex/config.toml'), /approve/);
  s.set({ permissions: { allow: ['Exec(git)', 'Exec(ls)'], deny: ['shell(git p*sh:*)'] } });
  s.apply('devin');
  assert.deepEqual(s.json('.devin/config.json').permissions.allow, ['Exec(ls)']);
});

test('a hook the user already had twice is never removed', () => {
  const mine = { hooks: [{ type: 'command', command: 'mine.sh' }] };
  const s = box({ hooks: { PreToolUse: [{ command: 'mine.sh' }] } });
  s.put('.claude/settings.json', { hooks: { PreToolUse: [mine, mine] } });
  s.apply('claude-code');
  s.set({ hooks: {} });
  s.apply('claude-code');
  assert.deepEqual(s.json('.claude/settings.json').hooks.PreToolUse, [mine, mine]);
});

test('spacing in a rule does not hide an overlap', () => {
  for (const [allow, deny] of [['shell( git:*)', 'shell( git "push" --force:*)'], ['shell(git  push:*)', 'shell(git push "x":*)']]) {
    const s = box({ permissions: { allow: [allow, 'shell( ls:*)'], deny: [deny] } });
    s.apply('codex');
    assert.doesNotMatch(s.read('.codex/rules/agentops.rules'), /"git"/, allow);
    assert.match(s.read('.codex/rules/agentops.rules'), /\["ls"\]/);
  }
});

test('a rule the user has twice does not pile up', () => {
  const r = { toolName: 'bash', shellInputRegex: '^git(\\s|$)', permission: { type: 'allow' } };
  const s = box({ permissions: { allow: ['shell(git:*)'] } });
  s.put('.augment/settings.json', { toolPermissions: [r, r] });
  for (let i = 0; i < 3; i++) s.apply('augment');
  assert.deepEqual(s.json('.augment/settings.json').toolPermissions, [r, r]);
});

test('a deny the user has twice still comes before a broader ask', () => {
  const deny = { toolName: 'bash', shellInputRegex: '^git push(\\s|$)', permission: { type: 'deny' } };
  const s = box({ permissions: { ask: ['shell(git:*)'], deny: ['shell(git push:*)'] } });
  s.put('.augment/settings.json', { toolPermissions: [deny, deny] });
  s.apply('augment');
  assert.deepEqual(s.json('.augment/settings.json').toolPermissions.map((x) => x.permission.type), ['deny', 'deny', 'ask-user']);
  assert.match(s.apply('augment'), /Everything already matches/);
  s.set({ permissions: {} });
  s.apply('augment');
  assert.deepEqual(s.json('.augment/settings.json').toolPermissions, [deny, deny]);
});

test('an escaped space at the end of a denied command is kept', () => {
  const s = box({ permissions: { allow: ['shell(rm:*)'], deny: ['shell(rm secret\\ )'] } });
  s.apply('augment');
  const rules = s.json('.augment/settings.json').toolPermissions;
  const first = rules.find((r) => new RegExp(r.shellInputRegex).test('rm secret\\ '));
  assert.equal(first.permission.type, 'deny');
});

test('comments stay when a repeated rule moves', () => {
  const rule = (x, type) => JSON.stringify({ toolName: 'bash', shellInputRegex: `^git ${x}(\\s|$)`, permission: { type } });
  const s = box({ permissions: { deny: ['shell(git push:*)'] } });
  s.put('.augment/settings.json', `{\n  "toolPermissions": [\n    ${rule('push', 'deny')},\n    ${rule('tag', 'deny')}, // releases are CI-only\n    ${rule('push', 'deny')}\n  ]\n}\n`);
  s.apply('augment');
  assert.match(s.read('.augment/settings.json'), /\^git tag.*\/\/ releases are CI-only/);
});
