import { readFileSync } from "node:fs";
import type { Plugin } from "esbuild";
import { REST_ROUTES } from "../src/operations/routes.ts";

/**
 * The console's build serves `src/operations/routes.ts` as the constant it evaluates to: the routes'
 * methods and paths, without the operation registry behind them (whose MCP descriptions and API
 * reference lines the console never shows). test/operations.test.ts checks the constant against the
 * module and that a bundle of the client holds no word of the registry.
 */

export function routesModuleSource(): string {
  return `export const REST_ROUTES = ${JSON.stringify(REST_ROUTES)};\n`;
}

export const OPERATION_ROUTES_PLUGIN: Plugin = {
  name: "operation-routes",
  setup(build) {
    build.onLoad({ filter: /[\\/]src[\\/]operations[\\/]routes\.ts$/ }, () => ({ contents: routesModuleSource(), loader: "js" }));
  },
};

/**
 * The browser-only demo has no MCP endpoint or API reference. Let esbuild remove their literal
 * metadata before bundling, retaining the actual registry, input readers, permissions and handlers.
 * The operation tests load the built registry and compare every route with the daemon's.
 */
export const DEMO_OPERATIONS_PLUGIN: Plugin = {
  name: "demo-rest-only",
  setup(build) {
    build.onLoad({ filter: /[\\/]src[\\/]operations[\\/](access|cellular-settings|daemon|lan|reads|router|sms)\.ts$/ }, ({ path }) => {
      const contents = readFileSync(path, "utf8")
        .replace(/^(    mcp: )(?=\{)/gm, "$1undefined && ")
        .replace(/((?:^      |, )summary: )(?=\{)/gm, "$1undefined && ")
        .replace(/((?:^      |, )example: )(?=['"\x60])/gm, "$1undefined && ");
      return { contents, loader: "ts" };
    });
  },
};
