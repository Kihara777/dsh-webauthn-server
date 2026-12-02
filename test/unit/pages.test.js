/**
 * 两张页面 + 一份共用模块。
 *
 * 2026-12-02 她定的：**用独立页面而不是 m 参数选分支**。
 * 理由是维护 —— 而这条测试守的是拆分之后的三件事：
 *
 *     ① 两页确实各自只做一件事
 *     ② 共用逻辑只有一份
 *     ③ **两页都不带数据上网**
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const root = new URL('../../public/', import.meta.url)
const bind = readFileSync(new URL('bind.html', root), 'utf8')
const login = readFileSync(new URL('login.html', root), 'utf8')
const shared = readFileSync(new URL('webauthn.js', root), 'utf8')

test('两页各自只调一个动作', () => {
  assert.match(bind, /DshWebauthn\.create\(/, '绑定页没调 create')
  assert.equal(bind.includes('DshWebauthn.get('), false, '绑定页不该调 get')
  assert.match(login, /DshWebauthn\.get\(/, '登录页没调 get')
  assert.equal(login.includes('DshWebauthn.create('), false, '登录页不该调 create')
})

test('**没有 m 参数分支** —— 那正是拆分要消掉的东西', () => {
  // **只盯代码，不盯注释**：这段注释里正写着「if (mode === 'get') 那一半
  // 被测不到」这句解释。判据盯着解释代码的文字，就会把正确的东西判成违规。
  const code = shared
    .split('\n')
    .filter((line) => !line.trim().startsWith('*') && !line.trim().startsWith('//'))
    .join('\n')
  assert.equal(code.includes("mode === 'get'"), false, '共用模块里还有 m 分支')
  assert.equal(code.includes('params.get(\'m\')'), false)
  assert.equal(code.includes('params.get("m")'), false)
})

test('共用逻辑只有一份 —— 两页都从同一个文件取', () => {
  // 两页都引用同一个模块，而模块里才是真正的 WebAuthn 调用。
  assert.match(bind, /\/api\/webauthn\/page\.js/)
  assert.match(login, /\/api\/webauthn\/page\.js/)
  // **页面自己不该直接调 navigator.credentials** —— 那意味着逻辑又分叉了。
  assert.equal(/navigator\.credentials\.(create|get)/.test(bind), false, '绑定页里散落了 WebAuthn 调用')
  assert.equal(/navigator\.credentials\.(create|get)/.test(login), false, '登录页里散落了 WebAuthn 调用')
})

test('共用模块两个动作都有，且都从 fragment 读参数', () => {
  assert.match(shared, /function create\(/)
  assert.match(shared, /function get\(/)
  // **唯一的输入是 location.hash** —— 不是 query，也不是网络。
  assert.match(shared, /location\.hash/)
  assert.equal(/location\.search/.test(shared), false, '从 query 读参数 —— 那会发给服务器')
})

test('结果经 fragment 交回 host，且用 replace', () => {
  assert.match(shared, /location\.replace\(/)
  assert.match(shared, /'att'/, '没有把 attestation 放回 fragment')
  assert.match(shared, /'asm'/, '没有把 assertion 放回 fragment')
})
