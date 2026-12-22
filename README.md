# FlightAssistant Clients

[![CI](https://github.com/Loopie-labs/flightassistant-clients/actions/workflows/ci.yml/badge.svg)](https://github.com/Loopie-labs/flightassistant-clients/actions/workflows/ci.yml)
[![@flightassistant/cli](https://img.shields.io/npm/v/%40flightassistant%2Fcli?label=%40flightassistant%2Fcli)](https://www.npmjs.com/package/@flightassistant/cli)
[![@flightassistant/mcp](https://img.shields.io/npm/v/%40flightassistant%2Fmcp?label=%40flightassistant%2Fmcp)](https://www.npmjs.com/package/@flightassistant/mcp)
[![@flightassistant/client](https://img.shields.io/npm/v/%40flightassistant%2Fclient?label=%40flightassistant%2Fclient)](https://www.npmjs.com/package/@flightassistant/client)
[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)

Open-source clients, local MCP server, shared client SDK, and agent skills for [FlightAssistant](https://flightassistant.app) — deterministic PX4 `.ulg` and ROS 2 `.mcap` flight log diagnostics, telemetry inspection, and CI regression checks.

## Packages & Contents

| Path | Description |
| --- | --- |
| [`cli/`](./cli) | `@flightassistant/cli` (`fa` / `flightassistant`) — terminal CLI for uploading logs, filtering reports, exporting CSV topics, and running CI severity checks. |
| [`mcp-server/`](./mcp-server) | `@flightassistant/mcp` (`flightassistant-mcp`) — connects Claude, Cursor, Windsurf, VS Code and Codex to the hosted FlightAssistant MCP server and lets them analyze logs from your disk. |
| [`packages/client/`](./packages/client) | `@flightassistant/client` — typed API client, saved credentials, browser login and PX4 ULog checks, used by both packages above. |
| [`contracts/`](./contracts) | `openapi.v1.json` — pinned public OpenAPI v1 contract for the FlightAssistant API. |
| [`skills/`](./skills) | Agent skills (`flight-triage`, `tuning-audit`, `cli-workflow`). |
| [`.claude-plugin/`](./.claude-plugin) | Claude Code plugin manifest pairing `@flightassistant/mcp` with the PX4 triage skills. |
| [`.mcp.json`](./.mcp.json) | Project-level MCP server configuration for Claude Code and compatible editors. |
| [`docs/`](./docs) | Public API v1 reference and CLI distribution guide. |

For CI PR gating and automated flight-log checks in GitHub Actions, see [`Loopie-labs/flightassistant-action`](https://github.com/Loopie-labs/flightassistant-action).

## Quick Start

```bash
# Terminal CLI (npm or Homebrew)
npm install -g @flightassistant/cli
brew install loopie-labs/tap/fa
fa demo

# Local stdio MCP server + editor setup
npx -y @flightassistant/mcp setup
```

Both tools share credentials at `~/.flightassistant/config.json` (and never send client telemetry).

## Development & Tests

```bash
npm ci
npm test --workspaces
```

The CLI and MCP packages both use `packages/client`, which npm links here automatically. Release it first when it changes: `client-v*`, then `cli-v*` or `mcp-v*`.

## License & Trademark

Licensed under the [Apache License, Version 2.0](./LICENSE). See [CONTRIBUTING.md](./CONTRIBUTING.md) for DCO and trademark guidelines.
