# syntax=docker/dockerfile:1.7
ARG NODE_IMAGE=node:22-bookworm-slim
ARG BUILD_PATH=source

FROM ${NODE_IMAGE} AS source-build
WORKDIR /app
ENV PUPPETEER_SKIP_DOWNLOAD=true
COPY . .
RUN npm ci && npm ci --prefix packages/console --workspaces=false
RUN npm run backend:build && npm run console:build
RUN npm prune --omit=dev && rm -rf packages/console/node_modules

FROM ${NODE_IMAGE} AS verified-build
ARG SHILOH_RELEASE_MANIFEST_SHA256
WORKDIR /app
ENV PUPPETEER_SKIP_DOWNLOAD=true
COPY --from=release / ./
COPY scripts/release.mjs /tmp/shiloh-verify/scripts/release.mjs
COPY scripts/lib/build-support.mjs scripts/lib/workspace-layout.mjs /tmp/shiloh-verify/scripts/lib/
RUN test "${#SHILOH_RELEASE_MANIFEST_SHA256}" -eq 64 && \
    printf '%s  %s\n' "$SHILOH_RELEASE_MANIFEST_SHA256" release-manifest.json | sha256sum -c - && \
    node /tmp/shiloh-verify/scripts/release.mjs verify /app && npm ci --omit=dev

FROM ${BUILD_PATH}-build AS selected

FROM ${NODE_IMAGE} AS hub
WORKDIR /app
ENV NODE_ENV=production \
    HOME=/var/lib/shiloh \
    SHILOH_STATE_DIR=/var/lib/shiloh
COPY --from=selected /app /app
COPY scripts/container-hub.mjs /app/scripts/container-hub.mjs
RUN install -d -o node -g node -m 0700 /var/lib/shiloh
USER node
EXPOSE 8787
ENTRYPOINT ["node","/app/scripts/container-hub.mjs"]
