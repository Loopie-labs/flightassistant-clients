# Guide for people and coding agents

**This repo is public.** It holds what customers install: a command line tool, a local MCP server, the API client both use,
and agent skills. All analysis happens on the FlightAssistant server. No keys, customer logs or server internals belong here.

| Folder | npm package | Change here |
|---|---|---|
| `packages/client/` | `@flightassistant/client` | Calls to the API, sign-in and saved keys, reading log files before upload |
| `cli/` | `@flightassistant/cli` (`fa`) | Commands (`src/cli.ts`), options (`src/args.ts`), output (`src/report-format.ts`) |
| `mcp-server/` | `@flightassistant/mcp` | Setup in editors, upload from disk; everything else goes to the hosted server (`src/bridge.ts`) |
| `contracts/openapi.v1.json` | | A copy of the server's API contract. Do not edit by hand; it equals `https://api.flightassistant.app/v1/openapi.json` |
| `skills/` | | Instructions for agents that use the tools |

## Rules

- The server decides ratings, limits and access. Do not work them out again here.
- New fields may appear in answers of the server at any time. Do not fail on values you do not know.
- `BULK_SKIP_TOKENS` in `packages/client/src/companion.ts` lists the topics that are too big to upload. The server refuses them
  too, so change both together.
- The packages send no telemetry.

## Test

```bash
npm ci
npm test --workspaces
```

Sign-off of commits: see [CONTRIBUTING.md](CONTRIBUTING.md). Merging releases nothing: a pushed tag does, see
[docs/releasing.md](docs/releasing.md). Release the client before the packages that need its new version.
