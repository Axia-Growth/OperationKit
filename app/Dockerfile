FROM node:22-bookworm-slim AS base

# Install system deps: tmux for session management, build tools for node-pty
# poppler-utils = pdftotext, for better PDF text in knowledge-base file import
# (obj 719936). Optional: the built-in PDF reader is used when it is missing.
RUN apt-get update && apt-get install -y --no-install-recommends \
    tmux \
    python3 \
    make \
    g++ \
    git \
    curl \
    ca-certificates \
    openssh-client \
    poppler-utils \
  && rm -rf /var/lib/apt/lists/*

# GitHub CLI for PR creation from sessions
RUN curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
    | dd of=/usr/share/keyrings/githubcli-archive-keyring.gpg \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
    | tee /etc/apt/sources.list.d/github-cli.list > /dev/null \
  && apt-get update && apt-get install -y gh && rm -rf /var/lib/apt/lists/*

# Docker CLI — lets sessions run host commands via docker exec
RUN curl -fsSL https://get.docker.com | sh 2>/dev/null || \
  (apt-get update && apt-get install -y docker.io && rm -rf /var/lib/apt/lists/*)

# Doppler CLI is unused at runtime (native secrets store). Left installed so
# this layer does not force an image rebuild. Remove on the next rebuild.
RUN curl -Ls --tlsv1.2 --proto "=https" --retry 3 https://cli.doppler.com/install.sh | sh

# Git identity for session commits
RUN git config --system user.name "Command Center" \
  && git config --system user.email "dev@example.com" \
  && git config --system push.autoSetupRemote true

# Create non-root user for Claude Code sessions
RUN useradd -m -s /bin/bash ccuser

# Install Claude Code CLI globally.
# VERSION FLOOR (2026-09-23, obj 712520): >=2.1.280. Older CLIs reject the current
# model lineup with `400 ... does not support this model; version 2.1.280 or newer
# is required` — and because every spawn carries --fallback-model, that 400 is NOT
# visible as a failure: the session silently runs the whole objective on Sonnet.
# The registry default is claude-opus-5-5, so this floor is load-bearing, not
# cosmetic. Raise it whenever a newer model is promoted in db/schema/models.ts.
RUN npm install -g @anthropic-ai/claude-code@^2.1.280

# OpenAI Codex CLI — alternate engine for objectives with model='codex'.
# Auth is NOT baked in: ~/.codex/auth.json lives in the mounted
# /home/ccuser-codex home dir (ChatGPT subscription OAuth).
RUN npm install -g @openai/codex

# Grok Build CLI — engine for objectives with model grok-4.6.
# Auth is XAI_API_KEY (Doppler/env) and/or `grok login` under GROK_HOME_DIR.
# GROK_BIN_DIR puts the binary on the ccuser PATH used at spawn
# (/usr/local/bin) instead of /root/.grok/bin.
ENV GROK_BIN_DIR=/usr/local/bin
# The installer symlinks /usr/local/bin/grok → /root/.grok/downloads/… which
# ccuser cannot exec (root home is 0700). Flatten to a world-exec copy.
RUN curl -fsSL https://x.ai/cli/install.sh | bash \
  && grok --version \
  && cp -L /usr/local/bin/grok /usr/local/bin/grok.real \
  && chmod 755 /usr/local/bin/grok.real \
  && ln -sfn /usr/local/bin/grok.real /usr/local/bin/grok

# Google Antigravity CLI (`agy`) — engine for objectives on Gemini 4 Neon
# (obj 901948). Auth is NOT baked in and is NEVER an API key: each Google AI
# Ultra / Pro seat signs in from Settings → Seats, and agy keeps its token in
# that seat's own HOME (~/.gemini, file storage — there is no keyring here).
# Self-update is off so a running card never swaps binaries mid-turn; a rebuild
# picks up a newer agy.
ENV AGY_CLI_DISABLE_AUTO_UPDATE=1
RUN curl -fsSL https://antigravity.google/cli/install.sh -o /tmp/agy-install.sh \
  && bash /tmp/agy-install.sh --dir /usr/local/bin \
  && rm -f /tmp/agy-install.sh \
  && chmod 755 /usr/local/bin/agy \
  && agy --version

# NO BROWSER IN THIS IMAGE (obj 901742, public issue #154). The card browser
# (Playwright + Chromium) runs in its own secret-free container, built from
# app/browser/Dockerfile (ok-card-browser:local) and started as the
# `card-browser` compose service; the app reaches it over MCP on an internal
# network (CARD_BROWSER_SERVICE_URL / CARD_BROWSER_CHAT_SERVICE_URL). Do not
# add Playwright, Chromium or their system libraries back here: the
# "Card Browser Container Proof" workflow fails if this image carries them.
# The browser pins live in app/browser/Dockerfile + lib/browser-pins.ts.

WORKDIR /app

# Copy package files first for caching
COPY package.json ./
COPY shared/package.json ./shared/
COPY server/package.json ./server/
COPY client/package.json ./client/
# obj 900816: .npmrc skips onnxruntime-node's ~400 MB CUDA download (embeddings run on CPU).
COPY .npmrc ./

RUN npm install

# Copy source code
COPY . .

# Build frontend
RUN npm run build --workspace=client

# Install tsx globally for running TypeScript server
RUN npm install -g tsx
# obj 900816: knowledge-base semantic search. Bake the default local embedding
# model into the image so a fresh install embeds its knowledge base fully
# offline (no paid API, no download at runtime). ~23 MB. The build fails if the
# model cannot be fetched AND run, so an image never ships with dead search.
# Non-Linux onnxruntime binaries are dropped (~150 MB) — the image is Linux-only.
ENV CC_EMBED_MODEL_DIR=/app/models
RUN rm -rf node_modules/onnxruntime-node/bin/napi-v6/darwin node_modules/onnxruntime-node/bin/napi-v6/win32 \
  && tsx server/src/scripts/fetch-embedding-model.ts \
  && chmod -R a+rX /app/models

# Create data directory for SQLite
RUN mkdir -p /app/data

EXPOSE 3002

ENV NODE_ENV=production
ENV PORT=3002
# Which commit this image was built from (obj 720210): shown by /api/health and
# the Settings footer. install.sh passes it; last so it never busts the cache above.
ARG GIT_SHA=unknown
ENV GIT_SHA=$GIT_SHA
ENV DB_PATH=/app/data/command-center.db

CMD ["tsx", "server/src/index.ts"]
