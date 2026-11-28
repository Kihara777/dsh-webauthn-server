# dsh-passkey-remote —— 自托管的 passkey 绑定中继。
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

# ── 取协议包 ────────────────────────────────────────────────────
FROM node:24-slim AS protocol
ARG PROTOCOL_REPO
ARG PROTOCOL_REV
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /build
RUN git clone --filter=blob:none "$PROTOCOL_REPO" src \
 && git -C src checkout "$PROTOCOL_REV"

# ── 运行时 ──────────────────────────────────────────────────────
FROM node:24-slim

WORKDIR /app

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

RUN chown -R node:node /app
USER node

ENV NODE_ENV=production
ENV PORT=8899
EXPOSE 8899

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8899)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/main.js"]
