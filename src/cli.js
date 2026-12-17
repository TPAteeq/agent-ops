#!/usr/bin/env node
import path from 'node:path';
import { spawn } from 'node:child_process';
import { HOME, exists, readText, writeText } from './fsutil.js';
import { loadProfile, validate, referencedSecrets, writeProfile, SPEC_VERSION } from './profile.js';
import { resolveSecret } from './secrets.js';
import { loadState, saveState } from './state.js';
import { plan as makePlan, applyChanges } from './engine.js';
import { ADAPTERS, agentId, skillDirsOf, sharedSkills } from './registry.js';
import { chooseSkillDirs } from './adapters/common.js';

const HELP = `agentops - one portable profile for every coding agent

Usage:
  agentops init                      create an empty profile
  agentops import --from <agent>     build a profile from an agent you already use
  agentops plan  [--to a,b]          show what apply would change
  agentops apply [--to a,b]          write the profile into each agent's config
  agentops check                     validate the profile and test every secret
  agentops run -- <command...>       start a command with the profile's secrets in its env
  agentops targets                   list supported agents

Options:
  --scope project|user   project: this repo (default). user: your home-directory config
  --profile <dir>        profile folder (default: ./.agentops, or ~/.agentops with --scope user)
  --root <dir>           project folder (default: current folder)
  --to <a,b>             agents to write (default: the profile's "targets")
  --materialize          write real secret values into gitignored local config, for
                         agents that cannot read \${VAR} references
  --force                overwrite files and entries agentops did not write
  --overwrite            (import) replace files already in the profile

${Object.keys(ADAPTERS).length} agents: run "agentops targets" for the list.
Spec ${SPEC_VERSION}: see SPEC.md`;

function parseArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { opts.rest = argv.slice(i + 1); break; }
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=');
      if (v !== undefined) opts[k] = v;
      else if (['scope', 'profile', 'root', 'to', 'from'].includes(k)) opts[k] = argv[++i];
      else opts[k] = true;
    } else opts._.push(a);
  }
  return opts;
}

function context(opts) {
  const scope = opts.scope || 'project';
  if (!['project', 'user'].includes(scope)) throw new Error('--scope must be project or user');
  const root = path.resolve(opts.root || process.cwd());
  const home = HOME();
  const profileDir = path.resolve(opts.profile || (scope === 'user' ? path.join(home, '.agentops') : path.join(root, '.agentops')));
  const ctx = { scope, root, home, profileDir };
  ctx.skillDirs = (id) => skillDirsOf(id, ctx);
  return ctx;
}

const c = process.stdout.isTTY && !process.env.NO_COLOR
  ? { dim: (s) => `\x1b[2m${s}\x1b[0m`, bold: (s) => `\x1b[1m${s}\x1b[0m`, red: (s) => `\x1b[31m${s}\x1b[0m`, green: (s) => `\x1b[32m${s}\x1b[0m`, yellow: (s) => `\x1b[33m${s}\x1b[0m` }
  : { dim: (s) => s, bold: (s) => s, red: (s) => s, green: (s) => s, yellow: (s) => s };

const rel = (p, ctx) => {
  if (p.startsWith(ctx.root + path.sep)) return path.relative(ctx.root, p);
  if (p.startsWith(ctx.home + path.sep)) return '~/' + path.relative(ctx.home, p);
  return p;
};

function cmdInit(opts) {
  const ctx = context(opts);
  if (exists(path.join(ctx.profileDir, 'agentops.json'))) throw new Error(`a profile already exists at ${ctx.profileDir}`);
  const written = writeProfile(ctx.profileDir, {
    rules: '# Agent rules\n\nInstructions every agent should follow in this project.\n',
    mcp: { servers: {} }, secrets: {},
  });
  console.log(`Created profile in ${ctx.profileDir}:`);
  for (const w of written) console.log(`  ${w.rel}`);
  console.log(`\nNext: agentops import --from claude-code   (or edit the files, then: agentops plan)`);
}

