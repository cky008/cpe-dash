import fs from "node:fs";
import path from "node:path";

/**
 * The files a release attaches for a new install: docker-compose.yml and .env.example (as `env.example`: a release
 * asset cannot start with a dot). They follow the newest release (`latest`), so an install is upgraded by a pull and
 * nothing in it has to be edited. The quick start downloads them from releases/latest/download.
 *
 *   node --experimental-strip-types scripts/release-assets.ts v1.9.7 <out-dir>
 */

/** The image line and the tag line the files must carry, so a change to either cannot reach a release unnoticed. */
const COMPOSE_IMAGE = /^ {4}image: ghcr\.io\/cky008\/cpe-dash:\$\{FENGSUI_IMAGE_TAG:-latest\}$/m;
const ENV_TAG = /^FENGSUI_IMAGE_TAG=latest$/m;

/** Throws unless `tag` is a release's (`vX.Y.Z`) and the two files name the newest release. */
export function checkReleaseFiles(compose: string, env: string, tag: string): void {
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error(`Not a release tag: ${tag}`);
  if (!COMPOSE_IMAGE.test(compose)) throw new Error("docker-compose.yml: no image line with ${FENGSUI_IMAGE_TAG:-latest}");
  if (!ENV_TAG.test(env)) throw new Error(".env.example: no FENGSUI_IMAGE_TAG=latest line");
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  const [tag = "", out = ""] = process.argv.slice(2);
  try {
    if (!out) throw new Error("usage: release-assets.ts vX.Y.Z <out-dir>");
    const compose = fs.readFileSync("docker-compose.yml", "utf8");
    const env = fs.readFileSync(".env.example", "utf8");
    checkReleaseFiles(compose, env, tag);
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, "docker-compose.yml"), compose);
    fs.writeFileSync(path.join(out, "env.example"), env);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
