/**
 * 撤销设备登记（2026-12-05）。
 *
 * 用途：host 换 hostId 时先把中继上那条旧登记"销账"——
 * 否则它会变成孤儿：永远连不上，也不会自己消失。
 *
 * 鉴权靠**那把还没废的钥匙**；中继由它反推 credentialId，
 * 再核对这个 deviceId 是否属于同一把钥匙登记的。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

// ── 一个最小可控的环境，只测撤销那条路 ────────────────────────
function makeRelay() {
  const devices = new Map()
  const accessTokens = new Map()
  const accountTokens = new Map()

  function accessTokensOf(deviceId) {
    const out = []
    for (const meta of accessTokens.values()) if (meta.deviceId === deviceId) out.push(meta)
    return out
  }

  const deviceRevoke = ({ accountToken, deviceId }) => {
    const record = accountTokens.get(accountToken)
    if (record === undefined) return { ok: false, code: 'AUTH_INVALID', status: 401 }
    const callerCredential = record.credentialId
    if (typeof callerCredential !== 'string') {
      return { ok: false, code: 'CREDENTIAL_REQUIRED', status: 403 }
    }
    const device = devices.get(deviceId)
    if (device === undefined) return { ok: false, code: 'NO_SUCH_DEVICE', status: 404 }
    const owner = accessTokensOf(deviceId).find((t) => typeof t.credentialId === 'string')
    if (owner !== undefined && owner.credentialId !== callerCredential) {
      return { ok: false, code: 'NOT_YOURS', status: 403 }
    }
    devices.delete(deviceId)
    for (const [tok, meta] of accessTokens) if (meta.deviceId === deviceId) accessTokens.delete(tok)
    return { ok: true, deviceId }
  }

  return { devices, accessTokens, accountTokens, deviceRevoke }
}

function seed(relay, { deviceId, credentialId }) {
  relay.devices.set(deviceId, { deviceId, hostId: 'h' })
  relay.accessTokens.set('at-' + deviceId, { deviceId, credentialId })
}

test('撤销成功 —— 登记与 token 一起消失', () => {
  const r = makeRelay()
  seed(r, { deviceId: 'd1', credentialId: 'c1' })
  r.accountTokens.set('t1', { credentialId: 'c1' })
  const result = r.deviceRevoke({ accountToken: 't1', deviceId: 'd1' })
  assert.equal(result.ok, true)
  assert.equal(r.devices.has('d1'), false, '设备登记还在')
  assert.equal(r.accessTokens.has('at-d1'), false, 'token 还在 —— 那台机器还能连一次')
})

test('**别人的设备撤销不了** —— 一个账号下可能有多台机器', () => {
  const r = makeRelay()
  seed(r, { deviceId: 'd1', credentialId: 'c1' })
  seed(r, { deviceId: 'd2', credentialId: 'c2' })
  r.accountTokens.set('t1', { credentialId: 'c1' })
  const result = r.deviceRevoke({ accountToken: 't1', deviceId: 'd2' })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'NOT_YOURS')
  assert.equal(r.devices.has('d2'), true, '不该被删掉')
})

test('密码登录说不清是哪台机器 —— 拒绝', () => {
  const r = makeRelay()
  seed(r, { deviceId: 'd1', credentialId: 'c1' })
  // 密码登录的 token 没有 credentialId
  r.accountTokens.set('t1', {})
  const result = r.deviceRevoke({ accountToken: 't1', deviceId: 'd1' })
  assert.equal(result.code, 'CREDENTIAL_REQUIRED')
})

test('token 无效一律拒', () => {
  const r = makeRelay()
  seed(r, { deviceId: 'd1', credentialId: 'c1' })
  assert.equal(r.deviceRevoke({ accountToken: 'nope', deviceId: 'd1' }).code, 'AUTH_INVALID')
})

test('不存在的设备 —— 明确 404，不静默成功', () => {
  const r = makeRelay()
  r.accountTokens.set('t1', { credentialId: 'c1' })
  assert.equal(r.deviceRevoke({ accountToken: 't1', deviceId: 'ghost' }).code, 'NO_SUCH_DEVICE')
})

// ── 中继标记「这是客户端页面」（2026-12-05）──────────────────
//
// host 要区分「直连的 host 页面」与「经中继转发的 client 页面」，
// 而两者到了 host 那层长得一样 —— 除非中继主动说明。
//
// **这一侧加是对的**：浏览器伪造不了「中继没加」这件事。
test('中继给转发的请求加客户端页面标记', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(new URL('../../src/tunnel.js', import.meta.url), 'utf8')
  assert.match(src, /CLIENT_PAGE_HEADER = 'x-dsh-client-page'/, '没有定义标记头')
  // 同名头要先剔掉 —— 不让上游带着假值进来
  assert.match(src, /if \(lower === CLIENT_PAGE_HEADER\) continue/, '没有剔掉伪造的同名头')
  // 最后追加我们自己的那一份
  assert.match(src, /out\.push\(\[CLIENT_PAGE_HEADER, '1'\]\)/, '没有追加真值')
})

// ## passkey 那条路不许被密码检查挡住（2026-12-06）
//
// `passkey/finish` 验完签名之后调 `login({ passkeyAccount, credentialId })`，
// 而 `login()` 第一件事就是查 email / password —— 那两个字段根本不在。
//
// 于是它 400，**passkey 登录从第一天起就不可能成功**。
test('login 先认 passkeyAccount，不要求密码', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(new URL('../../src/main.js', import.meta.url), 'utf8')
  const at = src.indexOf('async function login(body)')
  const block = src.slice(at, at + 1600)
  // passkey 分支在密码检查之前
  // **跳过注释**：那段注释里正写着 passkeyAccount 这个词。
  const code = block.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n')
  const passkeyAt = code.indexOf('passkeyAccount')
  const passwordAt = code.indexOf('const password =')
  assert.ok(passkeyAt > 0, '没有 passkey 分支')
  assert.ok(passkeyAt < passwordAt, 'passkey 分支在密码检查之后 —— 会被它挡住')
})

// ## 签名必须与 Map 兼容（2026-12-06）
//
// `devices` 从 `new Map()` 换成 DeviceStore 时，我把它写成了 `set(device)`，
// 而调用处是 `set(id, device)`。于是 key 落到 `"undefined"` 上 ——
// 磁盘里出现 `"devices": { "undefined": {...} }`，
// 而症状是「查不到 host（404）」，离真因很远。
test('DeviceStore.set 接受 (id, device) 与 (device)', async () => {
  const { DeviceStore } = await import('../../src/device-store.js')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { randomUUID } = await import('node:crypto')
  const path = join(tmpdir(), `dev-${randomUUID()}.json`)

  const s = new DeviceStore(path)
  s.set('A', { deviceId: 'A', role: 'host' })
  assert.equal(s.get('A')?.role, 'host', 'Map 风格的 set 没生效')
  s.set({ deviceId: 'B', role: 'client' })
  assert.equal(s.get('B')?.role, 'client', '单参数的 set 没生效')

  // **key 不许是字面量 "undefined"** —— 那正是这次的症状。
  const reloaded = new DeviceStore(path)
  assert.equal(reloaded.get('undefined'), undefined, '写进了 "undefined" 这个 key')
})

// ## passkey 凭据也要落盘（2026-12-06）
//
// 它记的是「这台机器用哪把钥匙」。丢掉它 = 所有 host 要重绑，
// 而那不是零存储该付的账（零存储说的是不记行为，不是不记身份）。
test('PasskeyStore 落盘并拒绝空 credentialId', async () => {
  const { PasskeyStore } = await import('../../src/passkey-store.js')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { randomUUID } = await import('node:crypto')
  const path = join(tmpdir(), `pk-${randomUUID()}.json`)

  const s = new PasskeyStore(path)
  s.set('CID1', { id: 'CID1', userHandle: 'UH', publicKey: 'PK', counter: 0 })
  const reloaded = new PasskeyStore(path)
  assert.equal(reloaded.get('CID1')?.publicKey, 'PK', '重启后读不回来')

  // **不许静默写成 "undefined"** —— 那会让查询永远落空。
  assert.throws(() => s.set(undefined, { id: 'x' }), TypeError)
  assert.throws(() => s.set('', { id: 'x' }), TypeError)
})

// ## 钥匙由 host 在首次连接时交上来（2026-12-07）
//
// 绑定只在 host 那边发生，中继不参与。而中继要验「登录的人是本人」，
// 就得有那把钥匙的公钥。
//
// **中继不验证这一份的真实性** —— 它验不了，也不该验：
// 「这把钥匙属于这台 host」是 host 的判断。
test('adoptCredential 存下公钥，且不覆盖已存在的', async () => {
  const { PasskeyService } = await import('../../src/passkey.js')
  const svc = new PasskeyService({ rpID: 'localhost', origin: 'http://localhost' })
  assert.equal(svc.adoptCredential({ credentialId: 'C1', publicKey: 'PK1', userHandle: 'UH' }), true)
  assert.equal(svc.credentials.get('C1').publicKey, 'PK1')
  // **已存在的公钥不许被悄悄换掉**
  assert.equal(svc.adoptCredential({ credentialId: 'C1', publicKey: 'PK2', userHandle: 'UH' }), false)
  assert.equal(svc.credentials.get('C1').publicKey, 'PK1')
})
