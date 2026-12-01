#!/bin/sh
# 镜像入口 —— **自带一个最小 Redis，只在需要时启动**。
#
# ## 为什么放在一个镜像里
#
# 「都给你了，我不藏着，也不找借口」—— 用户部署这一个镜像，
# 不该还需要另外准备一个 Redis。
#
# ## 为什么 Redis 默认不启动
#
# 会话持久化**默认关**（承诺：默认值给保守的那一边）。
# 而它关着的时候跑一个 Redis，只是为了不存在的数据 ——
# 既多耗资源，又让人以为「有东西被存了」。
#
#     PERSISTENT_SESSIONS=1   → 起本地 Redis，指向它
#     REDIS_URL 已设置        → 用外部的，不起本地的
#     两者都没有              → 什么都不起（零存储）
set -e

if [ "${PERSISTENT_SESSIONS:-0}" = "1" ] && [ -z "${REDIS_URL:-}" ]; then
  # 每次启动生成一个不同的密码：它只活在这个容器里，
  # 没有理由跨重启固定 —— 那反而多一个要保管的秘密。
  REDIS_PASS="$(head -c 32 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 32)"

  # **不配持久化**：会话本来就该能随重启消失 ——
  # 要不要跨重启留住由用户的选择决定，而不是由 Redis 的配置偷偷决定。
  # （自动登录那条路由 Redis 的 TTL 管，不靠磁盘。）
  redis-server \
    --port 6379 \
    --bind 127.0.0.1 \
    --save '' \
    --appendonly no \
    --requirepass "$REDIS_PASS" &
  REDIS_PID=$!

  # 等它起来 —— **不 sleep 固定值**：机器慢的时候那会随机失败。
  ready=0
  for _ in $(seq 1 50); do
    if redis-cli -h 127.0.0.1 -p 6379 -a "$REDIS_PASS" --no-auth-warning ping 2>/dev/null | grep -q PONG; then
      ready=1
      break
    fi
    sleep 0.1
  done
  if [ "$ready" != "1" ]; then
    echo "[entrypoint] 本地 Redis 没起来 —— 中止，不静默降级" >&2
    kill "$REDIS_PID" 2>/dev/null || true
    exit 1
  fi

  export REDIS_URL="redis://:${REDIS_PASS}@127.0.0.1:6379"
  echo "[entrypoint] 会话持久化已启用 —— 启动本地 Redis（不落盘）"

  # 收到信号时把 Redis 一起带走。
  trap 'kill "$REDIS_PID" 2>/dev/null' INT TERM
fi

exec node src/main.js
