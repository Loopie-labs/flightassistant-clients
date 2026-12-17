/**
 * Lightweight zero-dependency ANSI styling and table formatting helpers.
 */

const ANSI_REGEX = /\x1b\[[0-9;]*m/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_REGEX, "");
}

export interface Styler {
  readonly enabled: boolean;
  bold(text: string): string;
  dim(text: string): string;
  red(text: string): string;
  yellow(text: string): string;
  cyan(text: string): string;
  green(text: string): string;
  magenta(text: string): string;
  gray(text: string): string;
  severityBadge(severity: string): string;
}

export interface ColorDetectionOptions {
  noColor?: boolean;
  isTty?: boolean;
  env?: NodeJS.ProcessEnv;
  format?: "human" | "json" | "markdown";
  hasOutFile?: boolean;
}

export function shouldUseColor(options: ColorDetectionOptions): boolean {
  const env = options.env ?? process.env;
  if (options.noColor) return false;
  if (options.hasOutFile) return false;
  if (options.format && options.format !== "human") return false;
  if (env.NO_COLOR !== undefined) return false;
  if (env.TERM === "dumb") return false;
  if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== "" && env.FORCE_COLOR !== "0") {
    return true;
  }
  return Boolean(options.isTty);
}

function wrap(enabled: boolean, code: string, text: string): string {
  if (!enabled) return text;
  return `\x1b[${code}m${text}\x1b[0m`;
}

export function createStyler(enabled: boolean): Styler {
  const styler: Styler = {
    enabled,
    bold: (t) => wrap(enabled, "1", t),
    dim: (t) => wrap(enabled, "2", t),
    red: (t) => wrap(enabled, "31", t),
    yellow: (t) => wrap(enabled, "33", t),
    cyan: (t) => wrap(enabled, "36", t),
    green: (t) => wrap(enabled, "32", t),
    magenta: (t) => wrap(enabled, "35", t),
    gray: (t) => wrap(enabled, "90", t),
    severityBadge: (severity: string) => {
      const upper = severity.toUpperCase();
      const label = `[${upper}]`;
      if (!enabled) return label;
      switch (severity.toLowerCase()) {
        case "critical":
          return `\x1b[1;31m${label}\x1b[0m`;
        case "high":
          return `\x1b[31m${label}\x1b[0m`;
        case "medium":
          return `\x1b[33m${label}\x1b[0m`;
        case "low":
        case "warning":
          return `\x1b[36m${label}\x1b[0m`;
        default:
          return `\x1b[90m${label}\x1b[0m`;
      }
    },
  };
  return styler;
}

function padCell(value: string, width: number): string {
  const visible = stripAnsi(value).length;
  if (visible >= width) return value;
  return value + " ".repeat(width - visible);
}

export function formatTable(headers: string[], rows: string[][], styler: Styler): string {
  const widths = headers.map((h) => stripAnsi(h).length);
  for (const row of rows) {
    for (let i = 0; i < headers.length; i++) {
      const cellLen = stripAnsi(row[i] ?? "").length;
      if (cellLen > widths[i]) {
        widths[i] = cellLen;
      }
    }
  }

  const lines: string[] = [];
  const headerLine = headers
    .map((h, i) => (i === headers.length - 1 ? h : padCell(h, widths[i])))
    .join("  ");
  lines.push(styler.bold(styler.dim(headerLine)));

  for (const row of rows) {
    const rowLine = headers
      .map((_, i) => {
        const val = row[i] ?? "";
        return i === headers.length - 1 ? val : padCell(val, widths[i]);
      })
      .join("  ");
    lines.push(rowLine);
  }
  return lines.join("\n") + "\n";
}
