#!/bin/sh
# Blocks `git push --force` on any agent that runs PreToolUse hooks. Input is JSON on stdin.
if grep -q 'git push.*--force' ; then
  echo '{"decision":"block","reason":"force push is blocked by the agent profile"}'
  exit 2
fi
