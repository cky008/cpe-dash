# 烽燧 FengSui (cpe-dash) — zero-runtime-dependency daemon + offline web dashboard.
#
# Stage 1 compiles TypeScript and the web bundle on the build platform (its output is plain JS/CSS,
# identical for every architecture); stage 2 is the runtime: Node LTS, dist/ and locales/ only — no
# node_modules, no shell scripts, running as the unprivileged `node` user (uid 1000).

# The base image is pinned by digest (a tag can be repointed upstream); Dependabot proposes updates
FROM --platform=$BUILDPLATFORM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json tsconfig.web.json ./
COPY src ./src
COPY web ./web
COPY locales ./locales
COPY scripts/build-web.ts scripts/brand.ts scripts/brand-icon.ts scripts/demo-protocols.ts scripts/operation-routes.ts scripts/web-app.ts ./scripts/
COPY LICENSE THIRD_PARTY_NOTICES.md ./
# The type declarations (.d.ts) are for code importing the package, never for the running daemon
RUN npm run build && find dist -name '*.d.ts' -delete

FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS runtime
LABEL org.opencontainers.image.title="cpe-dash (烽燧 FengSui)" \
      org.opencontainers.image.description="Self-hosted 4G / 5G router console: RF telemetry, band/cell locking, SMS centre and MCP server for Huawei, ZTE, TP-Link and more (protocol verified on Huawei H168-383, 14 features on Huawei H165-383, 4 on ZTE MC8512)" \
      org.opencontainers.image.source="https://github.com/cky008/cpe-dash" \
      org.opencontainers.image.licenses="PolyForm-Noncommercial-1.0.0"
ENV NODE_ENV=production \
    WEB_HOST=0.0.0.0 \
    WEB_PORT=18384 \
    STATE_FILE=/app/data/state.json
WORKDIR /app
# The base image is pinned by digest, so its Alpine packages only get their security fixes here, at build time
# (CI's CVE scan fails on a fixable HIGH or CRITICAL one). The runtime needs node alone: the base image's npm and npx
# are never used, yet they count in a vulnerability scan and are tools for whoever gets a shell in the container
RUN apk upgrade --no-cache && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-*
COPY package.json ./
COPY LICENSE THIRD_PARTY_NOTICES.md ./
COPY --from=build /src/dist ./dist
COPY locales ./locales
# Which build this is, for GET /api/health (src/version.ts): --build-arg BUILD_COMMIT=<commit>; without it, "unknown"
ARG BUILD_COMMIT=""
RUN printf '{"commit":"%s","builtAtIso":"%s"}\n' "$BUILD_COMMIT" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > build.json
# The data directory holds only AES-256-GCM encrypted files written 0600; keep the directory private too
RUN mkdir -p /app/data && chown node:node /app/data && chmod 0700 /app/data
USER node
EXPOSE 18384
VOLUME ["/app/data"]
# GET /api/health needs no login; busybox wget ships with the Alpine base (no extra package, no JS)
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${WEB_PORT}/api/health" || exit 1
# The daemon handles SIGTERM itself: queued CPE work answers 503, the in-flight session logs out,
# encrypted stores flush, and it exits within 12 s whatever happens. docker-compose.yml gives it 15 s
# (stop_grace_period); with plain `docker run`, pass `--stop-timeout 15` (Docker's default is 10 s).
STOPSIGNAL SIGTERM
# Source maps on: a stack trace in the log names the TypeScript file and line, not the compiled JavaScript's
CMD ["node", "--enable-source-maps", "dist/cli.js", "serve"]
