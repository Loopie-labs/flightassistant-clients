# FlightAssistant Clients

Open-source clients, local MCP server, and agent skills for [FlightAssistant](https://flightassistant.app) — deterministic PX4 `.ulg` flight log diagnostics, telemetry inspection, and CI regression checks.

## Packages & Contents

| Path | Description |
| --- | --- |
| [`cli/`](./cli) | `@flightassistant/cli` (`fa` / `flightassistant`) — terminal CLI for uploading logs, filtering reports, exporting CSV topics, and running CI severity checks. |
| [`mcp-server/`](./mcp-server) | `@flightassistant/mcp` (`flightassistant-mcp`) — local stdio MCP server and tool definitions for Claude, Cursor, Windsurf, VS Code, and Codex. |
| [`skills/`](./skills) | Agent skills (`flight-triage`, `tuning-audit`, `cli-workflow`). |
| [`.claude-plugin/`](./.claude-plugin) | Claude Code plugin manifest pairing `@flightassistant/mcp` with the PX4 triage skills. |
| [`docs/`](./docs) | Public API v1 reference and CLI distribution guide. |

## Quick Start

```bash
# Terminal CLI
npm install -g @flightassistant/cli
fa demo

# Local stdio MCP server + editor setup
npx -y @flightassistant/mcp setup
```

Both tools share credentials at `~/.flightassistant/config.json` (and never send client telemetry).

## Development & Tests

```bash
npm --prefix cli ci && npm --prefix cli test
npm --prefix mcp-server ci && npm --prefix mcp-server test
```

## License & Trademark

Licensed under the [Apache License, Version 2.0](./LICENSE). See [CONTRIBUTING.md](./CONTRIBUTING.md) for DCO and trademark guidelines.