function cmdImport(opts) {
  const ctx = context(opts);
  if (!opts.from) throw new Error('say which agent to import: agentops import --from claude-code');
  const adapter = ADAPTERS[agentId(opts.from)];
  if (!adapter.importFrom) throw new Error(`importing from ${adapter.label} is not supported yet`);
  const report = { secrets: new Set(), notes: [] };
  const got = adapter.importFrom(ctx, report);
  const secrets = {};
  for (const n of [...report.secrets].sort()) secrets[n] = { from: 'env', description: `found while importing from ${adapter.label}` };
  const written = writeProfile(ctx.profileDir, {
    manifest: { name: path.basename(ctx.scope === 'user' ? 'my-agents' : ctx.root) },
    ...got, secrets,
  }, { overwrite: !!opts.overwrite });

  console.log(c.bold(`Imported ${adapter.label} (${ctx.scope}) into ${ctx.profileDir}`));
  console.log(`  rules: ${got.rules != null ? 'yes' : 'none'}   scoped rules: ${got.scopedRules.length}   skills: ${got.skills.length}   MCP servers: ${Object.keys(got.mcp.servers).length}   hook events: ${Object.keys(got.hooks).length}`);
  const skipped = written.filter((w) => w.skipped);
  if (skipped.length) console.log(c.yellow(`  ${skipped.length} file(s) already in the profile were kept (use --overwrite to replace)`));
  if (report.secrets.size) {
    console.log(c.bold(`\n${report.secrets.size} secret(s) were taken out and replaced with references:`));
    for (const n of report.secrets) console.log(`  \${secret:${n}}`);
    console.log(c.dim('  The values were not written anywhere. Say where each one lives in secrets.json'));
    console.log(c.dim('  (env, op = 1Password, keychain, file, command, aws-sm), then run: agentops check'));
  }
  for (const n of report.notes) console.log(c.yellow(`  note: ${n}`));
}

function targetsFor(profile, opts) {
  const list = opts.to ? opts.to.split(',') : (profile.manifest.targets || ['claude-code', 'devin', 'cursor', 'codex']);
  return [...new Set(list.map((t) => agentId(t.trim())))];
}

function buildPlan(opts) {
  const ctx = context(opts);
  const profile = loadProfile(ctx.profileDir);
  const errs = validate(profile);
  if (errs.length) throw new Error(`profile has problems:\n  ${errs.join('\n  ')}`);
  const targets = targetsFor(profile, opts);
  const resolved = {};
  const runCtx = {
    ...ctx, targets, warnings: [], notes: [], secretFiles: new Set(), materialize: !!opts.materialize,
    resolve: (n) => {
      if (!(n in resolved)) {
        const r = resolveSecret(n, profile.secrets);
        if (!r.ok) throw new Error(`--materialize: secret ${n}: ${r.error}`);
        resolved[n] = r.value;
      }
      return resolved[n];
    },
  };
  runCtx.skillHome = chooseSkillDirs(targets.map((id) => ({ id, dirs: ctx.skillDirs(id) })), sharedSkills(ctx));
  const ops = targets.flatMap((t) => ADAPTERS[t].plan(profile, runCtx));
  const state = loadState();
  const result = makePlan(ops, state, {
    force: !!opts.force, targets, owner: ctx.scope === 'user' ? 'user' : ctx.root, root: ctx.scope === 'user' ? null : ctx.root,
  });
  runCtx.warnings.push(...result.notes);
  return { ctx, runCtx, targets, ...result };
}

function printPlan({ ctx, runCtx, targets, changes, conflicts }) {
  console.log(c.bold(`agentops: ${targets.join(', ')} (${ctx.scope})`));
  if (!changes.length && !conflicts.length) console.log(c.green('  Everything already matches the profile.'));
  for (const ch of changes) {
    const mark = { create: c.green('+'), update: c.yellow('~'), delete: c.red('-') }[ch.action];
    console.log(`  ${mark} ${rel(ch.path, ctx)}`);
    for (const d of ch.detail || []) console.log(c.dim(`      ${d}`));
  }
  for (const x of conflicts) console.log(c.red(`  ! ${rel(x.path, ctx)}: ${x.reason}`));
  for (const n of runCtx.notes) console.log(c.dim(`  note: ${n}`));
  for (const w of runCtx.warnings) console.log(c.yellow(`  warning: ${w}`));
  if (conflicts.length) console.log(c.dim('\n  Conflicting items are skipped. Remove them by hand or re-run with --force to overwrite.'));
}

// Files that hold real secret values after --materialize must never be committed.
function ignoreMaterialized({ ctx, runCtx, changes }) {
  const risky = ['.devin/mcp_config.local.json', '.codex/config.toml']
    .filter((f) => changes.some((ch) => ch.path === path.join(ctx.root, f)) || exists(path.join(ctx.root, f)));
  for (const f of runCtx.secretFiles) if (f.startsWith(ctx.root + path.sep)) risky.push(path.relative(ctx.root, f));
  if (!risky.length) return;
  const gi = path.join(ctx.root, '.gitignore');
  const cur = readText(gi) || '';
  const add = risky.filter((f) => !cur.split(/\r?\n/).includes(f));
  if (!add.length) return;
  writeText(gi, `${cur}${cur && !cur.endsWith('\n') ? '\n' : ''}${add.join('\n')}\n`);
  console.log(c.dim(`  added to .gitignore: ${add.join(', ')}`));
}

