# Circle agent image: one container = one user's agent.
#   dsh (DeepSeek Harness), booted with the "circle" profile = dsh-base + dsh-sdk-app + @circle/dsh-bundle
#   Circle's dsh plugins from the circle-plugins repo (named build context `circle-plugins`, see README)
#   agent-host, which runs dsh's SDK JSON-RPC runtime and serves it to the Circle gateway on :8787
#   the home server for plan B (circle-gateway's gateway in home mode, named build context
#   `circle-gateway`): started only when CIRCLE_RELAY_URL is set, see scripts/entrypoint.sh
#   browserd: the agent's Chromium and the user's site credentials, under its own system user
#   ("circle"), out of reach of the model's tools, which run as "node" (circle-docs/browser-secrets.md)
# Versions are pinned here; bump DSH_VERSION only after the integration check in README passes.

ARG NODE_VERSION=24
ARG DSH_VERSION=0.2.2-rc.5
ARG PNPM_VERSION=10.28.0

# ---- agent-host build ----------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS host-build
ARG PNPM_VERSION
RUN npm install -g "pnpm@${PNPM_VERSION}" && npm cache clean --force
WORKDIR /src
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY host/package.json host/
COPY bundle/package.json bundle/
COPY browserd/package.json browserd/
RUN pnpm install --frozen-lockfile
COPY host host
COPY browserd browserd
RUN pnpm --filter @circle/agent-host build \
 && pnpm --filter @circle/agent-host deploy --prod --legacy /out/host \
 && pnpm --filter @circle/browserd deploy --prod --legacy /out/browserd

# ---- home server build (plan B: circle-docs/e2e-relay.md) ----------------
FROM node:${NODE_VERSION}-bookworm-slim AS home-build
ARG PNPM_VERSION
RUN npm install -g "pnpm@${PNPM_VERSION}" && npm cache clean --force
WORKDIR /src
COPY --from=circle-gateway package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY --from=circle-gateway protocol/package.json protocol/
COPY --from=circle-gateway e2e/package.json e2e/
COPY --from=circle-gateway gateway/package.json gateway/
RUN pnpm install --frozen-lockfile
COPY --from=circle-gateway protocol protocol
COPY --from=circle-gateway e2e e2e
COPY --from=circle-gateway gateway gateway
RUN pnpm -r build \
 && pnpm --filter @circle/gateway deploy --prod --legacy /out/home

# ---- runtime -------------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim
ARG DSH_VERSION
ARG PNPM_VERSION

