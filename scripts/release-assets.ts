import fs from "node:fs";
import path from "node:path";

/**
 * The files a release attaches for a new install: docker-compose.yml and .env.example (as `env.example`: a release
 * asset cannot start with a dot), both naming that release's image, so what people download matches the image they
 * run. The quick start downloads them from releases/latest/download.
 *
 *   node --experimental-strip-types scripts/release-assets.ts v1.9.7 <out-dir>
 */

const COMPOSE_IMAGE = /^( {4}image: ghcr\.io\/cky008\/cpe-dash:\$\{FENGSUI_IMAGE_TAG:-)1(\})$/m;
const ENV_TAG = /^FENGSUI_IMAGE_TAG=1$/m;

function version(tag: string): string {
  const match = /^v(\d+\.\d+\.\d+)$/.exec(tag);
  if (!match?.[1]) throw new Error(`Not a release tag: ${tag}`);
  return match[1];
}

/** docker-compose.yml with this release's version as the image tag's default. */
export function pinCompose(compose: string, tag: string): string {
  if (!COMPOSE_IMAGE.test(compose)) throw new Error("docker-compose.yml: no image line with ${FENGSUI_IMAGE_TAG:-1}");
  return compose.replace(COMPOSE_IMAGE, `$1${version(tag)}$2`);
}

/** .env.example with FENGSUI_IMAGE_TAG set to this release's version. */
export function pinEnv(env: string, tag: string): string {
  if (!ENV_TAG.test(env)) throw new Error(".env.example: no FENGSUI_IMAGE_TAG=1 line");
  return env.replace(ENV_TAG, `FENGSUI_IMAGE_TAG=${version(tag)}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  const [tag = "", out = ""] = process.argv.slice(2);
  try {
    if (!out) throw new Error("usage: release-assets.ts vX.Y.Z <out-dir>");
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, "docker-compose.yml"), pinCompose(fs.readFileSync("docker-compose.yml", "utf8"), tag));
    fs.writeFileSync(path.join(out, "env.example"), pinEnv(fs.readFileSync(".env.example", "utf8"), tag));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
