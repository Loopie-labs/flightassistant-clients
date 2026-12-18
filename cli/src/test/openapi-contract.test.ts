import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

interface OpenApiSpec {
  openapi: string;
  paths: Record<string, Record<string, unknown>>;
  components?: {
    schemas?: Record<string, { properties?: Record<string, unknown> }>;
  };
}

const here = dirname(fileURLToPath(import.meta.url));
const specPath = resolve(here, "../../../contracts/openapi.v1.json");
const spec = JSON.parse(readFileSync(specPath, "utf8")) as OpenApiSpec;

describe("OpenAPI v1 contract", () => {
  it("contains every /v1 endpoint and method called by CLI and MCP clients", () => {
    assert.ok(spec.openapi.startsWith("3.1"));

    const expectedRoutes: Array<[string, string[]]> = [
      ["/flights", ["get", "post"]],
      ["/flights/{flight_id}", ["get", "patch", "delete"]],
      ["/flights/{flight_id}/process", ["post"]],
      ["/flights/{flight_id}/report", ["get"]],
      ["/flights/{flight_id}/topics", ["get"]],
      ["/flights/{flight_id}/topics/{topic}", ["get"]],
      ["/flights/{flight_id}/plots", ["post"]],
      ["/flights/{flight_id}/plots/composite", ["post"]],
      ["/flights/{flight_id}/plots/compare", ["post"]],
      ["/flights/{flight_id}/plots/{plot_file}", ["get"]],
      ["/flights/{flight_id}/query", ["post"]],
      ["/flights/{flight_id}/decode", ["post"]],
      ["/flights/{flight_id}/forensic/{action}", ["post"]],
      ["/flights/{flight_id}/shares", ["get", "post"]],
      ["/flights/{flight_id}/shares/{token}", ["delete"]],
      ["/flights/{flight_id}/findings/{finding_id}/feedback", ["put", "delete"]],
      ["/flights/{flight_id}/vehicle", ["put"]],
      ["/flights/compare", ["post"]],
      ["/flights/search", ["post"]],
      ["/plot-recipes", ["get"]],
      ["/account", ["get"]],
      ["/fleet", ["get"]],
      ["/fleet/digest", ["get"]],
      ["/fleet/digest/send", ["post"]],
      ["/flights/{flight_id}/companion", ["post"]],
      ["/vehicles", ["get"]],
      ["/vehicles/{vehicle_id}", ["get", "patch"]],
      ["/vehicles/{vehicle_id}/trends", ["get"]],
      ["/vehicles/{vehicle_id}/health", ["get"]],
      ["/vehicles/{vehicle_id}/maintenance", ["get", "post"]],
      ["/vehicles/{vehicle_id}/maintenance/{event_id}", ["delete"]],
    ];

    for (const [path, methods] of expectedRoutes) {
      const pathOps = spec.paths[path];
      assert.ok(pathOps, `Missing OpenAPI path: ${path}`);
      for (const method of methods) {
        assert.ok(pathOps[method], `Missing OpenAPI method ${method.toUpperCase()} on ${path}`);
      }
    }
  });

  it("exposes expected client response schemas and properties", () => {
    const schemas = spec.components?.schemas ?? {};
    const expectedProps: Record<string, string[]> = {
      Flight: ["id", "status", "filename", "source", "created_at", "links", "upload"],
      FlightReport: ["flight_id", "verdict", "summary", "findings", "coverage", "recommended_actions", "boundary"],
      FleetOverview: ["summary", "vehicles", "alerts"],
      FleetDigestResponse: ["event", "badge", "summary", "alerts", "markdown"],
      AccountStatus: ["user_id", "plan", "fleet_health_enabled", "limits", "usage"],
      ErrorResponse: ["error"],
    };

    for (const [schemaName, props] of Object.entries(expectedProps)) {
      const schema = schemas[schemaName];
      assert.ok(schema, `Missing schema: ${schemaName}`);
      for (const prop of props) {
        assert.ok(schema.properties && prop in schema.properties, `Missing property ${schemaName}.${prop}`);
      }
    }
  });
});
