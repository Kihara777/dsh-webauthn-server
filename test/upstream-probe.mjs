/**
 * 第 2 步：**用原版 Host 插件的真实代码**去连我们的 server。
 *
 * 不是「我认为它会这样」，是把 `HostServerApi` 直接 import 进来调。
 * 如果它的 `oauthProviders()` 能解析我们的响应，那第 1 步（改 serverUrl 真启）
 * 就只是「同一个函数在别的进程里跑」而已。
 *
 * ## 为什么这件事值得单独做
 *
 * 上游的实现里有两个不同的 `ServerApiError` 处理分支：
 *   404  → 退回 zhihu / github 两条 legacy provider（我们没实现 → 空表）
 *   其它 → **直接抛**
 * 所以「我们的响应格式对不对」这件事，只有让**它的解析器**说话才作数。
 */
import { HostServerApi, ServerApiError } from 'ds-harness-remote'

const SERVER = process.env.PROBE_SERVER ?? 'http://127.0.0.1:8899'

/** 一个最小的凭据 store —— HostServerApi 需要它来存/取 token。 */
function memoryStore() {
  let value
  return {
    async load() { return value },
    async save(v) { value = v },
    async clear() { value = undefined },
  }
}

const api = new HostServerApi(SERVER, memoryStore(), fetch, 'host', [])

console.log(`[probe] server: ${SERVER}`)

// ① 认证发现 —— 这一步决定客户端渲染哪些登录按钮
try {
  const providers = await api.oauthProviders()
  console.log(`[probe] oauthProviders OK，拿到 ${providers.length} 个：`)
  for (const p of providers) {
    console.log(`[probe]   ${p.id.padEnd(22)} ${p.displayName}  → ${p.startUrl}`)
  }
  const hasPasskey = providers.some((p) => p.id === 'passkey')
  const hasPairing = providers.some((p) => p.id === 'dsh-go-pairing-v1')
  console.log(`[probe] passkey 被认出: ${hasPasskey ? '是' : '否'}`)
  console.log(`[probe] 配对入口被追加: ${hasPairing ? '是' : '否'}`)
} catch (error) {
  console.log('[probe] oauthProviders 失败:', error?.constructor?.name, error?.message)
  process.exitCode = 1
}

// ② 登录 —— 用它的真实方法名。`authorizeWithAccount(identity, email, password)`
// 需要一个 identity 对象；我们只为走通解析路径，给一个最小形状。
const identity = { deviceId: 'probe-device', publicKey: 'probe-key', privateKey: 'probe-secret' }
try {
  const result = await api.authorizeWithAccount(identity, 'probe@local.test', 'probe-only-local-2026')
  console.log('[probe] signIn OK:', {
    account: result?.account,
    hasToken: typeof result?.token === 'string',
    expiresAt: result?.expiresAt,
  })
} catch (error) {
  console.log('[probe] signIn 失败:', error?.constructor?.name, error?.message)
  process.exitCode = 1
}

// ③ 负面：错密码必须是 ServerApiError/401，而不是解析崩掉
try {
  await api.authorizeWithAccount(identity, 'probe@local.test', 'definitely-wrong')
  console.log('[probe] 错密码居然成功了 —— 这是缺陷')
  process.exitCode = 1
} catch (error) {
  const ok = error instanceof ServerApiError && error.status === 401
  console.log(`[probe] 错密码: ${ok ? 'ServerApiError 401 ✓' : '意外形状 ✗'} (${error?.constructor?.name})`)
  if (!ok) process.exitCode = 1
}
