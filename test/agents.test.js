// Runs every agent through the same setup, in both scopes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ADAPTERS, UNSUPPORTED, agentId, skillDirsOf, sharedSkills } from '../src/registry.js';
import { AGENTS } from '../src/agents/index.js';
import { loadProfile } from '../src/profile.js';
import { plan, applyChanges } from '../src/engine.js';
import { parseJsonc } from '../src/jsonc.js';
import { render } from '../scripts/docs.mjs';
import { chooseSkillDirs } from '../src/adapters/common.js';

const SECRET = 'real-secret-value';

function setup() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentops-all-')));
  const root = path.join(dir, 'proj');
  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(home, '.lmstudio'), { recursive: true });
  const put = (rel, text) => { const f = path.join(root, '.agentops', rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, typeof text === 'string' ? text : JSON.stringify(text)); };
  put('agentops.json', { spec: '0.1', name: 'x' });
  put('AGENTS.md', '# Rules\nRun the tests.\n');
  put('rules/always.md', '---\ndescription: Always\napply: always\n---\nBe brief\n');
  put('rules/sql.md', '---\ndescription: SQL\nglobs: "**/*.sql, db/*.{ts,js}"\n---\nUse CTEs\n');
  put('skills/one/SKILL.md', '---\nname: one\ndescription: A skill\n---\nSteps\n');
  put('mcp.json', { servers: {
    local: { command: 'npx', args: ['-y', 'a b'], env: { TOKEN: '${secret:TOKEN}', LOG: 'info' } },
    web: { url: 'https://example.com/mcp', headers: { Authorization: 'Bearer ${secret:TOKEN}' } },
    plain: { command: 'plain-server' },
    off: { command: 'never', disabled: true },
  } });
  put('hooks.json', { PreToolUse: [{ matcher: 'shell|edit', command: 'guard.sh', timeout: 10 }], Stop: [{ command: 'done.sh' }] });
  put('permissions.json', { allow: ['shell(npm test:*)', 'shell(git:*)', 'mcp__web__list'], ask: ['shell(git push:*)'], deny: ['shell(rm -rf:*)', 'mcp__web__delete'] });
  return { root, home, profile: loadProfile(path.join(root, '.agentops')) };
}

function run({ root, home, profile }, targets, scope, state, extra = {}) {
  const ctx = { scope, root, home, targets, warnings: [], notes: [], secretFiles: new Set(), materialize: false, resolve: () => SECRET, ...extra };
  ctx.skillDirs = (id) => skillDirsOf(id, ctx);
  ctx.skillHome = chooseSkillDirs(targets.map((id) => ({ id, dirs: ctx.skillDirs(id) })), sharedSkills(ctx));
  const ops = targets.flatMap((t) => ADAPTERS[t].plan(profile, ctx));
  const r = plan(ops, state, { targets, owner: scope === 'user' ? 'user' : root, root: scope === 'user' ? null : root });
  applyChanges(r.changes);
  return { ...r, ctx, ops };
}

