// Every agent agent-ops knows: four with their own adapter, the rest described in src/agents/.
import path from 'node:path';
import * as claude from './adapters/claude-code.js';
import * as devin from './adapters/devin.js';
import * as cursor from './adapters/cursor.js';
import * as codex from './adapters/codex.js';
import { makeAdapter, resolvePath } from './adapters/generic.js';
import { AGENTS, UNSUPPORTED } from './agents/index.js';

export { UNSUPPORTED };

export const ADAPTERS = Object.fromEntries([claude, devin, cursor, codex, ...AGENTS.map(makeAdapter)].map((a) => [a.id, a]));

const ALIASES = { claude: 'claude-code', 'codex-cli': 'codex', 'chatgpt-desktop': 'codex', 'devin-desktop': 'devin', 'devin-cli': 'devin', ...Object.fromEntries(AGENTS.flatMap((s) => (s.aliases || []).map((a) => [a, s.id]))) };

/** Accepts ids and aliases. Throws with a suggestion for anything else. */
export function agentId(name) {
  const id = ALIASES[name] || name;
  if (Object.hasOwn(ADAPTERS, id)) return id;
  if (UNSUPPORTED[name]) throw new Error(`${name} is not supported: ${UNSUPPORTED[name]}`);
  const near = Object.keys(ADAPTERS).filter((k) => k.includes(name) || name.includes(k));
  throw new Error(`unknown agent "${name}". ${near.length ? `Did you mean ${near.join(' or ')}?` : 'Run: agentops targets'}`);
}

/** Absolute folders an agent reads skills from, its own first. */
export function skillDirsOf(id, ctx) {
  const a = ADAPTERS[id];
  const dirs = a.skillDirs?.[ctx.scope] || a.spec?.[ctx.scope]?.skills || [];
  return dirs.map((d) => resolvePath(d, ctx)).filter(Boolean);
}

export const sharedSkills = (ctx) => path.join(ctx.scope === 'user' ? ctx.home : ctx.root, '.agents', 'skills');
