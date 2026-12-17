# `@flightassistant/client`

Shared zero-dependency helpers for FlightAssistant Node.js clients (`@flightassistant/cli` and `@flightassistant/mcp`):

- Credential storage (`~/.flightassistant/config.json` with `0600` permissions)
- Loopback browser OAuth-style login (`runBrowserLogin`)
- Local PX4 `.ulg` file validation (`validateLocalULogFile`, `ULOG_MAGIC`, `MAX_ULOG_BYTES`)
