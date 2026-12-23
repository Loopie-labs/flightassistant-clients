---
name: tuning-audit
description: Audit PX4 vibration, control, estimator, and parameter tuning on a flight using FlightAssistant MCP tools.
---

# PX4 Tuning Audit

1. Call `flight_facts` for the flight. If the log is still on this computer, `upload_local_log` uploads it and returns the same facts.
2. Call `control_analysis` for how well the vehicle followed its rate and attitude setpoints, and `parameters` for the settings that differ from the defaults.
3. Check what stands out with `query_telemetry` (find fields with `list_topics`) and `plot`.
4. Recommend a parameter change only when a measurement supports it. Name the parameter, its current value, the measurement, and what to look for on the next flight.

The server's instructions describe the current tools and the rules for evidence. Where they differ from this skill, follow the server.
