import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

/**
 * No module imports itself through others, counting `import type` too. A type-only cycle costs
 * nothing at run time, but it is a layer that points the wrong way (a driver that needs the
 * scheduler for a type), and the first value import along it becomes an order-of-loading bug. The
 * types the layers share live in `src/router-contract.ts` and `src/device-states.ts`.
 */

const ROOTS = ["src", "web/src", "web/site", "scripts"];

function sources(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? sources(full) : entry.name.endsWith(".ts") ? [full] : [];
  });
}

/** Every relative module specifier in a file: imports, `import type`, re-exports and dynamic imports. */
function specifiers(text: string): string[] {
  const found = [
    ...text.matchAll(/\b(?:import|export)\s+(?:type\s+)?(?:[^;"']*?\sfrom\s+)?["'](\.[^"']+)["']/g),
    ...text.matchAll(/\bimport\(\s*["'](\.[^"']+)["']\s*\)/g),
  ];
  return found.map((match) => match[1] ?? "");
}

/** The import graph of the repository's own TypeScript, file by file. */
function importGraph(): Map<string, string[]> {
  const files = ROOTS.flatMap(sources).map((file) => path.normalize(file));
  const known = new Set(files);
  return new Map(
    files.map((file) => {
      const text = fs.readFileSync(file, "utf8");
      const targets = specifiers(text)
        .map((spec) => path.normalize(path.join(path.dirname(file), spec)))
        .filter((target) => known.has(target));
      return [file, [...new Set(targets)]];
    })
  );
}

/** The groups of files that reach each other (Tarjan's strongly connected components with more than one file, or a file that imports itself). */
function cycles(graph: ReadonlyMap<string, ReadonlyArray<string>>): string[][] {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const found: string[][] = [];
  let next = 0;
  const visit = (file: string): void => {
    index.set(file, next);
    low.set(file, next);
    next += 1;
    stack.push(file);
    onStack.add(file);
    for (const target of graph.get(file) ?? []) {
      if (!index.has(target)) {
        visit(target);
        low.set(file, Math.min(low.get(file) ?? 0, low.get(target) ?? 0));
      } else if (onStack.has(target)) {
        low.set(file, Math.min(low.get(file) ?? 0, index.get(target) ?? 0));
      }
    }
    if (low.get(file) !== index.get(file)) return;
    const group: string[] = [];
    let member: string | undefined;
    do {
      member = stack.pop();
      if (member === undefined) break;
      onStack.delete(member);
      group.push(member);
    } while (member !== file);
    if (group.length > 1 || (graph.get(file) ?? []).includes(file)) found.push(group.sort());
  };
  for (const file of graph.keys()) if (!index.has(file)) visit(file);
  return found;
}

describe("the import graph", () => {
  it("has no cycle, type imports included", () => {
    const graph = importGraph();
    assert.ok(graph.size > 100, "the graph found the sources");
    assert.deepEqual(cycles(graph), []);
  });

  it("finds a cycle that runs through type imports alone", () => {
    const graph = new Map([
      ["a.ts", ["b.ts"]],
      ["b.ts", ["c.ts"]],
      ["c.ts", ["a.ts"]],
      ["d.ts", ["a.ts"]],
    ]);
    assert.deepEqual(cycles(graph), [["a.ts", "b.ts", "c.ts"]]);
    assert.deepEqual(specifiers('import type { A } from "./a.ts";\nexport type { B } from "../b.ts";\nconst c = await import("./c.ts");'), ["./a.ts", "../b.ts", "./c.ts"]);
  });
});
