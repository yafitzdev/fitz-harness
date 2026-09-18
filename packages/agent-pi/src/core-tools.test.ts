import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  BUNDLED_WEB_ACCESS_PACKAGE,
  bundledWebAccessExtensionDir,
  FITZ_CORE_TOOL_SUMMARIES,
  isBundledCorePiPackage,
} from "./core-tools.js";

describe("Fitz core tools", () => {
  it("resolves the pinned web suite from the application dependency graph", async () => {
    const manifest = JSON.parse(await readFile(join(bundledWebAccessExtensionDir(), "package.json"), "utf8"));
    expect(manifest).toMatchObject({ name: BUNDLED_WEB_ACCESS_PACKAGE, version: "0.18.0" });
    expect(FITZ_CORE_TOOL_SUMMARIES.map((tool) => tool.name)).toEqual(expect.arrayContaining([
      "browser", "web_search", "source_check", "fetch_content", "get_search_content", "tool_search",
    ]));
  });

  it("recognizes registry and versioned npm forms of the bundled package", () => {
    expect(isBundledCorePiPackage("pi-web-access")).toBe(true);
    expect(isBundledCorePiPackage("npm:pi-web-access")).toBe(true);
    expect(isBundledCorePiPackage("npm:pi-web-access@0.18.0")).toBe(true);
    expect(isBundledCorePiPackage("pi-other-extension")).toBe(false);
  });
});
