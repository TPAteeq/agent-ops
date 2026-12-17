// Secrets are never stored in a profile. A profile holds references, `${secret:NAME}`,
// and secrets.json says where NAME comes from on each machine (env, 1Password, Keychain...).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { HOME } from './fsutil.js';

const REF = /\$\{(secret|env):([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** Names referenced anywhere inside a value (string, array or object). */
export function refsIn(value, out = new Set()) {
  if (typeof value === 'string') for (const m of value.matchAll(REF)) out.add(m[2]);
  else if (Array.isArray(value)) value.forEach((v) => refsIn(v, out));
  else if (value && typeof value === 'object') Object.values(value).forEach((v) => refsIn(v, out));
  return out;
}

/** The name when the whole string is one reference, else null. */
export function pureRef(value) {
  const m = typeof value === 'string' && /^\$\{(?:secret|env):([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value);
  return m ? m[1] : null;
}

/** Rewrite every reference with fmt(name), e.g. name => `\${${name}}` for Claude Code. */
export function mapRefs(value, fmt) {
  if (typeof value === 'string') return value.replace(REF, (_, _k, name) => fmt(name));
  if (Array.isArray(value)) return value.map((v) => mapRefs(v, fmt));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapRefs(v, fmt)]));
  }
  return value;
}

const expandHome = (p) => (p.startsWith('~/') ? path.join(HOME(), p.slice(2)) : p);

function run(cmd, args) {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 20000 }).replace(/\r?\n$/, '');
}

const RESOLVERS = {
  env: (name, spec) => process.env[spec.ref || name],
  op: (name, spec) => run('op', ['read', spec.ref]),
  keychain: (name, spec) => {
    const [service, account] = (spec.ref || `agentops/${name}`).split('/');
    return run('security', ['find-generic-password', '-s', service, '-a', account || name, '-w']);
  },
  file: (name, spec) => fs.readFileSync(expandHome(spec.ref), 'utf8').trim(),
  command: (name, spec) => run('/bin/sh', ['-c', spec.ref]),
  'aws-sm': (name, spec) => run('aws', ['secretsmanager', 'get-secret-value', '--secret-id', spec.ref,
    '--query', 'SecretString', '--output', 'text']),
};

export const SOURCES = Object.keys(RESOLVERS);

/** Resolve one secret. Returns { ok, value?, error? }; callers must never print value. */
export function resolveSecret(name, secrets = {}) {
  const spec = secrets[name] || { from: 'env' };
  const fn = RESOLVERS[spec.from];
  if (!fn) return { ok: false, error: `unknown source "${spec.from}" (use one of: ${SOURCES.join(', ')})` };
  try {
    const value = fn(name, spec);
    if (value == null || value === '') return { ok: false, error: spec.from === 'env' ? `$${spec.ref || name} is not set` : 'empty value' };
    return { ok: true, value };
  } catch (e) {
    const tool = { op: '1Password CLI (op)', keychain: 'macOS Keychain', 'aws-sm': 'AWS CLI' }[spec.from];
    return { ok: false, error: e.code === 'ENOENT' && tool ? `${tool} is not installed` : `lookup failed (${spec.from})` };
  }
}

// ---- finding literal secrets while importing ----

const SECRET_KEY = /(token|secret|passw(or)?d|api[_-]?key|apikey|auth|credential|private[_-]?key|session|cookie)/i;
const SECRET_VALUE = /^(gh[pousr]_|github_pat_|glpat-|sk-|sk_(live|test)_|rk_live_|xox[abprs]-|AKIA|ASIA|AIza|ya29\.|eyJ[A-Za-z0-9_-]{10,}\.|lin_api_|ntn_|secret_|pk_live_|npm_|dop_v1_|shpat_|SG\.)/;

export function looksSecret(key, value) {
  if (typeof value !== 'string') return false;
  // Judge only the literal text around any references: "Bearer ${secret:X}" is fine.
  value = value.replace(REF, '').replace(/\$\{[^}]+\}/g, '').replace(/^Bearer\s*/i, '').trim();
  if (value === '') return false;
  if (SECRET_VALUE.test(value)) return true;
  return SECRET_KEY.test(key || '') && value.length >= 8 && !/^(true|false|\d+)$/i.test(value);
}

export const secretName = (...parts) => parts.join('_').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toUpperCase();
