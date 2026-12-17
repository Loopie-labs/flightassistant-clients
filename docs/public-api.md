# FlightAssistant Public API (v1)

The API lets scripts, CI pipelines, and integrations (such as the CLI and MCP server)
use FlightAssistant without a browser session. It returns deterministic
analysis results directly.

- **Base URL:** `https://api.flightassistant.app/v1` (or your self-hosted base URL via `FLIGHTASSISTANT_API_URL`)
- **Spec:** `GET /v1/openapi.json` (OpenAPI 3.1), interactive docs at `/v1/docs`

## Authentication

Create a key in the web app: **Settings → API keys → Create key**. The key
(`fi_...`) is shown once; only its SHA-256 hash is stored (`public.api_keys`).
Send it as a bearer token:

```bash
export FI_KEY=fi_...
curl -H "Authorization: Bearer $FI_KEY" https://api.example.com/v1/flights
```

A key acts on behalf of the user who created it across `/v1` API endpoints.
Revoking a key in Settings takes effect promptly (within ~30 s).

## Walkthrough with curl

```bash
API=https://api.example.com/v1
AUTH="Authorization: Bearer $FI_KEY"

# 1a. Small logs (< 100 MB through Cloudflare): upload directly.
curl -s -H "$AUTH" -F "file=@flight.ulg" $API/flights
# → 202 {"id": "8f0c...", "status": "processing", ...}

# 1b. Any size: ask for a presigned upload URL, PUT the file, then process.
curl -s -H "$AUTH" -H "Content-Type: application/json" \
  -d "{\"filename\": \"flight.ulg\", \"size\": $(stat -f%z flight.ulg)}" $API/flights
# → 201 {"id": "...", "status": "awaiting_upload", "upload": {"url": "https://...", "method": "PUT", ...}}
curl -s -X PUT -H "Content-Type: application/octet-stream" --upload-file flight.ulg "$UPLOAD_URL"
curl -s -X POST -H "$AUTH" $API/flights/$ID/process

# 1c. A log already in allowed storage: pass its URL.
curl -s -H "$AUTH" -H "Content-Type: application/json" -d '{"url": "https://..."}' $API/flights

# 2. Poll until status is "ready" (or "failed", with `error`).
curl -s -H "$AUTH" $API/flights/$ID

# 3. Read the analysis.
curl -s -H "$AUTH" $API/flights/$ID/report
curl -s -H "$AUTH" "$API/flights/$ID/topics?search=battery"
curl -s -H "$AUTH" "$API/flights/$ID/topics/battery_status?fields=voltage_v,current_a&max_points=500"

# 4. Render a plot; the returned URL needs no credentials until it expires.
curl -s -H "$AUTH" $API/plot-recipes
curl -s -H "$AUTH" -H "Content-Type: application/json" -d '{"recipe": "battery_power"}' $API/flights/$ID/plots
curl -s -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"topic": "vehicle_local_position", "fields": ["z", "vz"]}' $API/flights/$ID/plots
```

## Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/flights` | Your flights, newest first (web-app uploads included) |
| `POST` | `/flights` | Create a flight: multipart `file`, JSON `{url}`, or JSON `{filename, size}` for a presigned upload |
| `GET` | `/flights/{id}` | Status (`awaiting_upload`, `processing`, `ready`, `failed`) and metadata |
| `POST` | `/flights/{id}/process` | Start processing after a presigned upload; retries a failed flight |
| `GET` | `/flights/{id}/report` | Verdict, ranked findings with evidence, recommended actions, coverage gaps |
| `GET` | `/flights/{id}/topics?search=` | Logged topics and their fields |
| `GET` | `/flights/{id}/topics/{topic}` | Column-oriented data, evenly downsampled (`fields`, `max_points`, `start_us`, `end_us`) |
| `POST` | `/flights/{id}/plots` | Render a PNG from a recipe or a topic's fields; returns a signed URL |
| `GET` | `/flights/{id}/plots/{plot}.png` | The image (signed URL or normal auth) |
| `GET` | `/plot-recipes` | Available plot recipes |

`{topic}` is a topic id from the topic list (`vehicle_status_0`), or a bare
name (`vehicle_status`) for its first instance. Timestamps are microseconds.

## Processing and retention

`POST /flights` returns immediately; conversion and the deterministic report run in
the background. Raw `.ulg` uploads are deleted 14 days after upload; derived
reports remain available until deleted by the user. If cached session artifacts
expire before a subsequent query, the next read restores them as needed and
report/topic/plot reads answer `409 flight_not_ready` with `Retry-After` until ready.

API flights appear under your account in the web dashboard alongside browser uploads.

## Errors, plans, and limits

Errors are `{"error": {"code": "...", "message": "..."}}` with a matching HTTP
status. Notable codes: `unauthorized` (401), `upgrade_required` (403, e.g.
fleet health on the Free plan), `not_found` (404, also for other users' flights),
`flight_not_ready` / `flight_failed` (409), `invalid_request` (422),
`rate_limited`, `daily_limit_exceeded`, and `monthly_limit_exceeded` (429, with
`Retry-After`).

| Limit | Free | Team |
| --- | --- | --- |
| Flights per UTC month | 20 | Custom per design partner |
| Requests per minute, per key | 60 | 60 |
| Log size | 512 MB | 512 MB |
| Raw `.ulg` retention | 14 days (derived reports kept) | 14 days |
| Fleet health & drift analytics | Upgrade required (`403`) | Included |
| Active keys per user | 10 | 10 |

## Versioning

Breaking changes go into a new API version (`/v2`), not `/v1`.
