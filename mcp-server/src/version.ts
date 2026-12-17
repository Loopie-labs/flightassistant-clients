import fs from "node:fs";

/** The published package version, read from package.json next to the build output. */
export const PACKAGE_VERSION: string = (() => {
  try {
    const pkg = JSON.parse(
      fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")
    ) as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
})();
