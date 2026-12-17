import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { parseJsonc } from './jsonc.js';

export const HOME = () => process.env.AGENTOPS_HOME || os.homedir();

export function exists(p) {
  try { fs.accessSync(p); return true; } catch { return false; }
}

export function readText(p) {
  return exists(p) ? fs.readFileSync(p, 'utf8') : null;
}

export function readJson(p, fallback = null) {
  const t = readText(p);
  if (t == null || t.trim() === '') return fallback;
  try { return parseJsonc(t); } catch (e) {
    throw new Error(`${p}: invalid JSON (${e.message})`);
  }
}

export function sha(text) {
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
}

export function writeText(p, text) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
}

export function json(obj) {
  return JSON.stringify(obj, null, 2) + '\n';
}

/** Every file under dir, as paths relative to dir, sorted. */
export function walk(dir) {
  const out = [];
  if (!exists(dir)) return out;
  const visit = (rel) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      if (e.name === '.DS_Store') continue;
      const r = rel ? path.join(rel, e.name) : e.name;
      if (e.isDirectory()) visit(r);
      else if (e.isFile()) out.push(r);
    }
  };
  visit('');
  return out.sort();
}

export function listDirs(dir) {
  if (!exists(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => e.name).sort();
}

/** Tiny frontmatter reader: flat `key: value` pairs only, which is all skills and rules use. */
export function frontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!m) return { data: {}, body: text };
  const data = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (kv) data[kv[1]] = kv[2].replace(/^["']|["']$/g, '');
  }
  return { data, body: text.slice(m[0].length) };
}

export function withFrontmatter(data, body) {
  const keys = Object.entries(data).filter(([, v]) => v != null && v !== '');
  if (!keys.length) return body;
  // A list is written as JSON, which YAML reads as a list.
  const show = (v) => (Array.isArray(v) || /[:#"']/.test(String(v)) ? JSON.stringify(Array.isArray(v) ? v : String(v)) : v);
  const lines = keys.map(([k, v]) => `${k}: ${show(v)}`);
  return `---\n${lines.join('\n')}\n---\n\n${body.replace(/^\n+/, '')}`;
}
