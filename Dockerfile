# dsh-passkey-remote —— 自托管的 passkey 绑定中继。
#
# ## 它做什么
#
# 三件事：
#   1. 提供绑定页 `/passkey/bind`（**纯静态、无后端逻辑**）
#   2. 把 host 与 client 的信令转发过去
#   3. 什么都不存 —— 会话表在内存里，进程退出即失
#
# ## 为什么是 node:24-slim
#
# 只用标准库 + ws + zod，没有原生扩展。slim 够用，
# 而 alpine 会带来 musl 与某些预编译包的兼容问题 —— 这里不值得赌。
FROM node:24-slim

WORKDIR /app

# **依赖先装**：代码改动不该让依赖层失效。
COPY package.json package-lock.json ./
# `--omit=dev`：镜像里不要测试依赖。
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src
COPY public ./public

# **非 root 运行**。容器里默认 root，而这个进程对外的面不小。
RUN chown -R node:node /app
USER node

ENV NODE_ENV=production
# 默认端口与主程序一致；部署时可以覆盖。
ENV PORT=8899
EXPOSE 8899

# 健康检查打 /health —— 编排系统据此判断容器活没活。
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8899)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/main.js"]
