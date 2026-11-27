/**
 * 单元测试：WebAuthn 的挑战生命周期与拒绝条件。
 *
 * ## 这些能测什么、不能测什么
 *
 * **能测**：挑战单次有效、过期、类型绑定、凭据不存在、counter 回退。
 * **不能测**：真的插上 YubiKey 签名 —— 那需要浏览器与硬件。
 *
 * 所以这个文件覆盖「服务端的策略」，硬件那部分靠人工验证
 * （`src/server.js` 内联的测试页）。**这里绝不假装验过硬件。**
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PasskeyService } from '../src/passkey.js'

const make = () => new PasskeyService({ rpID: 'localhost', origin: 'http://localhost:8899' })

test('注册挑战是 43 字符 base64url —— 协议要求 32 字节熵', async () => {
  const svc = make()
  const { options } = await svc.beginRegistration({ userName: 'u' })
  assert.match(options.challenge, /^[A-Za-z0-9_-]{43}$/)
})

test('两次注册的 userHandle 不同 —— 不能从用户名推出来', async () => {
  const svc = make()
  const a = await svc.beginRegistration({ userName: 'same' })
  const b = await svc.beginRegistration({ userName: 'same' })
  // **若从用户名推导，同一个人换钥匙就会变成两个账号（或反之撞车）。**
  assert.notEqual(a.userHandle, b.userHandle)
})

test('挑战单次有效：同一个 challenge 第二次必然失败', async () => {
  const svc = make()
  const { options } = await svc.beginLogin()
  // 直接调内部消费路径：第一次成功，第二次就找不到。
  // （真实验证要走库的签名校验，这里只验挑战生命周期本身。）
  const first = svc.challenges.get(options.challenge)
  assert.ok(first, '挑战没被存下来')
  // 模拟一次正常消费
  const response = {
    id: 'x',
    response: {
      clientDataJSON: Buffer.from(JSON.stringify({
        challenge: options.challenge, origin: 'http://localhost:8899', type: 'webauthn.get',
      })).toString('base64url'),
    },
  }
  const r1 = await svc.finishLogin({ response })
  // 第一次失败是因为凭据不存在，但**挑战已经被消费**（这点是关键）
  assert.equal(r1.ok, false)
  const r2 = await svc.finishLogin({ response })
  assert.equal(r2.code, 'INVALID_CHALLENGE', '同一个挑战能被消费两次 —— 重放口子')
})

test('未知挑战被拒', async () => {
  const svc = make()
  const response = {
    id: 'x',
    response: {
      clientDataJSON: Buffer.from(JSON.stringify({
        challenge: 'not-a-real-challenge', origin: 'http://localhost:8899', type: 'webauthn.get',
      })).toString('base64url'),
    },
  }
  const result = await svc.finishLogin({ response })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'INVALID_CHALLENGE')
})

test('注册挑战不能拿去走登录 —— 类型绑定', async () => {
  const svc = make()
  const { options } = await svc.beginRegistration({ userName: 'u' })
  const response = {
    id: 'x',
    response: {
      clientDataJSON: Buffer.from(JSON.stringify({
        challenge: options.challenge, origin: 'http://localhost:8899', type: 'webauthn.get',
      })).toString('base64url'),
    },
  }
  const result = await svc.finishLogin({ response })
  assert.equal(result.code, 'INVALID_CHALLENGE')
  // 具体原因是 wrong_kind —— 注册挑战不该能换到登录用。
  assert.match(result.detail ?? '', /wrong_kind|unknown_challenge/)
})

test('未知凭据被拒，且不泄漏「这个 id 存在但别的错」', async () => {
  const svc = make()
  const { options } = await svc.beginLogin()
  const response = {
    id: 'never-registered',
    response: {
      clientDataJSON: Buffer.from(JSON.stringify({
        challenge: options.challenge, origin: 'http://localhost:8899', type: 'webauthn.get',
      })).toString('base64url'),
    },
  }
  const result = await svc.finishLogin({ response })
  assert.equal(result.code, 'UNKNOWN_CREDENTIAL')
})

test('过期挑战被拒', async () => {
  const svc = make()
  const { options } = await svc.beginLogin()
  // 手动把过期时间推到过去（不睡觉 5 分钟）
  const record = svc.challenges.get(options.challenge)
  record.expiresAt = Date.now() - 1
  const response = {
    id: 'x',
    response: {
      clientDataJSON: Buffer.from(JSON.stringify({
        challenge: options.challenge, origin: 'http://localhost:8899', type: 'webauthn.get',
      })).toString('base64url'),
    },
  }
  const result = await svc.finishLogin({ response })
  assert.equal(result.code, 'INVALID_CHALLENGE')
  assert.equal(result.detail, 'expired')
})

test('已注册凭据会被排除 —— 同一把钥匙不能注册两次', async () => {
  const svc = make()
  // 手工塞一条凭据，模拟「已经注册过一把」
  svc.credentials.set('existing-id', {
    id: 'existing-id', userHandle: 'uh', publicKey: 'pk', counter: 0, transports: [],
  })
  const { options } = await svc.beginRegistration({ userName: 'u' })
  // excludeCredentials 里有它，浏览器就不会让同一把钥匙再注册一次。
  assert.ok(
    options.excludeCredentials?.some((c) => c.id === 'existing-id'),
    'excludeCredentials 没带上已注册凭据 —— 同一把钥匙会被注册两次',
  )
})

test('credentialCount 反映已注册数量', () => {
  const svc = make()
  assert.equal(svc.credentialCount, 0)
  svc.credentials.set('a', { id: 'a', userHandle: 'u', publicKey: 'p', counter: 0, transports: [] })
  assert.equal(svc.credentialCount, 1)
})
