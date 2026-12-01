# dsh-webauthn-server —— 自托管的 passkey 绑定中继。
#
# ## 协议包在构建时取
#
# 我们用上游 `packages/protocol` 的当前代（0.5.21），而它**不在 npm 上**
# （npm 是 0.5.4，旧代 —— 帧名完全不同）。也不是标准的 git 子包：
# 那是 monorepo，直接 `npm i github:…` 装的是仓库根。
#
# 所以这里 clone 上游、只取 `packages/protocol` 那一层，装成本地依赖。
# **钉住 commit**：不钉的话今天的镜像和明天的不一样。
ARG PROTOCOL_REPO=https://github.com/liguobao/ds-harness-remote.git
ARG PROTOCOL_REV=6b36cdc

# ── 取协议包并**构建它** ──────────────────────────────────────────
#
# **必须构建**（2026-11-28 实机栽到）：上游的 packages/protocol 是 TypeScript
# 源码，而 `dist/` 是构建产物、不在 git 里。只 clone 不 build，
# 运行时就是 `Cannot find module '…/protocol/dist/index.js'`。
#
# 本地能跑是因为 /tmp/dsr-src 那份是别人构建过的 —— **本地有产物，
# 容器里没有**。这类「本地绿、镜像红」正是要一次到位的地方。
FROM node:24-slim AS protocol
ARG PROTOCOL_REPO
ARG PROTOCOL_REV
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /build
RUN git clone --filter=blob:none "$PROTOCOL_REPO" src \
 && git -C src checkout "$PROTOCOL_REV"

WORKDIR /build/src
# **上游是 pnpm monorepo**（有 pnpm-lock.yaml，没有 package-lock.json）——
# `npm ci` 在这里必然失败。用它自己的包管理器，装整个 workspace 的依赖。
RUN npm i -g pnpm@9 && pnpm install --frozen-lockfile --ignore-scripts

WORKDIR /build/src/packages/protocol
RUN pnpm run build
# 产物应当存在；不存在的话在这里就失败，而不是等到运行时。
RUN test -f dist/index.js || (echo "协议包构建后没有 dist/index.js" && exit 1)

# ── 运行时 ──────────────────────────────────────────────────────
FROM node:24-slim

WORKDIR /app

# **自带 Redis**（2026-12-02）。
#
# 理由：「都给你了，我不藏着，也不找借口」—— 用户部署这一个镜像，
# 不该还需要另外准备一个 Redis。它默认不启动（见 docker/entrypoint.sh），
# 只在 PERSISTENT_SESSIONS=1 且没给 REDIS_URL 时起来。
#
# **redis-cli 也装上**：entrypoint 用它探活，而探活不该靠 sleep。
RUN apt-get update && apt-get install -y --no-install-recommends redis-server \
 && rm -rf /var/lib/apt/lists/*

# 协议包作为**本地依赖**装进来：路径固定，lock 里不用记。
COPY --from=protocol /build/src/packages/protocol ./vendor/protocol

COPY package.json package-lock.json ./
# **依赖先装**：代码改动不该让依赖层失效。
RUN npm ci --omit=dev && npm cache clean --force

# 依赖装完之后再建立链接 —— 顺序反了的话 npm ci 会把它当冲突依赖清掉。
RUN mkdir -p node_modules/@dsh-remote \
 && ln -s ../../vendor/protocol node_modules/@dsh-remote/protocol

COPY src ./src
COPY public ./public
COPY docker ./docker

RUN chown -R node:node /app && chmod +x /app/docker/entrypoint.sh
USER node

ENV NODE_ENV=production
ENV PORT=8899
EXPOSE 8899

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8899)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# **走 entrypoint**：它决定要不要起本地 Redis。
ENTRYPOINT ["/app/docker/entrypoint.sh"]
