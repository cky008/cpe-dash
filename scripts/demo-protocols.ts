import path from "node:path";
import type { Plugin } from "esbuild";

/** Static demo only. A CLI run and the daemon always keep every driver. */
export const DEMO_PROTOCOLS_PLUGIN: Plugin = {
  name: "demo-protocols",
  setup(builder) {
    builder.onResolve({ filter: /^\.\/brand-protocols\.ts$/ }, args => {
      if (args.importer !== path.resolve("src/drivers/brands.ts")) return;
      return { path: path.resolve("web/src/demo/brand-protocols.ts") };
    });
  },
};
