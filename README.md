# agent-ops

**Your coding-agent setup in one folder, applied to any agent.**

Rules, skills, MCP servers, hooks, permissions, and the secrets they need. Write them once,
then apply them to any of [AGENT_COUNT agents](docs/AGENTS.md): Claude Code, Cursor, Codex, GitHub Copilot,
Devin, Gemini CLI, Antigravity, OpenCode, Cline, Kiro, Zed, Goose, Amp, and many more. Switching
agents, or using several at once, stops meaning a day of copying config and pasting API keys.

```bash
npx @tpateeq/agent-ops import --from claude-code   # turn your current setup into a profile
npx @tpateeq/agent-ops plan --to devin             # see exactly what would change
npx @tpateeq/agent-ops apply --to devin            # write it
```

## Why

Every agent has its own config format. MCP servers live in `.mcp.json`, `.cursor/mcp.json`,
`opencode.json`, `config.toml` or `config.yaml`, each with a slightly different shape and a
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
- **It keeps your comments.** Settings files with comments, such as Zed's and VS Code's, are
  edited in place.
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
| `agentops import --from <agent>` | Build a profile from an agent you already use |
| `agentops plan [--to a,b]` | Show what `apply` would change |
| `agentops apply [--to a,b]` | Write the profile into each agent's config |
| `agentops check` | Validate the profile and test that every secret resolves (values are never shown) |
| `agentops run -- <cmd>` | Start an agent with the profile's secrets in its environment |
| `agentops targets` | List every agent and what it supports |

`--scope user` works on your home-directory config (`~/.claude`, `~/.config/devin`, ...) with
a profile in `~/.agentops`. Make that a private git repo and every machine gets the same setup.

## What moves where

[docs/AGENTS.md](docs/AGENTS.md) lists all AGENT_COUNT agents, what works in each, and which were checked in
the running app. The rest were built from each agent's own docs or source code, and
[docs/sources.json](docs/sources.json) links every path to the page it came from. If one is wrong
or out of date, please open an issue.

Using something that is not listed? If it reads `AGENTS.md` and `.agents/skills`, use `--to agents-md`.

Things worth knowing:

- **A permission is never written wider than you wrote it.** Some agents have an allowlist but no
  ask or deny list. There, an allow rule that overlaps one of your ask or deny rules is left out,
  with a warning. Where rules match part of a word, none are written at all.
- **Agents read each other's files.** agent-ops picks one skills folder that as many of your
  agents as possible share, and skips copies an agent would load twice. With both Claude Code and
  Codex as targets, some agents still see a skill twice, because those two share no folder.
- **Most agents ignore project config until you trust the folder.** Open the agent there once and
  accept. Codex and a few others also ask you to approve new hooks.
- **A project file can't always do it.** Some agents read MCP servers, hooks or permissions from
  your home folder only. `plan` tells you, and `--scope user` writes those.
- **Importing** reads JSON config. MCP servers kept in TOML or YAML (Codex, Goose, Grok Build,
  Hermes and a few others) can be written but not imported yet.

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
agentops apply --to zed --materialize      # only for agents that can't read variables
```

Most agents can read a key from the environment, so the config holds only its name. Some, such as
Zed and Antigravity, cannot. Their servers are skipped with a warning unless you pass
`--materialize`, which writes the real value and adds that file to `.gitignore`.

## The profile format

See [SPEC.md](SPEC.md). The format is small on purpose: any tool can read or write it.
An example is in [examples/profile](examples/profile).

## Roadmap

- Devin cloud (sessions in the browser): push skills, MCP servers and secrets via its API
- Memory and knowledge notes as a profile part
- Subagents
- Import MCP servers from TOML and YAML config
- Check more agents in the running app
- Export a profile as an Agent Plugin package
- `agentops secrets stash`: move a found token straight into Keychain or 1Password

## Adding an agent

Most agents are a short data entry in `src/agents/`, with no code. Add one with a link to its docs,
then run `npm run docs && npm test`: every entry goes through the same tests.

## License

MIT
