// OpenAI Codex CLI: AGENTS.md, skills, and MCP servers in config.toml.
import path from 'node:path';
import { pureRef, refsIn } from '../secrets.js';
import { skillOps, sharedSkillsDir, servers } from './common.js';
import { tomlKey, tomlValue } from '../toml.js';

export const id = 'codex';
export const label = 'Codex';

function paths(ctx) {
  const base = ctx.scope === 'user' ? path.join(ctx.home, '.codex') : path.join(ctx.root, '.codex');
  return {
    rulesFile: ctx.scope === 'user' ? path.join(base, 'AGENTS.md') : path.join(ctx.root, 'AGENTS.md'),
    skills: sharedSkillsDir(ctx),
    config: path.join(base, 'config.toml'),
  };
}

export function plan(profile, ctx) {
  const p = paths(ctx);
  const ops = [];
  const warn = (m) => ctx.warnings.push(`${label}: ${m}`);

  if (profile.rules != null) ops.push({ kind: 'file', target: id, path: p.rulesFile, content: profile.rules });
  if (profile.scopedRules.length) warn(`${profile.scopedRules.length} scoped rule(s) skipped; Codex reads AGENTS.md only (put a nested AGENTS.md in the folder instead)`);
  ops.push(...skillOps(profile, p.skills, id));

  const blocks = [];
  const tables = [];
  for (const [name, s] of servers(profile, id)) {
    const table = `mcp_servers.${tomlKey(name)}`;
    const lines = [`[${table}]`];
    let unsupported = null;
    const lit = (v) => (ctx.materialize ? v.replace(/\$\{(?:secret|env):([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, n) => ctx.resolve(n)) : v);
    if (s.command) {
      lines.push(`command = ${tomlValue(s.command)}`);
      if (s.args?.length) {
        if (refsIn(s.args).size && !ctx.materialize) unsupported = 'has a secret inside args, which Codex does not expand';
        lines.push(`args = ${tomlValue(s.args.map(lit))}`);
      }
      const env = {};
      const passThrough = [];
      for (const [k, v] of Object.entries(s.env || {})) {
        const ref = pureRef(v);
        if (ref && ref === k && !ctx.materialize) passThrough.push(k);          // Codex copies it from your shell
        else if (refsIn(v).size && !ctx.materialize) unsupported = `needs ${[...refsIn(v)].join(', ')} as env ${k}, and Codex can only pass variables through under their own name`;
        else env[k] = lit(v);
      }
      if (Object.keys(env).length) lines.push(`env = ${tomlValue(env)}`);
      if (passThrough.length) lines.push(`env_vars = ${tomlValue(passThrough)}`);
    }
    if (s.url) {
      if (s.transport === 'sse') warn(`server "${name}" is SSE; Codex speaks streamable HTTP, so it may not connect`);
      lines.push(`url = ${tomlValue(s.url)}`);
      const plain = {};
      const fromEnv = {};
      for (const [k, v] of Object.entries(s.headers || {})) {
        const bearer = /^Bearer \$\{(?:secret|env):([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(v);
        if (bearer && k.toLowerCase() === 'authorization' && !ctx.materialize) lines.push(`bearer_token_env_var = ${tomlValue(bearer[1])}`);
        else if (pureRef(v) && !ctx.materialize) fromEnv[k] = pureRef(v);
        else if (refsIn(v).size && !ctx.materialize) unsupported = `header ${k} mixes text and a secret`;
        else plain[k] = lit(v);
      }
      if (Object.keys(plain).length) lines.push(`http_headers = ${tomlValue(plain)}`);
      if (Object.keys(fromEnv).length) lines.push(`env_http_headers = ${tomlValue(fromEnv)}`);
    }
    if (s.disabled) lines.push('enabled = false');
    if (unsupported) { warn(`server "${name}" skipped: it ${unsupported}. Re-run with --materialize to write the value`); continue; }
    blocks.push(lines.join('\n'));
    tables.push(table);
  }
  if (ctx.materialize && blocks.length) warn(`--materialize writes secret values into ${p.config}; keep that file out of git`);
  ops.push({ kind: 'toml-block', target: id, path: p.config, block: blocks.join('\n\n'), tables });

  if (blocks.length && ctx.scope === 'project') ctx.notes.push('Codex: reads .codex/config.toml only in folders you trust; run codex here once and accept, or the MCP servers will not show up');
  if (Object.keys(profile.hooks).length) warn('hooks are not converted yet');
  if (Object.keys(profile.permissions).length) warn('permissions are not converted yet; Codex will ask before it calls MCP tools');
  return ops;
}
