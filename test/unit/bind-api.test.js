/**
 * 单元测试：绑定 API 的状态机。
 *
 * 这一层决定「谁能绑一把新钥匙」。它错了两类后果：
 *   · 松 → 任何拿到 pendingId 的人都能绑一把自己的钥匙
 *   · 紧 → 正常用户永远走不完（而那种「失败」会被当成密码错了）
 *
 * **不测网络，只测状态机与校验** —— 跳转与渲染在 HTTP 层测。
 */
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { BindApi, isAllowedReturnUrl } from '../../src/bind-api.js'
import { BindingSessions } from '../../src/binding-sessions.js'
import { HostCredentialStore } from '../../src/host-credentials.js'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const HOST_ID = '01JGXQ000000000000000000AA'

/** 一个假的 PasskeyService —— 只实现 BindApi 用到的两个方法。 */
function fakePasskey({ loginOk = true, regOk = true } = {}) {
  return {
    async finishLogin({ response }) {
      if (!loginOk) return { ok: false, code: 'VERIFICATION_FAILED' }
      return { ok: true, credentialId: response.id, account: 'passkey:u1' }
    },
    async finishRegistration() {
      if (!regOk) return { ok: false, code: 'VERIFICATION_FAILED' }
      return {
        ok: true,
        credentialId: 'cred-new',
        publicKey: 'pk-new',
        counter: 0,
        userName: HOST_ID,
        displayName: 'harukax',
      }
    },
  }
}

function makeApi(overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'bind-'))
  const credentials = new HostCredentialStore(join(dir, 'creds.json'))
  const sessions = new BindingSessions()
  const api = new BindApi({
    sessions,
    credentials,
    hostId: HOST_ID,
    bindBaseUrl: 'https://dsh.g41.moe/api/webauthn/bind/page',
    passkey: overrides.passkey ?? fakePasskey(),
    returnUrlAllowlist: ['harukax.lan'],
    ...overrides,
  })
  return { api, sessions, credentials }
}

/** 一条已绑定的旧凭据 —— 用来测「用旧钥匙授权新钥匙」。 */
function seedCredential(credentials, id = 'old-cred') {
  credentials.put({ credentialId: id, publicKey: 'pk-old', name: '旧设备', hostId: HOST_ID, userName: HOST_ID })
  return id
}

test('首次绑定不需要授权 —— 那时没有旧凭据可授权', () => {
  const { api } = makeApi()
  const result = api.begin({ returnUrl: 'http://localhost:8625/admin', label: '手机' })
  assert.equal(result.ok, true)
  // **首次绑定的可信来源只能是物理在场**：能点按钮的人就是能碰这台机器的人。
  assert.equal(result.state, 'ready')
  assert.equal(result.authorizationRequired, false)
})

test('已有旧凭据时，新绑定一开始是 frozen', () => {
  const { api, credentials } = makeApi()
  seedCredential(credentials)
  const result = api.begin({ returnUrl: 'http://localhost:8625/admin', label: '手机' })
  assert.equal(result.state, 'frozen')
  assert.equal(result.authorizationRequired, true)
})

test('frozen 状态直接 complete 会被拒', async () => {
  const { api, credentials } = makeApi()
  seedCredential(credentials)
  const { pendingId } = api.begin({ returnUrl: 'http://localhost:8625/admin' })
  const result = await api.complete({ pendingId, credential: {} })
  // **这是最要紧的一条**：光有 pendingId 不等于能绑。
  assert.equal(result.ok, false)
  assert.equal(result.code, 'NOT_AUTHORIZED')
})

test('旧凭据授权后可以 complete，且只成功一次', async () => {
  const { api, credentials } = makeApi()
  seedCredential(credentials, 'old-cred')
  const { pendingId } = api.begin({ returnUrl: 'http://localhost:8625/admin', label: '手机' })

  // 假 passkey 会把这个 id 当作验证通过的凭据
  const auth = await api.authorize({ pendingId, assertion: { id: 'old-cred' } })
  assert.equal(auth.ok, true)

  const done = await api.complete({ pendingId, credential: {} })
  assert.equal(done.ok, true)
  assert.equal(done.credentialId, 'cred-new')
  // 凭据库里多了一条
  assert.equal(credentials.get('cred-new').name, '手机')

  // **第二条不能再来一遍** —— 会话已消费。
  const again = await api.complete({ pendingId, credential: {} })
  assert.equal(again.ok, false)
})

