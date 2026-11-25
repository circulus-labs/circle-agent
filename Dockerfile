# Circle agent image: one container = one user's agent.
#   dsh (DeepSeek Harness), booted with the "circle" profile = dsh-base + dsh-sdk-app + @circle/dsh-bundle
#   Circle's dsh plugins from the circle-plugins repo (named build context `circle-plugins`, see README)
#   agent-host, which runs dsh's SDK JSON-RPC runtime and serves it to the Circle gateway on :8787
# Versions are pinned here; bump DSH_VERSION only after the integration check in README passes.

ARG NODE_VERSION=24
ARG DSH_VERSION=0.2.2-rc.1
ARG PNPM_VERSION=10.28.0

# ---- agent-host build ----------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS host-build
ARG PNPM_VERSION
RUN npm install -g "pnpm@${PNPM_VERSION}" && npm cache clean --force
WORKDIR /src
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY host/package.json host/
COPY bundle/package.json bundle/
RUN pnpm install --frozen-lockfile
COPY host host
RUN pnpm --filter @circle/agent-host build \
 && pnpm --filter @circle/agent-host deploy --prod --legacy /out/host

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
COPY --from=host-build --chown=node:node /out/host /opt/circle/host
COPY --chmod=755 scripts/entrypoint.sh /opt/circle/entrypoint.sh
COPY scripts/export-models.mjs /opt/circle/export-models.mjs

# Build the circle profile once, inside the image. At run time the entrypoint links it into
# the data volume, so every container runs exactly the profile of its image version.
RUN mkdir -p /opt/circle/dsh-home /data /workspace && chown -R node:node /opt/circle /data /workspace
USER node
RUN DSH_HOME=/opt/circle/dsh-home dsh circle --from-default-profile sdk --help >/dev/null \
 && DSH_HOME=/opt/circle/dsh-home dsh plugin --profile circle add file:/opt/circle/bundle \
 && DSH_HOME=/opt/circle/dsh-home dsh plugin --profile circle add file:/opt/circle/plugins/gmail \
 && DSH_HOME=/opt/circle/dsh-home dsh plugin --profile circle add file:/opt/circle/plugins/reminders \
 && DSH_HOME=/opt/circle/dsh-home dsh plugin --profile circle add file:/opt/circle/plugins/papers \
 && DSH_HOME=/opt/circle/dsh-home dsh --profile circle --dump-config > /opt/circle/circle-profile.dump.yml \
 && node /opt/circle/export-models.mjs /opt/circle/bundle/providers.json \
      "$(npm root -g)/@deepseek-ai/dsh/node_modules/@earendil-works/pi-ai/dist/providers/data" > /opt/circle/models.json \
 && rm -rf /home/node/.cache /home/node/.npm

ENV HOME=/data/home \
    DSH_HOME=/data/dsh \
    DSH_AGENTS_HOME=/data/agents \
    CIRCLE_SETTINGS_FILE=/data/circle/settings.json \
    CIRCLE_WORKSPACE=/workspace \
    CIRCLE_AGENT_HOST=0.0.0.0 \
    CIRCLE_AGENT_PORT=8787

VOLUME ["/data", "/workspace"]
WORKDIR /workspace
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.CIRCLE_AGENT_PORT+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "--", "/opt/circle/entrypoint.sh"]
