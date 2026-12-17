// OpenCode, and the agents built on it.
import { opencodeMcp, patternRules } from './shared.js';

export default [
  {
    id: 'opencode', label: 'OpenCode', docs: 'https://opencode.ai/docs', ref: '{env:VAR}',
    // Version 2 spells these differently but still reads this older form; version 1 reads only this.
    project: {
      rules: 'AGENTS.md', skills: ['.opencode/skills', '.agents/skills', '.claude/skills'],
      mcp: { file: ['.opencode/opencode.jsonc', '.opencode/opencode.json', 'opencode.jsonc', 'opencode.json'], create: 'opencode.json', ...opencodeMcp },
      permissions: { file: ['.opencode/opencode.jsonc', '.opencode/opencode.json', 'opencode.jsonc', 'opencode.json'], create: 'opencode.json', ...patternRules },
      hooksWhy: 'its hooks are JavaScript plugins, not commands',
    },
    user: {
      rules: '~/.config/opencode/AGENTS.md', skills: ['~/.config/opencode/skills', '~/.agents/skills', '~/.claude/skills'],
      mcp: { file: ['~/.config/opencode/opencode.jsonc', '~/.config/opencode/opencode.json'], create: '~/.config/opencode/opencode.json', ...opencodeMcp },
      permissions: { file: ['~/.config/opencode/opencode.jsonc', '~/.config/opencode/opencode.json'], create: '~/.config/opencode/opencode.json', ...patternRules },
      hooksWhy: 'its hooks are JavaScript plugins, not commands',
    },
  },
  {
    id: 'kilo', label: 'Kilo Code', aliases: ['kilocode', 'kilo-code'], docs: 'https://kilo.ai/docs', ref: '{env:VAR}',
    project: {
      rules: 'AGENTS.md', ruleDir: { dir: '.kilo/rules' }, skills: ['.kilo/skills', '.agents/skills'],
      mcp: { file: ['.kilo/kilo.jsonc', '.kilo/kilo.json', 'kilo.jsonc', 'kilo.json'], create: '.kilo/kilo.json', ...opencodeMcp, refIn: [], why: 'in a project file. Use --scope user for it' },
      permissions: { file: ['.kilo/kilo.jsonc', '.kilo/kilo.json', 'kilo.jsonc', 'kilo.json'], create: '.kilo/kilo.json', ...patternRules },
      hooksWhy: 'its hooks are JavaScript plugins, not commands',
    },
    user: {
      rules: '~/.config/kilo/AGENTS.md', ruleDir: { dir: '~/.kilo/rules' }, skills: ['~/.kilo/skills', '~/.agents/skills'],
      mcp: { file: ['~/.config/kilo/kilo.jsonc', '~/.config/kilo/kilo.json'], create: '~/.config/kilo/kilo.json', ...opencodeMcp },
      permissions: { file: ['~/.config/kilo/kilo.jsonc', '~/.config/kilo/kilo.json'], create: '~/.config/kilo/kilo.json', ...patternRules },
      hooksWhy: 'its hooks are JavaScript plugins, not commands',
    },
  },
  {
    id: 'costrict-cli', label: 'CoStrict CLI', aliases: ['cs'], docs: 'https://docs.costrict.ai', ref: '{env:VAR}', refIn: ['headers'],
    project: {
      rules: 'AGENTS.md', skills: ['.costrict/skills', '.agents/skills', '.claude/skills'],
      mcp: { file: ['costrict.jsonc', 'costrict.json'], create: 'costrict.json', ...opencodeMcp, sse: false },
      permissionsWhy: 'its docs do not say which rule wins', hooksWhy: 'its hooks are code plugins, not commands',
    },
    user: {
      rules: '~/.config/costrict/AGENTS.md', skills: ['~/.config/costrict/skills', '~/.agents/skills', '~/.claude/skills'],
      mcp: { file: ['~/.config/costrict/costrict.jsonc', '~/.config/costrict/costrict.json'], create: '~/.config/costrict/costrict.json', ...opencodeMcp, sse: false },
      permissionsWhy: 'its docs do not say which rule wins', hooksWhy: 'its hooks are code plugins, not commands',
    },
  },
];
