/**
 * 兼容性测试：**原版 `ds-harness-remote` 的代码认不认我们的 server。**
 *
 * 这是整个项目的地基判据 —— 我们做的是「不 fork、另写一份 middle server」。
 * 如果原版客户端连不上，后面所有设计都白搭。
 *
 * ## 为什么它必须自动化
 *
 * 原来它是手工脚本 `upstream-probe.mjs`，靠环境变量指一个常驻服务。
 * 那意味着：**没人跑它的时候，「兼容」就只是个说法**。
 * 上游发一版新的，我们可能悄悄就不兼容了，而没有任何东西会变红。
 *
 * ## 它在测什么
 *
 *   · `oauthProviders()` —— 客户端会渲染我们的 provider 表吗
 *   · `capabilities.devicePairing` —— 它会不会自己追加配对入口
 *   · `authorizeWithAccount()` —— 登录产物的字段它接受吗
 *   · 错凭据 —— 它认得出 401 吗
 *
 * **全部用上游的类，不是我的模拟。** `HostServerApi` 是 `ds-harness-remote` 导出的。
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join as joinPath } from 'node:path'
import { HostServerApi, ServerApiError, ServerCredentialStore } from 'ds-harness-remote'
import { createHarness } from './support/harness.js'
import { IDENTITY_KEY } from './support/ws.js'

let harness, api

before(async () => {
  harness = await createHarness()
  // 用**真**的凭据 store（不是假对象）：上游在 `authenticate` 里会调
  // `withRefreshLock`，假的 store 缺这个方法会抛 —— 那会让测试失败得莫名其妙。
  const dir = mkdtempSync(joinPath(tmpdir(), 'upstream-'))
  api = new HostServerApi(harness.base, new ServerCredentialStore(dir), fetch, 'host', [])
})
after(async () => { await harness.close() })

test('原版客户端解析我们的 provider 表', async () => {
  const providers = await api.oauthProviders()
  assert.ok(Array.isArray(providers))
  // 它自己的校验：id 正则、displayName 长度、startUrl 路径。
  // **能过这一步，说明我们声明的形状是它认识的。**
  assert.ok(providers.some((p) => p.id === 'passkey'), `passkey 没被认出：${providers.map((p) => p.id)}`)
})

test('声明 devicePairing 后，客户端自己追加配对入口', async () => {
  const providers = await api.oauthProviders()
  const pairing = providers.find((p) => p.id === 'dsh-go-pairing-v1')
  // **这条是上游最小版 server 缺的能力**：它没有这个 endpoint，
  // 于是客户端那边连配对按钮都不出现。
  assert.ok(pairing, '配对入口没有被追加 —— capabilities.devicePairing 没生效')
  assert.equal(pairing.devicePairing, true)
})

test('原版客户端能完成登录 + 设备登记', async () => {
  // `authorizeWithAccount(identity, email, password)` 内部会：
  //   ① POST /auth/login
  //   ② POST /devices/register（**登录成功后才调**）
  // 所以这条测试同时验证两个端点，以及它们之间的衔接。
  const identity = {
    deviceId: '01JGXQ000000000000000000C1',
    name: 'upstream-probe',
    publicKey: IDENTITY_KEY,
    privateKey: 'probe-secret',
  }
  const result = await api.authorizeWithAccount(identity, 'probe@local.test', 'probe-only-local-2026')
  assert.equal(result.method, 'account')
  // account 是不透明字符串 —— 这正是「换认证方式不动协议」的依据。
  assert.equal(typeof result.account, 'string')
})

test('错凭据被识别为 ServerApiError / 401', async () => {
  const identity = {
    deviceId: '01JGXQ000000000000000000C2',
    name: 'probe', publicKey: IDENTITY_KEY, privateKey: 'x',
  }
  await assert.rejects(
    () => api.authorizeWithAccount(identity, 'probe@local.test', 'definitely-wrong'),
    (error) => {
      // **必须是我们回的那 401 被它按 401 处理**，而不是解析崩掉。
      return error instanceof ServerApiError && error.status === 401
    },
  )
})
