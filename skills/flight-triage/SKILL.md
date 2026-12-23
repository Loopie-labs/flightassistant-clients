---
name: flight-triage
description: Investigate a PX4 .ulg flight log with the FlightAssistant MCP tools. Use when the user asks to analyze a flight log, investigate a crash, or explain a failsafe.
---

# PX4 Flight Triage

1. **Get the flight.**
   - A `.ulg` on this computer: call `upload_local_log`. It uploads the log to the user's account, waits, and returns the flight ID and its facts. Pass `companion_path` if there is a ROS 2 bag or `.jsonl` of the same flight.
   - A flight already in the account: find it with `list_flights`, then call `flight_facts`.
2. **Investigate it.** If the server offers the `investigate_flight` prompt or investigation tools, follow them. Otherwise start from `flight_facts` and check each possible cause with `flight_events`, `query_telemetry`, `parameters` and `plot`.
3. **Answer** with the cause, the evidence for it (field, value, time in seconds), and what would rule it out.

The server's instructions describe the current tools and the rules for evidence. Where they differ from this skill, follow the server.

## Evidence rules
- The tools return measurements, not causes. The cause is your conclusion, so say how sure you are.
- What was not logged was **not evaluated**. Never report it as healthy.
- Never call Return-to-Launch (RTL) a failsafe unless PX4 reported a failsafe.
