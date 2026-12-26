# syntax=docker/dockerfile:1

FROM --platform=$BUILDPLATFORM node:22-trixie-slim AS builder

WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json tsconfig.json ./
COPY packages/core/package.json ./packages/core/
COPY packages/control/package.json ./packages/control/
COPY packages/runner/package.json ./packages/runner/
COPY packages/harness-libfx/package.json ./packages/harness-libfx/
COPY packages/cli/package.json ./packages/cli/
COPY packages/ui/package.json ./packages/ui/
COPY packages/design-system/package.json ./packages/design-system/

RUN npm ci

COPY scripts/build-notebooks-ui.mjs ./scripts/build-notebooks-ui.mjs
RUN node scripts/build-notebooks-ui.mjs --out /tmp/notebooks-ui-dist

COPY packages/README.md ./packages/README.md
COPY packages/core ./packages/core
COPY packages/control ./packages/control
COPY packages/runner ./packages/runner
COPY packages/harness-libfx ./packages/harness-libfx
COPY packages/cli ./packages/cli
COPY packages/ui ./packages/ui
COPY packages/design-system ./packages/design-system
COPY plugins ./plugins
COPY examples ./examples
COPY README.md agent-setup.txt SECURITY.md CONTRIBUTING.md releases.json ./
COPY docs/manifest.json ./docs/manifest.json
COPY docs/index.md docs/changelog.md docs/writing-docs.md ./docs/
COPY docs/tutorials ./docs/tutorials
COPY docs/how-to ./docs/how-to
COPY docs/reference ./docs/reference
COPY docs/explanation ./docs/explanation
COPY docs/assets/screenshots ./docs/assets/screenshots

RUN rm -rf packages/control/src/plugins/notebooks/jupyter-ui/dist \
  && npm run build:ui \
  && rm -rf packages/*/node_modules

FROM node:22-trixie-slim AS deps

WORKDIR /app

COPY package.json package-lock.json ./
COPY packages/core/package.json ./packages/core/
COPY packages/control/package.json ./packages/control/
COPY packages/runner/package.json ./packages/runner/
COPY packages/harness-libfx/package.json ./packages/harness-libfx/
COPY packages/cli/package.json ./packages/cli/
COPY packages/ui/package.json ./packages/ui/
COPY packages/design-system/package.json ./packages/design-system/

RUN npm ci --omit=dev \
  && test -z "$(find packages -maxdepth 2 -name node_modules)"

FROM node:22-trixie-slim AS runtime

RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates curl openssh-client \
  && rm -rf /var/lib/apt/lists/* \
  && groupmod -n thermite node \
  && usermod -l thermite -d /var/lib/thermite -s /usr/sbin/nologin node \
  && mkdir -p /var/lib/thermite/data /var/lib/thermite/nats /var/lib/thermite/control/requests /etc/thermite \
  && chown -R thermite:thermite /var/lib/thermite

WORKDIR /app

ENV NODE_ENV=production \
    THERMITE_HOST=0.0.0.0 \
    THERMITE_PORT=8800 \
    THERMITE_DATA_DIR=/var/lib/thermite/data \
    THERMITE_SECRET_KEY_PATH=/etc/thermite/secret.key \
    THERMITE_NATS_CONFIG_PATH=/var/lib/thermite/nats/users.conf \
    THERMITE_PLUGINS_DIR=/app/plugins

COPY --from=builder /app/package.json ./package.json
COPY --from=deps /app/node_modules ./node_modules
COPY --from=builder /app/packages/README.md ./packages/README.md
COPY --from=builder /app/packages/core ./packages/core
COPY --from=builder /app/packages/control ./packages/control
COPY --from=builder /app/packages/runner ./packages/runner
COPY --from=builder /app/packages/harness-libfx ./packages/harness-libfx
COPY --from=builder /app/packages/cli ./packages/cli
COPY --from=builder /app/packages/ui ./packages/ui
COPY --from=builder /app/packages/design-system ./packages/design-system
COPY --from=builder /tmp/notebooks-ui-dist ./packages/control/src/plugins/notebooks/jupyter-ui/dist
COPY --from=builder /app/plugins ./plugins
COPY --from=builder /app/examples ./examples
COPY --from=builder /app/README.md ./README.md
COPY --from=builder /app/agent-setup.txt ./agent-setup.txt
COPY --from=builder /app/SECURITY.md ./SECURITY.md
COPY --from=builder /app/CONTRIBUTING.md ./CONTRIBUTING.md
COPY --from=builder /app/releases.json ./releases.json
COPY --from=builder /app/docs/manifest.json ./docs/manifest.json
COPY --from=builder /app/docs/index.md /app/docs/changelog.md /app/docs/writing-docs.md ./docs/
COPY --from=builder /app/docs/tutorials ./docs/tutorials
COPY --from=builder /app/docs/how-to ./docs/how-to
COPY --from=builder /app/docs/reference ./docs/reference
COPY --from=builder /app/docs/explanation ./docs/explanation
COPY --from=builder /app/docs/assets/screenshots ./docs/assets/screenshots

USER thermite

EXPOSE 8800

HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=6 \
  CMD grep -qa 'packages/runner/' /proc/1/cmdline && exit 0; curl -fsS http://127.0.0.1:8800/v1/health >/dev/null || exit 1

CMD ["node", "--experimental-strip-types", "--disable-warning=ExperimentalWarning", "packages/control/src/bin.ts"]
