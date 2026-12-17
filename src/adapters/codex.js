// OpenAI Codex CLI: AGENTS.md, skills, MCP servers and their approvals in config.toml,
// hooks.json, and command rules in rules/agentops.rules.
import path from 'node:path';
import { pureRef, refsIn } from '../secrets.js';
import { nestedHooks, reachesInto, shellRule, mcpRule, skillOpsFor, servers } from './common.js';
import { tomlKey, tomlValue } from '../toml.js';

export const id = 'codex';
export const label = 'Codex';
export const skillDirs = { project: ['.agents/skills'], user: ['~/.agents/skills'] };

function paths(ctx) {
  const base = ctx.scope === 'user' ? path.join(ctx.home, '.codex') : path.join(ctx.root, '.codex');
  return {
    rulesFile: ctx.scope === 'user' ? path.join(base, 'AGENTS.md') : path.join(ctx.root, 'AGENTS.md'),
    config: path.join(base, 'config.toml'),
    hooks: path.join(base, 'hooks.json'),
    commandRules: path.join(base, 'rules', 'agentops.rules'),
  };
}

const EVENTS = ['SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'PostToolUse',
  'PreCompact', 'PostCompact', 'Stop', 'SubagentStart', 'SubagentStop'];

function hookOps(profile, file, warn) {
  const ops = [];
  for (const [event, list] of Object.entries(nestedHooks(profile.hooks, id, profile.dir, warn))) {
    if (!EVENTS.includes(event)) { warn(`${list.length} ${event} hook(s) skipped; Codex has no such event`); continue; }
    const items = list.filter((e) => e.hooks[0].type === 'command');
    if (items.length < list.length) warn(`${list.length - items.length} ${event} hook(s) skipped; Codex runs command hooks only`);
    if (items.length) ops.push({ kind: 'json-list', target: id, path: file, keyPath: ['hooks', event], items });
  }
  return ops;
}

const ODD = /["'\\$`;&|<>(){}]/; // Codex compares plain words only
const DECISION = { allow: 'allow', ask: 'prompt', deny: 'forbidden' };

/** Splits the profile's permissions into command rules and per-server MCP settings. */
function permissions(profile, names, warn) {
  const rules = [];
  const mcp = Object.fromEntries(names.map((n) => [n, { tools: {} }]));
  // allow first, so ask and then deny overwrite it: the strictest rule wins, as in the profile
  const holds = (rule) => {
    const sh = shellRule(rule);
    const tool = mcpRule(rule, names);
    return sh ? !ODD.test(sh.prefix) : !!tool && (tool.server === '*' || !tool.server.includes('*')) && (tool.tool === '*' || !tool.tool.includes('*'));
  };
  const tooWide = reachesInto(['ask', 'deny'].flatMap((k) => (profile.permissions[k] || []).filter((x) => !holds(x))), names);
  for (const kind of ['allow', 'ask', 'deny']) {
    for (const rule of profile.permissions[kind] || []) {
      const skip = (why) => warn(`${kind} rule "${rule}" skipped; ${why}`);
      if (kind === 'allow' && tooWide(rule)) { skip('it overlaps an ask or deny rule that Codex cannot hold'); continue; }
      const sh = shellRule(rule);
      const tool = mcpRule(rule, names);
      if (sh) {
        // Codex compares whole words, always as a prefix.
        if (sh.exact && kind === 'allow') skip('Codex would also allow longer commands that start with it');
        else if (ODD.test(sh.prefix)) skip('Codex matches plain words only');
        else rules.push(`prefix_rule(pattern = ${JSON.stringify(sh.prefix.trim().split(/\s+/))}, decision = "${DECISION[kind]}")`);
      } else if (tool) {
        const on = tool.server === '*' ? names : names.filter((n) => n === tool.server);
        if (!on.length) skip('its server is not in this profile');
        else if (tool.tool !== '*' && tool.tool.includes('*')) skip('Codex needs whole MCP tool names');
        else for (const n of on) {
          if (tool.tool === '*') { mcp[n].all = kind; if (kind !== 'allow') for (const t of Object.keys(mcp[n].tools)) delete mcp[n].tools[t]; }
          else if (mcp[n].all !== 'deny' && !(kind === 'ask' && mcp[n].all === 'ask')) mcp[n].tools[tool.tool] = kind;
        }
      } else if (/^shell\b/.test(rule)) skip('Codex needs a command to match, without wildcards inside it');
      else skip('Codex limits files through its sandbox settings, which agent-ops does not change');
    }
  }
  return { rules, mcp };
}

function mcpApproval({ all, tools }) {
  const lines = [];
  const mode = { allow: 'approve', ask: 'prompt' };
  if (mode[all]) lines.push(`default_tools_approval_mode = ${tomlValue(mode[all])}`);
  const denied = Object.keys(tools).filter((t) => tools[t] === 'deny');
  if (denied.length) lines.push(`disabled_tools = ${tomlValue(denied)}`);
  const rest = Object.entries(tools).filter(([, k]) => mode[k]).map(([t, k]) => [t, { approval_mode: mode[k] }]);
  if (rest.length) lines.push(`tools = ${tomlValue(Object.fromEntries(rest))}`);
  return lines;
}

export function plan(profile, ctx) {
  const p = paths(ctx);
  const ops = [];
  const warn = (m) => ctx.warnings.push(`${label}: ${m}`);

  if (profile.rules != null) ops.push({ kind: 'file', target: id, path: p.rulesFile, content: profile.rules });
  if (profile.scopedRules.length) warn(`${profile.scopedRules.length} scoped rule(s) skipped; Codex reads AGENTS.md only (put a nested AGENTS.md in the folder instead)`);
  ops.push(...skillOpsFor(profile, ctx, { id, label }));

  const perms = permissions(profile, servers(profile, id).map(([n]) => n), warn);
  if (perms.rules.length) {
    const text = `# Written by agentops from permissions.json. Edit the profile, not this file.\n${[...new Set(perms.rules)].join('\n')}\n`;
    ops.push({ kind: 'file', target: id, path: p.commandRules, content: text });
  }
  const hooks = hookOps(profile, p.hooks, warn);
  if (hooks.length) ctx.notes.push('Codex: new or changed hooks do not run until you approve them; run codex, then /hooks');
  ops.push(...hooks);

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
    if (s.disabled || perms.mcp[name].all === 'deny') lines.push('enabled = false');
    lines.push(...mcpApproval(perms.mcp[name]));
    if (unsupported) { warn(`server "${name}" skipped: it ${unsupported}. Re-run with --materialize to write the value`); continue; }
    blocks.push(lines.join('\n'));
    tables.push(table);
  }
  if (ctx.materialize && blocks.length) warn(`--materialize writes secret values into ${p.config}; keep that file out of git`);
  ops.push({ kind: 'toml-block', target: id, path: p.config, block: blocks.join('\n\n'), tables });

  if ((blocks.length || hooks.length || perms.rules.length) && ctx.scope === 'project') ctx.notes.push('Codex: reads the .codex folder only in folders you trust; run codex here once and accept, or none of it loads');
  return ops;
}
