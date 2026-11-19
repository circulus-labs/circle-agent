# DeepSeek Harness (dsh) + DS Bot on Ubuntu 24.04, headless (dsh Web).
FROM ubuntu:24.04

ARG NODE_VERSION=24.21.0
ARG DSH_VERSION=0.2.2-rc.1
ARG PNPM_VERSION=11.28.5
ARG DS_BOT_VERSION=0.3.6

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    TZ=Asia/Singapore

# Tools an agent's shell expects, plus tini as PID 1.
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl xz-utils git openssh-client tini tzdata \
      python3 python3-venv ripgrep jq less procps \
    && rm -rf /var/lib/apt/lists/*

# Node from the official tarball (dsh needs >= 24.9; apt's is older).
RUN set -eux; \
    arch="$(dpkg --print-architecture)"; \
    case "$arch" in amd64) n=x64 ;; arm64) n=arm64 ;; *) echo "unsupported: $arch"; exit 1 ;; esac; \
    curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${n}.tar.xz" \
      | tar -xJ -C /usr/local --strip-components=1 --no-same-owner; \
    node --version

RUN npm install -g "@deepseek-ai/dsh@${DSH_VERSION}" "pnpm@${PNPM_VERSION}" \
    && npm cache clean --force

# Chromium for DS Bot's browser tools. Ubuntu 24.04's own chromium package is a snap
# stub that cannot run in a container, so take Playwright's build, at the version of
# playwright-core that ds-bot depends on, plus the CJK fonts pages need to render.
ARG PLAYWRIGHT_VERSION=1.64.1
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
# It runs headed on a virtual screen (Xvfb), so only the full browser is installed,
# not the headless shell. x11vnc + noVNC let you watch and take over from a browser.
RUN npx --yes "playwright-core@${PLAYWRIGHT_VERSION}" install --with-deps --no-shell chromium \
    && apt-get update && apt-get install -y --no-install-recommends \
       fonts-noto-cjk xvfb x11vnc novnc websockify openbox \
    && rm -rf /var/lib/apt/lists/* /root/.npm \
    && chmod -R a+rX /opt/ms-playwright

# Ubuntu 24.04 ships a uid-1000 user called "ubuntu"; run as it, not root.
ENV DSH_HOME=/data/dsh \
    DS_BOT_VERSION=${DS_BOT_VERSION}
RUN mkdir -p /data/dsh /workspace && chown -R ubuntu:ubuntu /data /workspace

COPY --chmod=755 entrypoint.sh /usr/local/bin/entrypoint.sh

USER ubuntu
WORKDIR /workspace
VOLUME ["/data/dsh", "/workspace"]
EXPOSE 8800 6080

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/entrypoint.sh"]
