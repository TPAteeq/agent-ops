// Adds entries to one map of a YAML file without parsing the rest of it. Values are written
// as JSON, which is valid YAML, inside a marked block, so nothing else in the file moves.
// The markers name the key, so one file can hold a block under each of several keys.
const begin = (key) => `# >>> agentops ${key} (edit the profile, not this block) >>>`;
const end = (key) => `# <<< agentops ${key} <<<`;

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const plainKey = (k) => (/^[A-Za-z_][A-Za-z0-9_-]*$/.test(k) && !/^(true|false|null|yes|no|on|off|y|n)$/i.test(k) ? k : JSON.stringify(k));

/**
 * Returns { text, clashes }. `key` is a top-level key; entries is { name: value }, or a list
 * of values when the agent keeps a list there.
 */
export function setYamlBlock(source, key, entries) {
  if (source.startsWith('\uFEFF')) {
    const r = setYamlBlock(source.slice(1), key, entries);
    return { ...r, text: `\uFEFF${r.text}` };
  }
  const BLOCK = new RegExp(`^[ \\t]*${esc(begin(key))}[\\s\\S]*?^[ \\t]*${esc(end(key))}[ \\t]*\\n?`, 'm');
  const had = BLOCK.test(source);
  let text = source.replace(BLOCK, '');
  const isList = Array.isArray(entries);
  const items = isList ? entries.map((v) => [null, v]) : Object.entries(entries);
  const head = new RegExp(`^(${esc(key)}|"${esc(key)}"|'${esc(key)}')[ \\t]*:([^\\n]*)(?:\\n|$)`, 'm').exec(text);
  if (/\t/.test(text.match(/^[ \t]+/m)?.[0] || '')) return { text: source, clashes: ['the file is indented with tabs, which YAML does not allow'] };
  const docs = text.replace(/^(\s*(#[^\n]*)?\n|%[^\n]*\n)*---[^\n]*\n/, '');
  if (items.length && (/^---(\s|$)/m.test(docs) || (!head && /^\.\.\.(\s|$)/m.test(docs)))) return { text: source, clashes: ['the file holds more than one YAML document, or ends with "..."; add the entries by hand'] };
  if (!items.length) {
    if (!had) return { text: source, clashes: [] };
    // Drop a key we emptied; "key:" with nothing under it would read as null.
    const at = head && head.index + head[0].length;
    if (head && !head[2].replace(/#.*/, '').trim() && !/^(\s*#[^\n]*\n|\s*\n)*([ \t]+\S|- )/.test(text.slice(at))) text = text.slice(0, head.index) + text.slice(at);
    return { text, clashes: [] };
  }
  let indent = '  ';
  let at = text.length;
  let lead = `${text && !text.endsWith('\n') ? '\n' : ''}${plainKey(key)}:\n`;
  const clashes = [];
  if (head) {
    const inline = head[2].replace(/(^|\s)#.*$/, '').trim();
    if (inline && !/^(\{\s*\}|\[\s*\]|null|~)$/.test(inline)) return { text: source, clashes: [`"${key}" is written on one line; put its entries on their own lines first`] };
    at = head.index + head[0].length;
    lead = '';
    if (inline) {
      const line = `${head[1]}:\n`;
      text = text.slice(0, head.index) + line + text.slice(at);
      at = head.index + line.length;
    } else if (!text.slice(0, at).endsWith('\n')) lead = '\n';
    const body = /^(?:[ \t]*(?:#[^\n]*)?\n|[ \t]+[^\n]*(?:\n|$)|- [^\n]*(?:\n|$))*/.exec(text.slice(at))[0];
    indent = /^([ \t]*)[^\s#]/m.exec(body)?.[1] ?? '  ';
    for (const [name] of items) {
      if (name != null && new RegExp(`^${indent}(${esc(name)}|"${esc(name)}"|'${esc(name)}')[ \\t]*:`, 'm').test(body)) clashes.push(name);
    }
  }
  if (clashes.length) return { text: source, clashes: clashes.map((n) => `${key}.${n} already exists and was not written by agentops`) };
  const lines = items.map(([name, v]) => `${indent}${isList ? '- ' : `${plainKey(name)}: `}${JSON.stringify(v)}`);
  const block = `${indent}${begin(key)}\n${lines.join('\n')}\n${indent}${end(key)}\n`;
  return { text: text.slice(0, at) + lead + block + text.slice(at), clashes: [] };
}
