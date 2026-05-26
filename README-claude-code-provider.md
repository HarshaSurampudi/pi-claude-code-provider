# Claude Code provider for Pi

Extension: `~/.pi/agent/extensions/claude-code-stream-provider.ts`

Registers provider/models:

- `claude-code/default`
- `claude-code/sonnet`
- `claude-code/opus`

Usage:

```bash
pi --provider claude-code --model default
pi -p --provider claude-code --model sonnet "Say hi"
```

## How it works

The provider spawns Claude Code with stream-json stdin/stdout:

```bash
claude \
  --input-format stream-json \
  --output-format stream-json \
  --include-partial-messages \
  --replay-user-messages \
  --permission-mode bypassPermissions
```

Pi sends the current Pi transcript as one Claude Code user message. Claude Code acts as the backend agent and may use its own tools internally. Pi streams Claude Code text output back as the assistant response.

## Billing/extra-usage safeguards

The extension tries to avoid API/extra-usage mode by:

- stripping `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, and related env vars before spawning Claude Code
- rejecting runs where Claude Code reports `apiKeySource != "none"`
- rejecting runs where Claude Code reports `rate_limit_info.isUsingOverage === true`

Check Claude Code auth manually:

```bash
claude auth status
```

Expected signals:

- `authMethod: claude.ai`
- `apiProvider: firstParty`
- subscription type present

## Permission mode

Default:

```text
bypassPermissions
```

This bypasses Claude Code permission prompts. Use this only in directories you trust / sandboxed workspaces. Override with:

```bash
PI_CLAUDE_CODE_PERMISSION_MODE=auto pi --provider claude-code --model default
PI_CLAUDE_CODE_PERMISSION_MODE=acceptEdits pi --provider claude-code --model default
```

## Caveat

This is a Pi provider backed by Claude Code as an agent. Pi does not see Claude Code's internal tool calls as Pi tool calls; it only receives structured stream-json text/result events.
