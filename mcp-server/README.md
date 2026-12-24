# FlightAssistant MCP

[![npm](https://img.shields.io/npm/v/@flightassistant/mcp)](https://www.npmjs.com/package/@flightassistant/mcp)
[![node](https://img.shields.io/node/v/@flightassistant/mcp)](https://nodejs.org)
[![license](https://img.shields.io/npm/l/@flightassistant/mcp)](https://www.npmjs.com/package/@flightassistant/mcp)

**Ask Claude, Cursor, or Codex why your drone crashed, and get an answer you can verify.**

FlightAssistant connects your AI editor to deterministic PX4 flight-log diagnostics over the
[Model Context Protocol](https://modelcontextprotocol.io). Your agent reads a `.ulg`, runs the checks, and
comes back with a root cause tied to exact ULog topics and timestamps.

```text
> Why did my quad lose position and come down?

  Verdict: FINDING
  [HIGH]   Horizontal position estimate lost → Descend failsafe      T+37.4 s
  [HIGH]   Log ended while armed and airborne                        T+73.1 s
  [MEDIUM] Primary IMU fault & estimator innovation spike           T+18.9 s
  Not evaluated: ESC telemetry (not logged)
```

- **Evidence, not guesses.** Findings come from signal processing on the logged topics, not from a model.
- **Explicit coverage.** Anything the log didn't record is reported as *not evaluated*, never as a pass.
- **Your model, your editor.** Reasoning runs in the subscription you already have. No server-side LLM cost.
- **Works where your logs are.** Analyze a `.ulg` straight from disk or an SD card.

Supports PX4 ULog (`.ulg`) files up to 512 MB from multicopters, fixed-wing, and VTOL aircraft, tested on
PX4 1.8 through 1.17.

> **Looking for a standalone terminal CLI?** Use [`@flightassistant/cli`](../cli/README.md) (`fa analyze`, `fa report --min-severity high`, CI gates) — both tools share `~/.flightassistant/config.json`.

---

## Quick start

You need [Node.js 20+](https://nodejs.org) and a [FlightAssistant](https://flightassistant.app) account.

```bash
npx -y @flightassistant/mcp setup
```

This will:

1. Open your browser so you can sign in and approve an API key.
2. Save the key to `~/.flightassistant/config.json` (readable only by you, never duplicated into editor configs).
3. Add FlightAssistant to every supported editor it finds on this machine:
   Claude Desktop, Claude Code, Cursor, Windsurf, VS Code, and OpenAI Codex.

**Restart your editor**, then ask it about a flight:

> Analyze `~/logs/flight_42.ulg` and tell me whether it crashed and why.

That's it. Every flight you analyze also appears in your [dashboard](https://flightassistant.app/app) with
interactive plots.

---

## Example prompts

- "Analyze `~/logs/flight_42.ulg`. Did it crash? What was the root cause?"
- "Plot the EKF innovations and battery voltage around the failsafe in my latest flight."
- "What happened in the five seconds before position was lost?"
- "Did any parameters differ from the airframe defaults in a way that matters for this crash?"
- "Which of my drones need maintenance? Is any motor or battery drifting?"

You don't need to name tools. Your agent sees everything FlightAssistant offers when it connects and picks
what it needs. The ones people mention most:

| Tool | What it does |
| --- | --- |
| `upload_local_log` | Upload a `.ulg` from your disk or SD card, wait until it is processed and return what was measured. *(only with this package)* |
| `flight_facts` | What was measured on a flight: phases, failsafes, limits passed, settings that differ from the defaults. |
| `query_telemetry` | Statistics or samples of any logged field, for any part of the flight. |
| `plot` | Render a PNG of a built-in view or any logged fields. |
| `vehicles` | Each vehicle compared with its own flight history: motors, packs, vibration. |

This package connects your editor to the hosted server at `https://mcp.flightassistant.app/mcp`. The tools come from
there, so you always have the current ones, and this package adds `upload_local_log`, which needs access to your disk.

### What the tools can change

Most tools only read. These don't, and your agent should use them only when you ask:

| Tool | Effect |
| --- | --- |
| `upload_local_log`, `upload_flight` | **Send** a `.ulg` flight log to your FlightAssistant account and start processing it. |
| The investigation tools | **Save** your agent's investigation of a flight, with its evidence and verdict, in your account. |

No tool can share, publish or delete anything.

### Claude Code plugin

This repository also includes a ready-to-use Claude Code plugin (`.claude-plugin/plugin.json`, `.mcp.json`, and the `flight-triage`, `tuning-audit` and `cli-workflow` skills):

```bash
claude --plugin-dir /path/to/flightassistant-clients
```

---

## Manual setup

Prefer to edit config files yourself? Create an API key (`fi_…`) in your
[dashboard](https://flightassistant.app/app) under **API keys & setup**, then pick a mode:

| | **Local** (recommended) | **Remote** |
| --- | --- | --- |
| Install | Runs via `npx` | Nothing to install |
| Reads `.ulg` files from your disk | Yes | No (upload by URL instead) |
| Endpoint | stdio | `https://mcp.flightassistant.app/mcp` |

<details>
<summary><b>Claude Code</b></summary>

Local:

```bash
claude mcp add flightassistant \
  -e FLIGHTASSISTANT_API_KEY=fi_your_key_here \
  -- npx -y @flightassistant/mcp
```

Remote:

```bash
claude mcp add --transport http flightassistant https://mcp.flightassistant.app/mcp \
  --header "Authorization: Bearer fi_your_key_here"
```

</details>

<details>
<summary><b>Claude Desktop</b> — <code>claude_desktop_config.json</code></summary>

```json
{
  "mcpServers": {
    "flightassistant": {
      "command": "npx",
      "args": ["-y", "@flightassistant/mcp"],
      "env": { "FLIGHTASSISTANT_API_KEY": "fi_your_key_here" }
    }
  }
}
```

</details>

<details>
<summary><b>Cursor</b> — <code>~/.cursor/mcp.json</code></summary>

Local:

```json
{
  "mcpServers": {
    "flightassistant": {
      "command": "npx",
      "args": ["-y", "@flightassistant/mcp"],
      "env": { "FLIGHTASSISTANT_API_KEY": "fi_your_key_here" }
    }
  }
}
```

Remote:

```json
{
  "mcpServers": {
    "flightassistant": {
      "url": "https://mcp.flightassistant.app/mcp",
      "headers": { "Authorization": "Bearer fi_your_key_here" }
    }
  }
}
```

</details>

<details>
<summary><b>OpenAI Codex</b> — <code>~/.codex/config.toml</code></summary>

Local:

```toml
[mcp_servers.flightassistant]
command = "npx"
args = ["-y", "@flightassistant/mcp"]

[mcp_servers.flightassistant.env]
FLIGHTASSISTANT_API_KEY = "fi_your_key_here"
```

Remote (export `FLIGHTASSISTANT_API_KEY` in your shell first):

```toml
[mcp_servers.flightassistant]
url = "https://mcp.flightassistant.app/mcp"
bearer_token_env_var = "FLIGHTASSISTANT_API_KEY"
```

</details>

<details>
<summary><b>Any other MCP client</b></summary>

Run `npx -y @flightassistant/mcp` as a stdio server with `FLIGHTASSISTANT_API_KEY` set, or connect to
`https://mcp.flightassistant.app/mcp` over Streamable HTTP with an `Authorization: Bearer <key>` header.

</details>

---

## Developer CLI

Looking for a standalone terminal or CI workflow (`analyze`, `report`, `findings`, `share`, `topics`)?
Install [`@flightassistant/cli`](../cli/README.md) (shares `~/.flightassistant/config.json` with MCP):

```bash
npm install -g @flightassistant/cli
fa analyze ~/logs/flight_42.ulg --min-severity high
```

### MCP server commands

| Command | Description |
| --- | --- |
| `setup` | Sign in and configure detected AI editors |
| `login` | Sign in and save an API key, without touching editor configs |
| `whoami` | Show the saved account and key prefix |
| `logout` | Remove the saved key from this machine |
| `serve` | Start the stdio MCP server (default when run with no command) |

| Option | Description |
| --- | --- |
| `--api-key <key>` | Use this key instead of the saved one or the environment |
| `--api-url <url>` | Override the API base URL |
| `--mcp-url <url>` | Override the hosted MCP URL |
| `-v`, `--version` / `-h`, `--help` | Version / help |

---

## Configuration

The API key is resolved in this order: `--api-key`, then `FLIGHTASSISTANT_API_KEY`, then the key saved by
`setup` or `login`.

| Variable | Description |
| --- | --- |
| `FLIGHTASSISTANT_API_KEY` | Personal API key (`fi_…`). Optional after `setup` or `login`. |
| `FLIGHTASSISTANT_API_URL` | API base URL. Only needed for self-hosted deployments. |
| `FLIGHTASSISTANT_MCP_URL` | MCP URL. By default `/mcp` on the same host as a self-hosted API. |

---

## Troubleshooting

**The tools don't show up in my editor.** Restart the editor after `setup`; most clients only read MCP
config at launch. If your editor wasn't detected, use the [manual setup](#manual-setup) for it.

**Your editor says "failed to connect" or "server exited".** The local server stops at launch when it has no
valid API key or cannot reach `https://mcp.flightassistant.app`. Run `npx -y @flightassistant/mcp setup`, check your
connection, then restart the editor.

**"Not authenticated" or 401 errors.** Run `npx -y @flightassistant/mcp whoami`. If no key is saved, or the
key was revoked, run `setup` again.

**"Could not be parsed as a PX4 ULog."** Only PX4 `.ulg` files are supported. ArduPilot `.bin` and `.tlog`
files aren't.

**The log is still being processed.** Large logs can take longer. Ask your agent to try again; the log is not uploaded twice.

**`npx` errors about the Node version.** Run `node -v`. FlightAssistant needs Node.js 20 or newer.

---

## Security & privacy

- Your API key is stored locally at `~/.flightassistant/config.json` with owner-only permissions (`0600`), and is
  sent only to FlightAssistant. `setup` does not write your key into editor config files.
- Remote MCP (`https://mcp.flightassistant.app/mcp`) supports **OAuth 2.1 with PKCE** (`/.well-known/oauth-protected-resource`) as well as personal `Authorization: Bearer fi_...` keys.
- Logs you analyze are uploaded to your FlightAssistant account so reports and plots appear in your
  dashboard. Note that `.ulg` files can contain GPS coordinates (`vehicle_gps_position`) and vehicle metadata,
  which are accessible to the AI client you connect.
- Revoke a key anytime from your dashboard. It stops working immediately. `logout` removes the local copy.

---

## Release notes

### 0.5.0

- `companion_path` now uploads every topic of the bag except camera, lidar and other bulk ones, smallest first, up to
  100 MB. Before, only the topics that the fixed checks read were kept.

### 0.4.0

- **Breaking:** `analyze_local_log` is now `upload_local_log`, because it uploads the log to your account. It returns
  what was measured (`flight_facts`) instead of the full report, so your agent works out the cause from the evidence.
- New: `companion_path` adds a ROS 2 bag or `.jsonl` log from the companion computer.
- A log you already uploaded with this tool is not uploaded again.
- When processing takes longer than the timeout, you get the flight ID instead of an error.

### 0.3.0

- Tools, prompts and instructions now come from the hosted server, so they no longer change only when you update
  this package.
- **Breaking:** the local server needs to reach `https://mcp.flightassistant.app` when it starts.
- Fixed: the server stopped at launch when an option such as `--api-key` came before the command.

### 0.2.0

- **Breaking:** removed the `compare_flights` tool and the `compare-flights` prompt and plugin skill.
  Multi-flight comparison now lives in the FlightAssistant web app and chat. To look at several flights
  from an agent, call `get_flight_report` on each one, or `get_vehicle` with `include_trends` for
  component trends across a vehicle's flights.
- The remote server now reports its real package version instead of a fixed `0.1.3`.

---

## Links

- [Website](https://flightassistant.app) · [Setup guide](https://flightassistant.app/mcp) ·
  [Sample report](https://flightassistant.app/sample) · [FAQ](https://flightassistant.app/faq)
- Questions or feedback? See the [FAQ](https://flightassistant.app/faq).

PX4 is a trademark of the Linux Foundation. FlightAssistant is not affiliated with the PX4 project.

[Apache-2.0](../LICENSE)
