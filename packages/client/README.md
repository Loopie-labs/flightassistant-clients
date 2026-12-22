# `@flightassistant/client`

Typed client for the [FlightAssistant API](../../docs/public-api.md), with no dependencies. The CLI and the MCP package are built on it.

```ts
import { FlightAssistantClient, validateLocalULogFile } from "@flightassistant/client";

const client = new FlightAssistantClient({
  baseUrl: "https://api.flightassistant.app/v1",
  apiKey: process.env.FLIGHTASSISTANT_API_KEY!,
  userAgent: "my-tool/1.0",
});

const log = await validateLocalULogFile("flight.ulg");
const { id } = await client.uploadLocalFile(log.resolvedPath, log.sizeBytes);
await client.waitForFlightReady(id);
console.log((await client.getFlightReport(id)).verdict);
```

It also has the saved login that the CLI and MCP package share: `loadCredentials`, `saveCredentials` and `runBrowserLogin`, stored in `~/.flightassistant/config.json` and readable only by you.