test('授权用的凭据必须属于本 host', async () => {
  const { api, credentials } = makeApi()
  // 验证通过，但凭据库里没有这条 —— 说明它是别处的钥匙
  const { pendingId } = api.begin({ returnUrl: 'http://localhost:8625/admin' })
  seedCredential(credentials, 'some-other')
  const result = await api.authorize({ pendingId, assertion: { id: 'not-in-store' } })
  // 假 passkey 返回的 credentialId 是 response.id，而库里没有它。
  assert.equal(result.ok, false)
  assert.equal(result.code, 'UNKNOWN_CREDENTIAL')
})

test('attestation 校验失败不消费会话 —— 用户还能再试一次', async () => {
  const { api } = makeApi({ passkey: fakePasskey({ regOk: false }) })
  const { pendingId } = api.begin({ returnUrl: 'http://localhost:8625/admin' })
  const failed = await api.complete({ pendingId, credential: {} })
  assert.equal(failed.ok, false)
  // **失败往往只是碰错了钥匙**，不该让用户重走整个流程。
  assert.equal(api.state(pendingId).ok, true, '失败后会话被吃掉了')
})

test('未知或过期的 pendingId 一律拒', async () => {
  const { api } = makeApi()
  assert.equal(api.state('nope').ok, false)
  assert.equal((await api.complete({ pendingId: 'nope', credential: {} })).ok, false)
  assert.equal((await api.authorize({ pendingId: 'nope', assertion: {} })).ok, false)
})

test('redirectUrl 带上了 pendingId 与 returnUrl', () => {
  const { api } = makeApi()
  const { redirectUrl, pendingId } = api.begin({ returnUrl: 'http://localhost:8625/admin' })
  const url = new URL(redirectUrl)
  assert.equal(url.origin + url.pathname, 'https://dsh.g41.moe/api/webauthn/bind/page')
  assert.equal(url.searchParams.get('p'), pendingId)
  assert.equal(url.searchParams.get('r'), 'http://localhost:8625/admin')
})

test('结果取走即删 —— 不给第二次机会', async () => {
  const { api } = makeApi()
  const { pendingId } = api.begin({ returnUrl: 'http://localhost:8625/admin' })
  await api.complete({ pendingId, credential: {} })
  assert.equal(api.takeResult(pendingId).ok, true)
  // 第二次取不到 —— 结果是一次性的，和 pendingId 一样。
  assert.equal(api.takeResult(pendingId).ok, false)
})

// ── returnUrl 白名单 ────────────────────────────────────────────

test('允许本机地址', () => {
  for (const url of ['http://localhost:8625/x', 'http://127.0.0.1:9000/', 'http://[::1]:8080/']) {
    assert.equal(isAllowedReturnUrl(url), true, url)
  }
})

test('允许显式配置的主机名', () => {
  assert.equal(isAllowedReturnUrl('http://harukax.lan:8625/admin', ['harukax.lan']), true)
})

test('拒绝任意外部域名 —— 不校验就是开放重定向', () => {
  assert.equal(isAllowedReturnUrl('https://evil.example/x'), false)
  // 而参数里带着一次性 pendingId，所以这条尤其要紧。
})

test('拒绝伪装成前缀的地址', () => {
  // `localhost.evil.example` 的 hostname 不是 localhost
  assert.equal(isAllowedReturnUrl('http://localhost.evil.example/x'), false)
})

test('拒绝带凭据的 URL —— 那是钓鱼的经典形态', () => {
  assert.equal(isAllowedReturnUrl('http://user:pass@localhost/x'), false)
})

test('拒绝非 http(s) 协议', () => {
  for (const url of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,x']) {
    assert.equal(isAllowedReturnUrl(url), false, url)
  }
})

test('坏 URL 不抛错，返回 false', () => {
  assert.equal(isAllowedReturnUrl('not a url'), false)
  assert.equal(isAllowedReturnUrl(''), false)
})

test('returnUrl 不合规时 begin 直接拒，不生成会话', () => {
  const { api, sessions } = makeApi()
  const result = api.begin({ returnUrl: 'https://evil.example/x' })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'RETURN_URL_NOT_ALLOWED')
  // **不留会话**：拒了还留着，等于给了一条能被猜的入口。
  assert.equal(sessions.size, 0)
})
