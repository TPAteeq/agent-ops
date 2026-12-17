# Agent Profile spec, version 0.1

An agent profile is a folder that describes how you work with coding agents: your
rules, skills, MCP servers, hooks, permissions, and which secrets those need. It is
meant to live in git and be applied to any agent harness.

It builds on existing open formats rather than replacing them:

| Part        | Format                                              |
|-------------|-----------------------------------------------------|
| Rules       | `AGENTS.md` (plain Markdown)                        |
| Skills      | Agent Skills: `skills/<name>/SKILL.md` + files      |
| MCP servers | the common `mcpServers` shape, with secret references |

What the profile adds is the part those formats leave out: secrets as references, scoped
rules, hooks, and permissions in one tool-neutral vocabulary.

## Layout

```
agentops.json        required. manifest
AGENTS.md            optional. rules every agent follows
rules/<name>.md      optional. rules that apply to some files or on request
skills/<name>/       optional. Agent Skills, copied as is
mcp.json             optional. MCP servers
secrets.json         optional. where each secret comes from (never the value)
hooks.json           optional. lifecycle hooks
permissions.json     optional. allow / ask / deny rules
hooks/               optional. scripts hooks call, via ${AGENTOPS_PROFILE}/hooks/...
```

## agentops.json

```json
{ "spec": "0.1", "name": "my-agents", "targets": ["claude-code", "devin", "cursor", "codex"] }
```

`targets` is the default set of agents `apply` writes to. `agentops targets` lists every id.

## rules/<name>.md

Markdown with optional frontmatter:

```markdown
---
description: How we write database migrations
globs: "migrations/**"
apply: glob
---
```

`apply` is one of `always` (default), `glob` (when files match `globs`), `agent` (the agent
decides, using `description`), and `manual` (only when asked for). Agents without scoped
rules get a warning. Agents that load every rule all the time get the pattern in words instead.

## mcp.json

```json
{
  "servers": {
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "${secret:GITHUB_TOKEN}" }
    },
    "linear": {
      "url": "https://mcp.linear.app/mcp",
      "headers": { "Authorization": "Bearer ${secret:LINEAR_TOKEN}" }
    }
  }
}
```

A server has a `command` (stdio) or a `url` (HTTP). Other fields are `args`, `env`, `cwd`, `headers`,
`transport` (`http` | `sse`, default `http` for URLs), `disabled`, and `targets`, a list that limits
the server to those agents.

A value never holds a secret. It holds a reference, `${secret:NAME}` (declared in
secrets.json) or `${env:NAME}` (read from the environment). Tools must refuse a profile that
contains a literal credential.

## secrets.json

```json
{
  "GITHUB_TOKEN": { "from": "op", "ref": "op://Private/GitHub/token" },
  "LINEAR_TOKEN": { "from": "keychain", "ref": "agentops/LINEAR_TOKEN" },
  "DATABASE_URL": { "from": "env" }
}
```

| from       | ref                                     | resolved with                          |
|------------|-----------------------------------------|----------------------------------------|
| `env`      | variable name (default: the key)        | the environment                        |
| `op`       | `op://vault/item/field`                 | 1Password CLI                          |
| `keychain` | `service/account`                       | macOS Keychain                         |
| `file`     | path (`~` allowed)                      | the file's contents, trimmed           |
| `command`  | shell command                           | its stdout                             |
| `aws-sm`   | secret id or ARN                        | AWS Secrets Manager                    |

The file can be committed: it says where a secret lives, not what it is. Each machine
resolves it with its own credentials.

How an agent gets the value depends on the agent:

1. **Reference** (default). The agent's config gets the agent's own variable syntax
   (`${VAR}`, `${env:VAR}`, or a pass-through list), and `agentops run -- <agent>` starts the
   agent with every secret in its environment.
2. **Materialize** (`--materialize`). The value is written into the agent's local,
   gitignored config, for agents that cannot read variables at that spot.

## hooks.json

```json
{
  "PreToolUse": [
    { "matcher": "shell", "command": "${AGENTOPS_PROFILE}/hooks/block-rm.sh", "timeout": 10 }
  ]
}
```

Event names follow the common lifecycle set: `SessionStart`, `UserPromptSubmit`,
`PreToolUse`, `PostToolUse`, `Stop`, `PreCompact`, `SessionEnd`. `matcher` uses neutral
tool names, mapped per agent: `shell`, `read`, `edit`, `write`, `search`, `web`, `mcp`.
Join several with `|`. An entry can set `targets` to limit it to some agents.

## permissions.json

```json
{
  "allow": ["shell(npm test:*)", "mcp__github__list_issues"],
  "ask":   ["mcp__linear__*"],
  "deny":  ["read(./.env)", "shell(rm -rf:*)"]
}
```

A rule is `<tool>(<pattern>)` with the neutral tool names above, or an MCP tool as
`mcp__<server>__<tool>` (`*` allowed). `edit` covers any change to a file, creating it included;
`write` covers only writing a whole file.

## Rules for tools that apply a profile

- Never write a file or key they did not write before, unless the user forces it.
- Never overwrite a file the user edited after it was written.
- When an item leaves the profile, remove what they wrote for it, and nothing else.
- Never print a secret value.
- Never write a permission wider than the profile has it. Leave it out and say so.
- Report each part an agent cannot represent, instead of dropping it silently.
