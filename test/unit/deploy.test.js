/**
 * 部署形态：**镜像自带 Redis，但默认不启动**。
 *
 * 这两条是同一件事的两面：
 *     · 「都给你了」→ 镜像里必须有它，用户不用另外准备
 *     · 「默认零存储」→ 它默认不该跑起来
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const ROOT = new URL('../../', import.meta.url)
const dockerfile = readFileSync(new URL('Dockerfile', ROOT), 'utf8')
const entrypoint = readFileSync(new URL('docker/entrypoint.sh', ROOT), 'utf8')

test('镜像里装了 redis-server —— 用户不用另外准备', () => {
  assert.match(dockerfile, /redis-server/, '镜像里没有 Redis')
})

test('**默认不启动 Redis** —— PERSISTENT_SESSIONS 没设就什么都不起', () => {
  // 条件是 `= "1"` 而不是「非空」：设成 `0` 或 `false` 也该不起。
  assert.match(entrypoint, /PERSISTENT_SESSIONS:-0}" = "1"/)
})

test('给了 REDIS_URL 就用外部的，不起本地的', () => {
  assert.match(entrypoint, /-z "\$\{REDIS_URL:-\}"/, '没有「已给外部地址就不起本地」的分支')
})

test('本地 Redis **不落盘** —— 存不存得住由用户的选择决定，不由 Redis 偷偷决定', () => {
  assert.match(entrypoint, /--appendonly no/)
  assert.match(entrypoint, /--save ''/)
})

test('Redis 没起来就中止，**不静默降级**', () => {
  // 静默降级的后果：node 还在跑，而会话退化成内存，
  // 用户以为自动登录开着。
  assert.match(entrypoint, /exit 1/)
})

test('Redis 有密码，且每次启动不同', () => {
  assert.match(entrypoint, /REDIS_PASS=/)
  assert.match(entrypoint, /\/dev\/urandom/, '密码不是随机的')
  assert.match(entrypoint, /--requirepass/)
})