const files = (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
  .map((e) => path.join(e.parentPath, e.name)).filter((f) => !f.includes(`${path.sep}.agentops${path.sep}`));

for (const scope of ['project', 'user']) {
  test(`every agent: ${scope} files are well formed, stable, and removable`, () => {
    for (const id of Object.keys(ADAPTERS)) {
      if (ADAPTERS[id].spec && !ADAPTERS[id].spec[scope]) continue;
      const s = setup();
      const base = scope === 'user' ? s.home : s.root;
      const one = run(s, [id], scope, { files: {} });
      assert.deepEqual(one.conflicts, [], `${id}: no conflicts in an empty folder`);
      const written = files(base);
      assert.ok(written.length, `${id}: wrote something`);
      for (const f of written) {
        const text = fs.readFileSync(f, 'utf8');
        assert.ok(!text.includes('${secret:'), `${id}: ${f} still holds a profile reference`);
        assert.ok(!text.includes(SECRET), `${id}: ${f} holds a secret value`);
        assert.ok(!/undefined|\[object Object\]/.test(text), `${id}: ${f}\n${text}`);
        if (/\.jsonc?$/.test(f)) parseJsonc(text);
      }
      for (const c of one.changes) assert.ok(c.path.startsWith(base + path.sep), `${id}: ${c.path} is outside ${scope} scope`);
      const two = run(s, [id], scope, one.newState);
      assert.deepEqual(two.changes.map((c) => c.path), [], `${id}: a second apply changes nothing`);
      assert.deepEqual(two.conflicts, [], id);
      // An empty profile takes back every entry.
      const bare = { ...s, profile: { ...s.profile, rules: null, scopedRules: [], skills: [], mcp: { servers: {} }, hooks: {}, permissions: {} } };
      run(bare, [id], scope, two.newState);
      for (const f of files(base)) {
        const text = fs.readFileSync(f, 'utf8');
        assert.ok(!/guard\.sh|plain-server|Run the tests|npm\W+test/.test(text), `${id}: ${f} was not cleaned up\n${text}`);
      }
    }
  });

  test(`every agent: --materialize writes secrets only where it must (${scope})`, () => {
    for (const id of Object.keys(ADAPTERS)) {
      if (!ADAPTERS[id].spec?.[scope]) continue;
      const s = setup();
      const r = run(s, [id], scope, { files: {} }, { materialize: true });
      const holding = files(scope === 'user' ? s.home : s.root).filter((f) => fs.readFileSync(f, 'utf8').includes(SECRET));
      if (scope === 'project') for (const f of holding) assert.ok(r.ctx.secretFiles.has(f), `${id}: ${f} must be added to .gitignore`);
    }
  });
}

test('all agents together: no conflicts, stable, and no agent sees a skill twice', () => {
  const s = setup();
  const ids = Object.keys(ADAPTERS).filter((id) => !ADAPTERS[id].spec || ADAPTERS[id].spec.project);
  const one = run(s, ids, 'project', { files: {} });
  assert.deepEqual(one.conflicts, []);
  assert.deepEqual(run(s, ids, 'project', one.newState).changes.map((c) => c.path), []);
  // Claude Code and the agents that read only their own folder make some copies unavoidable.
  const shared = ids.filter((id) => skillDirsOf(id, { scope: 'project', root: s.root, home: s.home }).includes(path.join(s.root, '.agents/skills')));
  const only = run(setup(), shared, 'project', { files: {} });
  const dirs = new Set(only.changes.filter((c) => c.path.endsWith('SKILL.md')).map((c) => path.dirname(path.dirname(c.path))));
  assert.equal(dirs.size, 1, 'agents that can share a folder use one copy');
});

test('an allow rule is never written when its ask or deny rule cannot be', () => {
  for (const id of Object.keys(ADAPTERS)) {
    for (const scope of ['project', 'user']) {
      const q = ADAPTERS[id].spec?.[scope]?.permissions;
      if (!q) continue;
      const r = run(setup(), [id], scope, { files: {} });
      const skipped = r.ctx.warnings.some((w) => w.includes('"shell(git:*)" skipped'));
      if (!q.kinds.includes('ask')) assert.ok(skipped, `${id} (${scope}): "git" would also allow "git push"`);
    }
  }
});

test('what was written can be imported back', () => {
  const wrong = [];
  const check = (f) => { try { f(); } catch (e) { wrong.push(e.message); } };
  for (const scope of ['project', 'user']) {
    for (const [id, a] of Object.entries(ADAPTERS)) {
      const where = a.spec?.[scope];
      if (!where?.mcp || ['yaml', 'toml'].includes(where.mcp.format)) continue;
      const s = setup();
      // No secrets here: some agents move those into a field of their own.
      s.profile.mcp = { servers: { local: { command: 'npx', args: ['-y', 'pkg'], env: { LOG: 'info' } }, web: { url: 'https://example.com/mcp', headers: { 'X-Team': 'a' } }, old: { url: 'https://example.com/sse', transport: 'sse' } } };
      const r = run(s, [id], scope, { files: {} });
      const ctx = { scope, root: s.root, home: s.home };
      ctx.skillDirs = (x) => skillDirsOf(x, ctx);
      const report = { secrets: new Set(), notes: [] };
      const got = a.importFrom(ctx, report);
      for (const [name, server] of Object.entries(s.profile.mcp.servers)) {
        if (r.ctx.warnings.some((w) => w.includes(`server "${name}" skipped`))) continue;
        // Agents with one shape for both kinds of URL cannot tell them apart again.
        const want = { ...server };
        if (want.transport && !got.mcp.servers[name]?.transport) delete want.transport;
        if (where.mcp.finish) { check(() => assert.ok(got.mcp.servers[name], `${id}: ${name}`)); continue; }
        check(() => assert.deepEqual(got.mcp.servers[name], want, `${id} (${scope}): ${name} came back as ${JSON.stringify(got.mcp.servers[name])}`));
      }
      if (where.rules && s.profile.rules) check(() => assert.equal(got.rules?.trim(), s.profile.rules.trim(), `${id} (${scope}): rules`));
      if (where.skills?.length) check(() => assert.ok(got.skills.some((x) => x.name === 'one'), `${id} (${scope}): skills`));
      if (where.ruleDir?.front) {
        const sql = got.scopedRules.find((x) => x.name === 'sql');
        if (sql) check(() => assert.match(sql.text, /\*\*\/\*\.sql/, `${id} (${scope}): the file pattern survives`));
      }
    }
  }
  assert.deepEqual(wrong, []);
});

test('docs/AGENTS.md matches the code', () => {
  assert.equal(fs.readFileSync(path.resolve(import.meta.dirname, '../docs/AGENTS.md'), 'utf8'), render(), 'run: npm run docs');
  const n = Object.keys(ADAPTERS).length;
  for (const f of ['../README.md', '../package.json']) {
    const counts = fs.readFileSync(path.resolve(import.meta.dirname, f), 'utf8').match(/\d+ agents/g);
    assert.deepEqual([...new Set(counts)], [`${n} agents`], f);
  }
});

test('ids and aliases are unique, and each entry explains its gaps', () => {
  const seen = new Set(Object.keys(ADAPTERS));
  for (const a of AGENTS) {
    for (const alias of a.aliases || []) { assert.ok(!seen.has(alias), `alias ${alias} is used twice`); seen.add(alias); assert.equal(agentId(alias), a.id); }
    assert.match(a.docs || '', /^https:\/\//, `${a.id} needs a docs link`);
    for (const k of Object.keys(a)) assert.ok(['id', 'label', 'aliases', 'docs', 'ref', 'refIn', 'note', 'project', 'user', 'readsClaudeHooks', 'readsRulesOf', 'skills', 'moreSkills'].includes(k), `${a.id}: unknown field ${k}`);
  }
  for (const name of Object.keys(UNSUPPORTED)) { assert.ok(!seen.has(name), name); assert.throws(() => agentId(name), /is not supported/); }
  assert.throws(() => agentId('gemni'), /unknown agent/);
});
