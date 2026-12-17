---
name: tuning-audit
description: Audit PX4 vibration, control, estimator, and parameter tuning on a ready flight using FlightAssistant MCP tools.
---

# PX4 Tuning & Health Audit

1. Call `get_flight_report` and `param_intelligence` for the target `flight_id`.
2. Run `signal_anomaly_scan` (`aspect: "all"`, `armed_only: true`) to detect vibration, control, or estimator outliers and step-shifts.
3. Use `topic_stats` on key topics (e.g. `vehicle_attitude_setpoint`, `vehicle_rates_setpoint`, `sensor_gyro`, `battery_status`) to quantify p50/p95 behavior.
4. Call `plot` to render relevant recipes or custom topic traces.
5. Ground any parameter tuning recommendations in `static_parameter_search`.
