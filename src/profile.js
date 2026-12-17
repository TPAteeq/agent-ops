// Reading and writing the portable profile (the directory described in SPEC.md).
import fs from 'node:fs';
import path from 'node:path';
import { exists, readText, readJson, json, walk, listDirs, frontmatter, writeText } from './fsutil.js';
import { refsIn, looksSecret, secretName, SOURCES } from './secrets.js';

export const SPEC_VERSION = '0.1';

export function loadProfile(dir) {
  const manifestPath = path.join(dir, 'agentops.json');
  if (!exists(manifestPath)) throw new Error(`no profile at ${dir} (missing agentops.json). Run: agentops init`);
  const manifest = readJson(manifestPath);
  const p = {
    dir,
    manifest,
    rules: readText(path.join(dir, 'AGENTS.md')),
    scopedRules: [],
    skills: [],
    mcp: readJson(path.join(dir, 'mcp.json'), { servers: {} }),
    secrets: readJson(path.join(dir, 'secrets.json'), {}),
    hooks: readJson(path.join(dir, 'hooks.json'), {}),
    permissions: readJson(path.join(dir, 'permissions.json'), {}),
  };
  for (const f of walk(path.join(dir, 'rules')).filter((f) => f.endsWith('.md'))) {
    const { data, body } = frontmatter(readText(path.join(dir, 'rules', f)));
    p.scopedRules.push({ name: f.replace(/\.md$/, '').replace(/[\\/]/g, '-'), data, body });
  }
  for (const name of listDirs(path.join(dir, 'skills'))) {
    const root = path.join(dir, 'skills', name);
    if (!exists(path.join(root, 'SKILL.md'))) continue;
    p.skills.push({ name, files: walk(root).map((rel) => ({ rel, data: fs.readFileSync(path.join(root, rel)) })) });
  }
  return p;
}

/** Problems that make a profile unsafe or unusable. Empty array = valid. */
export function validate(p) {
  const errs = [];
  if (!p.manifest.spec) errs.push('agentops.json: missing "spec" version');
  const servers = p.mcp.servers || {};
  for (const [name, s] of Object.entries(servers)) {
    if (!s.command && !s.url) errs.push(`mcp.json: server "${name}" needs "command" or "url"`);
    for (const [k, v] of [...Object.entries(s.env || {}), ...Object.entries(s.headers || {})]) {
      if (looksSecret(k, v)) errs.push(`mcp.json: server "${name}" has a literal secret in "${k}". Use \${secret:NAME} instead`);
    }
  }
  for (const [name, spec] of Object.entries(p.secrets)) {
    if ('value' in spec) errs.push(`secrets.json: "${name}" holds a value. Profiles hold references only`);
    if (spec.from && !SOURCES.includes(spec.from)) errs.push(`secrets.json: "${name}" has unknown source "${spec.from}"`);
    if (spec.from && spec.from !== 'env' && !spec.ref) errs.push(`secrets.json: "${name}" needs "ref" for source "${spec.from}"`);
  }
  for (const s of p.skills) {
    const md = s.files.find((f) => f.rel === 'SKILL.md');
    const { data } = frontmatter(md.data.toString('utf8'));
    if (!data.name || !data.description) errs.push(`skills/${s.name}/SKILL.md: frontmatter needs name and description`);
  }
  return errs;
}

/** Every secret name the profile references, with whether secrets.json declares it. */
export function referencedSecrets(p) {
  const names = refsIn(p.mcp.servers || {});
  refsIn(p.hooks, names);
  return [...names].sort().map((n) => ({ name: n, declared: n in p.secrets }));
}

// ---- writing a profile (used by init and import) ----

export function writeProfile(dir, p, { overwrite = false } = {}) {
  const put = (rel, text) => {
    const target = path.join(dir, rel);
    if (exists(target) && !overwrite) return { rel, skipped: true };
    writeText(target, text);
    return { rel };
  };
  const out = [];
  out.push(put('agentops.json', json({ spec: SPEC_VERSION, name: p.manifest?.name || path.basename(path.resolve(dir)), targets: p.manifest?.targets || ['claude-code', 'devin', 'cursor', 'codex'] })));
  if (p.rules) out.push(put('AGENTS.md', p.rules));
  for (const r of p.scopedRules || []) out.push(put(`rules/${r.name}.md`, r.text));
  out.push(put('mcp.json', json({ servers: p.mcp?.servers || {} })));
  out.push(put('secrets.json', json(p.secrets || {})));
  if (p.hooks && Object.keys(p.hooks).length) out.push(put('hooks.json', json(p.hooks)));
  if (p.permissions && Object.keys(p.permissions).length) out.push(put('permissions.json', json(p.permissions)));
  for (const s of p.skills || []) {
    for (const f of s.files) {
      const target = path.join(dir, 'skills', s.name, f.rel);
      if (exists(target) && !overwrite) { out.push({ rel: `skills/${s.name}/${f.rel}`, skipped: true }); continue; }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, f.data);
      out.push({ rel: `skills/${s.name}/${f.rel}` });
    }
  }
  if (!exists(path.join(dir, '.gitignore'))) writeText(path.join(dir, '.gitignore'), '*.local.json\n.env\n');
  return out;
}

/**
 * Replace literal secrets in an imported server with ${secret:NAME}. Returns the clean
 * server and the names found. The values are dropped here and never written anywhere.
 */
export function scrubServer(serverName, server) {
  const found = [];
  const s = structuredClone(server);
  const take = (name) => { found.push(name); return `\${secret:${name}}`; };
  for (const field of ['env', 'headers']) {
    for (const [k, raw] of Object.entries(s[field] || {})) {
      if (typeof raw !== 'string') continue;
      // References other clients use (${VAR}, ${VAR:-x}, ${env:VAR}) keep their names.
      const v = raw.replace(/\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)(?::-[^}]*)?\}/g, (_, n) => take(n));
      s[field][k] = v;
      if (field === 'headers' && /^Bearer\s+[^\s$]{8,}$/i.test(v)) {
        s[field][k] = `Bearer ${take(secretName(serverName, 'TOKEN'))}`;
      } else if (looksSecret(k, v)) {
        s[field][k] = take(field === 'env' ? secretName(k) : secretName(serverName, k));
      }
    }
  }
  if (Array.isArray(s.args)) {
    s.args = s.args.map((a, i) => {
      const flag = /^(--?[A-Za-z0-9-]*(token|key|secret|password)[A-Za-z0-9-]*)=(.+)$/i.exec(a);
      if (flag) return `${flag[1]}=${take(secretName(serverName, flag[1].replace(/^-+/, '')))}`;
      const prev = s.args[i - 1];
      if (typeof prev === 'string' && /^--?[A-Za-z0-9-]*(token|key|secret|password)/i.test(prev) && !a.startsWith('-')) {
        return take(secretName(serverName, prev.replace(/^-+/, '')));
      }
      return looksSecret('', a) ? take(secretName(serverName, 'ARG', String(i))) : a;
    });
  }
  if (s.url) {
    try {
      const u = new URL(s.url);
      for (const [k, v] of u.searchParams) {
        if (looksSecret(k, v)) u.searchParams.set(k, take(secretName(serverName, k)));
      }
      s.url = u.toString().replace(/%24%7Bsecret%3A([A-Z0-9_]+)%7D/g, '${secret:$1}');
    } catch { /* not a URL we can parse; leave it */ }
  }
  return { server: s, found };
}
