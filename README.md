# agent-ops

**Your coding-agent setup in one folder, applied to any agent.**

Rules, skills, MCP servers, hooks, permissions, and the secrets they need. Write them once,
then apply them to Claude Code, Devin, Cursor and Codex. Switching agents, or using several
at once, stops meaning a day of copying config and pasting API keys.

```bash
npx @tpateeq/agent-ops import --from claude-code   # turn your current setup into a profile
npx @tpateeq/agent-ops plan --to devin             # see exactly what would change
npx @tpateeq/agent-ops apply --to devin            # write it
```

## Why

Every agent has its own config format. MCP servers live in `.mcp.json`, `.cursor/mcp.json`,
`.devin/mcp_config.json` or `config.toml`, each with a slightly different shape and a
different way to reference an environment variable. Hooks and permissions use different
tool names. The worst part is credentials: the easy way to move them is to paste tokens
into more files.

agent-ops keeps one profile, using the open formats where they exist (AGENTS.md,
Agent Skills, MCP), and handles the rest itself:

- **Secrets stay out of your MCP config.** Importing finds literal tokens in your MCP config
  and replaces them with `${secret:NAME}` references. `secrets.json` says where each one
  lives (environment, 1Password, macOS Keychain, a file, a command, AWS Secrets Manager).
  Detection is by pattern and covers MCP config only, not the text of rules, skills, hooks
  or permissions, so read the profile before you publish it.
- **It never clobbers your config.** It tracks what it wrote. Files and entries you wrote
  yourself are left alone, hand edits are detected, and anything it can't apply is listed
  as a conflict instead of being overwritten.
- **It cleans up after itself.** Remove a skill or server from the profile and the next
  `apply` removes it from every agent, and only what agentops wrote.
- **It tells you what doesn't translate.** If an agent has no equivalent for a hook or
  permission, you get a warning rather than a silent drop.
- **No dependencies.** One Node script, Node 20+.

## Commands

Install with `npm install -g @tpateeq/agent-ops` to get the `agentops` command, or put
`npx @tpateeq/agent-ops` in front of any of these.

| Command | What it does |
|---|---|
| `agentops init` | Create an empty profile in `.agentops/` |
| `agentops import --from <agent>` | Build a profile from Claude Code, Devin or Cursor |
| `agentops plan [--to a,b]` | Show what `apply` would change |
| `agentops apply [--to a,b]` | Write the profile into each agent's config |
| `agentops check` | Validate the profile and test that every secret resolves (values are never shown) |
| `agentops run -- <cmd>` | Start an agent with the profile's secrets in its environment |
| `agentops targets` | Show what each agent supports |

`--scope user` works on your home-directory config (`~/.claude`, `~/.config/devin`, ...) with
a profile in `~/.agentops`. Make that a private git repo and every machine gets the same setup.

## What moves where

|                 | Claude Code | Devin | Cursor | Codex |
|-----------------|:-:|:-:|:-:|:-:|
| Rules (AGENTS.md) | yes (`CLAUDE.md` imports it) | yes | yes | yes |
| Scoped rules    | `.claude/rules` | `.devin/rules` | `.cursor/rules/*.mdc` | no |
| Skills          | `.claude/skills` | `.agents/skills` | `.agents/skills` | `.agents/skills` |
| Slash commands  | imported as skills | | | |
| MCP servers     | yes | yes | yes | yes |
| Secret references | `${VAR}` | `${env:VAR}` | `${env:VAR}` | `env_vars`, `bearer_token_env_var` |
| Hooks           | yes | yes | yes | yes, except on reads, search and web |
| Permissions     | all | shell, files, MCP | shell and MCP, allow only | shell, MCP |
| Checked in the real agent | no | CLI 3000.17.20 | no, docs and app code only | CLI 0.154.0 |

Devin and Cursor also read some of Claude Code's files in place, and Devin reads Cursor's
rules. agent-ops skips a copy they would load twice. The exception: with both Claude Code and
Codex as targets, Devin and Cursor see each skill in `.claude/skills` and in `.agents/skills`.

Codex reads a project's `.codex` folder only after you trust it, and runs a new or changed hook
only after you approve it. Run `codex` there once, accept, then approve the hooks with `/hooks`.

A permission is never widened. Cursor's desktop agent has an allowlist but no ask or deny list,
so an allow rule that overlaps one of your ask or deny rules is left out, with a warning. To
block something in Cursor, use a `PreToolUse` hook. Cursor's lists in `.cursor/permissions.json`
also replace the ones in its settings screen. In Codex, an allowed command runs outside the sandbox.

## Secrets in practice

```bash
agentops import --from claude-code
# 2 secret(s) were taken out and replaced with references:
#   ${secret:GITHUB_TOKEN}
#   ${secret:LINEAR_TOKEN}
```

Then say where they live:

```json
{
  "GITHUB_TOKEN": { "from": "op", "ref": "op://Private/GitHub/token" },
  "LINEAR_TOKEN": { "from": "keychain", "ref": "agentops/LINEAR_TOKEN" }
}
```

```bash
agentops check                 # ✓ GITHUB_TOKEN (op)  ✓ LINEAR_TOKEN (keychain)
agentops run -- claude         # start an agent with them in its environment
agentops apply --to devin --materialize   # or write them into Devin's gitignored local config
```

## The profile format

See [SPEC.md](SPEC.md). The format is small on purpose: any tool can read or write it.
An example is in [examples/profile](examples/profile).

## Roadmap

- Devin cloud (sessions in the browser): push skills, MCP servers and secrets via its API
- Memory and knowledge notes as a profile part
- Subagents
- More agents: Windsurf, GitHub Copilot, Gemini CLI, OpenCode, Kiro, Zed
- Export a profile as an Agent Plugin package
- `agentops secrets stash`: move a found token straight into Keychain or 1Password

## License

MIT