function cmdPlan(opts) { printPlan(buildPlan(opts)); }

function cmdApply(opts) {
  const result = buildPlan(opts);
  printPlan(result);
  applyChanges(result.changes);
  saveState(result.newState);
  if (opts.materialize && result.ctx.scope === 'project') ignoreMaterialized(result);
  if (result.changes.length) console.log(c.green(`\nApplied ${result.changes.length} change(s).`));
  if (result.conflicts.length) process.exitCode = 2;
}

function cmdCheck(opts) {
  const ctx = context(opts);
  const profile = loadProfile(ctx.profileDir);
  const errs = validate(profile);
  console.log(c.bold(`Profile ${ctx.profileDir}`));
  console.log(`  ${profile.skills.length} skills, ${Object.keys(profile.mcp.servers || {}).length} MCP servers, ${profile.scopedRules.length} scoped rules`);
  for (const e of errs) console.log(c.red(`  ✗ ${e}`));
  const refs = referencedSecrets(profile);
  if (refs.length) console.log(c.bold('\nSecrets (values are never shown)'));
  let missing = 0;
  for (const { name } of refs) {
    const r = resolveSecret(name, profile.secrets);
    const src = profile.secrets[name]?.from || 'env';
    if (r.ok) console.log(`  ${c.green('✓')} ${name} ${c.dim(`(${src})`)}`);
    else { missing++; console.log(`  ${c.red('✗')} ${name} ${c.dim(`(${src})`)}: ${r.error}`); }
  }
  const unused = Object.keys(profile.secrets).filter((n) => !refs.some((r) => r.name === n));
  for (const n of unused) console.log(c.dim(`  - ${n} is declared but nothing uses it`));
  if (errs.length || missing) process.exitCode = 1;
}

function cmdRun(opts) {
  if (!opts.rest?.length) throw new Error('usage: agentops run -- <command...>');
  const ctx = context(opts);
  const profile = loadProfile(ctx.profileDir);
  const env = { ...process.env };
  const failed = [];
  for (const { name } of referencedSecrets(profile)) {
    const r = resolveSecret(name, profile.secrets);
    if (r.ok) env[name] = r.value; else failed.push(`${name}: ${r.error}`);
  }
  if (failed.length) console.error(c.yellow(`agentops: ${failed.length} secret(s) unavailable:\n  ${failed.join('\n  ')}`));
  env.AGENTOPS_PROFILE = ctx.profileDir;
  const child = spawn(opts.rest[0], opts.rest.slice(1), { stdio: 'inherit', env });
  child.on('exit', (code, sig) => { process.exitCode = sig ? 1 : code; });
  child.on('error', (e) => { console.error(`agentops: ${e.message}`); process.exitCode = 127; });
}

function cmdTargets() {
  const built = { 'claude-code': 'all', devin: 'all', cursor: 'allow only', codex: 'shell, MCP' };
  const rows = [['agent', 'name', 'rules', 'file rules', 'skills', 'MCP', 'hooks', 'permissions']];
  const yes = (v) => (v ? 'yes' : '-');
  for (const a of Object.values(ADAPTERS)) {
    if (built[a.id]) { rows.push([a.id, a.label, 'yes', a.id === 'codex' ? '-' : 'yes', 'yes', 'yes', 'yes', built[a.id]]); continue; }
    const any = (k) => [a.spec.project, a.spec.user].some((w) => w?.[k]?.length !== 0 && w?.[k]);
    const only = (k) => (any(k) ? (!a.spec.project?.[k] ? 'home only' : 'yes') : '-');
    const kinds = (a.spec.project?.permissions || a.spec.user?.permissions)?.kinds;
    rows.push([a.id, a.label, only('rules'), only('ruleDir'), only('skills'), only('mcp'), only('hooks'), kinds ? (kinds.length === 1 ? 'allow only' : yes(true)) : '-']);
  }
  const w = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  for (const r of rows) console.log('  ' + r.map((v, i) => v.padEnd(w[i])).join('  ').trimEnd());
  console.log(c.dim(`\n${rows.length - 1} agents`));
}

const COMMANDS = { init: cmdInit, import: cmdImport, plan: cmdPlan, apply: cmdApply, check: cmdCheck, run: cmdRun, targets: cmdTargets };

try {
  const opts = parseArgs(process.argv.slice(2));
  const name = opts._[0];
  if (!name || opts.help || name === 'help') console.log(HELP);
  else if (!COMMANDS[name]) throw new Error(`unknown command "${name}". Run: agentops help`);
  else COMMANDS[name](opts);
} catch (e) {
  console.error(c.red(`agentops: ${e.message}`));
  process.exitCode = 1;
}