# What the agent's shell expects, the sandbox launcher dsh can use, and tini as PID 1.
# poppler-utils (pdfinfo, pdftotext): how @circle/dsh-papers reads PDFs page by page.
RUN apt-get update && apt-get install -y --no-install-recommends \
      tini ca-certificates curl git jq less procps ripgrep bubblewrap \
      python3 python3-venv poppler-utils \
    && rm -rf /var/lib/apt/lists/*

RUN npm install -g "@deepseek-ai/dsh@${DSH_VERSION}" "pnpm@${PNPM_VERSION}" && npm cache clean --force

# Chromium for browserd: Playwright's build at the playwright-core version browserd pins (Debian's
# chromium package lags behind), the full browser rather than the headless shell (browserd runs
# it in Chromium's new headless mode, which sites tell apart less), and CJK fonts for pages.
ARG PLAYWRIGHT_VERSION=1.64.1
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
RUN npx --yes "playwright-core@${PLAYWRIGHT_VERSION}" install --with-deps --no-shell chromium \
 && apt-get update && apt-get install -y --no-install-recommends fonts-noto-cjk \
 && rm -rf /var/lib/apt/lists/* /root/.npm /root/.cache \
 && chmod -R a+rX /opt/ms-playwright

# Two system users: "node" runs agent-host, dsh and every tool the model calls; "circle" runs the
# home server and browserd, whose files (identity key, devices, credentials, browser profile) the
# model's tools cannot read. The entrypoint starts as root, sets ownership, and drops to each.
RUN groupadd --system --gid 1001 circle && useradd --system --uid 1001 --gid circle --home-dir /data/circle-browser --shell /usr/sbin/nologin circle

ENV TZ=Asia/Singapore \
    CIRCLE_HOME=/opt/circle \
    DSH_TELEMETRY_DISABLED=1 \
    NPM_CONFIG_UPDATE_NOTIFIER=false

COPY --chown=node:node bundle /opt/circle/bundle
COPY --from=circle-plugins --chown=node:node packages/gmail/package.json packages/gmail/README.md /opt/circle/plugins/gmail/
COPY --from=circle-plugins --chown=node:node packages/gmail/lib /opt/circle/plugins/gmail/lib
COPY --from=circle-plugins --chown=node:node packages/reminders/package.json packages/reminders/README.md /opt/circle/plugins/reminders/
COPY --from=circle-plugins --chown=node:node packages/reminders/lib /opt/circle/plugins/reminders/lib
COPY --from=circle-plugins --chown=node:node packages/papers/package.json packages/papers/README.md /opt/circle/plugins/papers/
COPY --from=circle-plugins --chown=node:node packages/papers/lib /opt/circle/plugins/papers/lib
COPY --from=circle-plugins --chown=node:node packages/feeds/package.json packages/feeds/README.md /opt/circle/plugins/feeds/
COPY --from=circle-plugins --chown=node:node packages/feeds/lib /opt/circle/plugins/feeds/lib
COPY --from=circle-plugins --chown=node:node packages/browser/package.json packages/browser/README.md /opt/circle/plugins/browser/
COPY --from=circle-plugins --chown=node:node packages/browser/lib /opt/circle/plugins/browser/lib
COPY --from=circle-plugins --chown=node:node packages/github/package.json packages/github/README.md /opt/circle/plugins/github/
COPY --from=circle-plugins --chown=node:node packages/github/lib /opt/circle/plugins/github/lib
COPY --from=circle-plugins --chown=node:node packages/notion/package.json packages/notion/README.md /opt/circle/plugins/notion/
COPY --from=circle-plugins --chown=node:node packages/notion/lib /opt/circle/plugins/notion/lib
COPY --from=circle-plugins --chown=node:node packages/huggingface/package.json packages/huggingface/README.md /opt/circle/plugins/huggingface/
COPY --from=circle-plugins --chown=node:node packages/huggingface/lib /opt/circle/plugins/huggingface/lib
COPY --from=circle-plugins --chown=node:node packages/recap/package.json packages/recap/README.md /opt/circle/plugins/recap/
COPY --from=circle-plugins --chown=node:node packages/recap/lib /opt/circle/plugins/recap/lib
COPY --from=host-build --chown=node:node /out/host /opt/circle/host
COPY --from=home-build --chown=node:node /out/home /opt/circle/home
COPY --from=host-build --chown=root:root /out/browserd /opt/circle/browserd
COPY --chmod=755 scripts/entrypoint.sh /opt/circle/entrypoint.sh
COPY --chmod=755 scripts/circle-pair /usr/local/bin/circle-pair
COPY scripts/export-models.mjs /opt/circle/export-models.mjs

# browserd's key for the credentials at rest: a volume of its own, apart from /data (compose files).
RUN install -d -o circle -g circle -m 700 /keys

# Build the circle profile once, inside the image. At run time the entrypoint links it into
# the data volume, so every container runs exactly the profile of its image version.
RUN mkdir -p /opt/circle/dsh-home /data /workspace && chown -R node:node /opt/circle /data /workspace
USER node
RUN DSH_HOME=/opt/circle/dsh-home dsh circle --from-default-profile sdk --help >/dev/null \
 && DSH_HOME=/opt/circle/dsh-home dsh plugin --profile circle add file:/opt/circle/bundle \
 && DSH_HOME=/opt/circle/dsh-home dsh plugin --profile circle add file:/opt/circle/plugins/gmail \
 && DSH_HOME=/opt/circle/dsh-home dsh plugin --profile circle add file:/opt/circle/plugins/reminders \
 && DSH_HOME=/opt/circle/dsh-home dsh plugin --profile circle add file:/opt/circle/plugins/papers \
 && DSH_HOME=/opt/circle/dsh-home dsh plugin --profile circle add file:/opt/circle/plugins/feeds \
 && DSH_HOME=/opt/circle/dsh-home dsh plugin --profile circle add file:/opt/circle/plugins/browser \
 && DSH_HOME=/opt/circle/dsh-home dsh plugin --profile circle add file:/opt/circle/plugins/github \
 && DSH_HOME=/opt/circle/dsh-home dsh plugin --profile circle add file:/opt/circle/plugins/notion \
 && DSH_HOME=/opt/circle/dsh-home dsh plugin --profile circle add file:/opt/circle/plugins/huggingface \
 && DSH_HOME=/opt/circle/dsh-home dsh plugin --profile circle add file:/opt/circle/plugins/recap \
 && DSH_HOME=/opt/circle/dsh-home dsh --profile circle --dump-config > /opt/circle/circle-profile.dump.yml \
 && node /opt/circle/export-models.mjs /opt/circle/bundle/providers.json \
      "$(npm root -g)/@deepseek-ai/dsh/node_modules/@earendil-works/pi-ai/dist/providers/data" > /opt/circle/models.json \
 && rm -rf /home/node/.cache /home/node/.npm

# "node" needed /opt/circle only to build the profile. The entrypoint runs as root and browserd and
# the home server as circle, so their code must not be writable by the model's tools: everything
# goes back to root, except the profile, which dsh (as node) rewrites when it starts.
USER root
RUN find /opt/circle -path /opt/circle/dsh-home -prune -o -exec chown -h root:root {} + \
 && chmod -R go-w /opt/circle

ENV HOME=/data/home \
    DSH_HOME=/data/dsh \
    DSH_AGENTS_HOME=/data/agents \
    CIRCLE_SETTINGS_FILE=/data/circle/settings.json \
    CIRCLE_WORKSPACE=/workspace \
    CIRCLE_AGENT_HOST=0.0.0.0 \
    CIRCLE_AGENT_PORT=8787 \
    CIRCLE_BROWSER_DIR=/data/circle-browser \
    CIRCLE_BROWSER_SOCKET=/run/circle/browser.sock \
    CIRCLE_BROWSER_ADMIN_SOCKET=/run/circle/browser-admin.sock

# The entrypoint starts as root only to set ownership and drop to "node" / "circle"; it needs the
# capabilities CHOWN, DAC_OVERRIDE, FOWNER, KILL, SETUID and SETGID (see compose files), which the
# dropped processes lose. Run with --user node to skip the split (no browserd then).
USER root

VOLUME ["/data", "/workspace"]
WORKDIR /workspace
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.CIRCLE_AGENT_PORT+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "--", "/opt/circle/entrypoint.sh"]
