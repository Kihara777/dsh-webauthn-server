/**
 * 中继绑定页的判据。
 *
 * 这一页是**唯一由中继提供给浏览器的代码** —— 它坏了的表现和以前一样：
 * 按钮点了没反应，而服务端一切正常。
 *
 * 所以这里逐条盯：脚本可解析、不含网络请求、数据走 fragment。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// ## 2026-12-02：逻辑从页面里搬进了共用模块
//
// 原来这些判据对着 `bind.html` 的内联脚本；现在那套逻辑在
// `public/webauthn.js`，**判据跟着搬过来，而不是删掉**。
const html = readFileSync(new URL('../../public/bind.html', import.meta.url), 'utf8')
const script = readFileSync(new URL('../../public/webauthn.js', import.meta.url), 'utf8')

test('页面有脚本块', () => {
  assert.ok(script, '没有 <script> 块')
})

test('脚本能通过语法检查 —— 解析失败就是「点了没反应」', () => {
  assert.doesNotThrow(() => new Function(script), '绑定页脚本有语法错误')
})

test('页面只发一条请求，且那一条不携带任何用户数据', () => {
  // 2026-11-28 定稿的核心：**attestation 从浏览器直接送到 host**，
  // 中继连「绑定成没成」都不该知道。
  //
  // 2026-12-01 加了一条例外：页面要问中继「你存不存会话」才能如实展示。
  // **那一条是匿名的、只读的、没有参数** —— 它不改变上面那条结论。
  // **共用模块里一个请求都没有** —— 那是核心断言。
  assert.equal((script.match(/fetch\(/g) ?? []).length, 0, '共用模块里出现了 fetch')

  // **页面里只有一条**：问中继的存储策略。
  const pageFetches = html.match(/fetch\('[^']*'\)/g) ?? []
  assert.equal(pageFetches.length, 1, `页面发了 ${pageFetches.length} 条请求`)
  assert.match(pageFetches[0], /\/api\/webauthn\/info/, '唯一允许的请求是那条只读的自描述')
  // 其余通道一律不许 —— 它们都能带着数据出去。
  for (const forbidden of ['XMLHttpRequest', 'navigator.sendBeacon', 'new WebSocket']) {
    assert.ok(!script.includes(forbidden), `共用模块里出现了 ${forbidden}`)
  }
})

test('数据从 fragment 读，不从 query 读', () => {
  assert.ok(script.includes('location.hash'), '没有从 location.hash 读参数')
  // `location.search` 对应 query —— 用它就意味着参数会发给服务器。
  assert.ok(!script.includes('location.search'), '用了 location.search —— 参数会发给中继')
})

test('跳回时用 replace，不把 attestation 留在历史里', () => {
  // 用 assign 的话，用户回退一页还能看到那条带 attestation 的 URL。
  assert.ok(script.includes('location.replace('), '用了 location.replace 才对')
  assert.ok(!script.includes('location.assign('), 'location.assign 会把 attestation 留在历史里')
})

test('不用正则字面量 —— 模板/转义吞反斜杠那类坑', () => {
  // 2026-11-27 在模板字符串里把 \/ 写成 / 导致整段脚本解析失败过。
  // 这一页刻意一处正则字面量都不写。
  //
  // **判据要盯的是 `RegExp` 与 `.replace(/` 这类用法**，不是「文本里长得像
  // 斜杠」—— 第一版正则会把 'http://' 这种普通字符串也判成违规，
  // 那种误报会让这条测试被改宽，而改宽之后就再也抓不到真问题。
  for (const form of ['.replace(/', '.match(/', '.test(/', '.split(/', 'new RegExp(']) {
    assert.ok(!script.includes(form), `页面里出现了正则用法：${form}`)
  }
})

test('缺参数时给出可读的说明，而不是静默失败', () => {
  // **行为没变，措辞变了** —— 判据盯的是「有没有告诉用户该从哪打开」。
  assert.ok(script.includes('必须从 host 的管理面板打开'), '缺参数时没告诉用户该从哪里打开')
})

test('检查安全上下文 —— 不然只有一句 Cannot read properties of undefined', () => {
  assert.ok(script.includes('isSecureContext'), '没检查安全上下文')
})

test('用 host 给的 options，不自己编 user', () => {
  // 2026-11-28：原来这一页自己编了 user，于是钥匙里记下的是 dsh-remote，
  // 而设计要的是 hostId 与 host name。
  assert.ok(script.includes("params.get('o')"), '没有读 options')
  assert.ok(script.includes('publicKey.user.id'), '没有还原 user.id')
  // 不许再出现硬编码的 userName。
  assert.ok(!script.includes("name: 'dsh-remote'"), '还在自己编 userName')
  assert.ok(!script.includes('displayName: \'DSH Remote\''), '还在自己编 displayName')
})

test('缺 options 时明确拒绝，不静默降级', () => {
  // 旧版链接只有 c 没有 o。**静默降级会记下错误的信息**，
  // 而那正是这条修正要解决的问题。
  // **缺任何一个都必须拒绝** —— 静默降级会记下错误的信息。
  assert.ok(script.includes("!params.get('p') || !params.get('o') || !params.get('r')"),
    '缺参数时没有拒绝')
})

test('**两条路各自独立** —— 绑定 create、登录 get', () => {
  const html = script
  // 「不发请求」那条由上面单独一个测试盯着（它按**脚本块**数 fetch 条数，
  // 比这里的整页 grep 更准）。这里只管两种模式走同一条路。

  // 两种模式都必须走 «读 fragment → WebAuthn → 跳回»
  assert.match(html, /credentials\.create\(/)
  assert.match(html, /credentials\.get\(/)
  // 结果都经 fragment 回去，且用 replace（不留历史）
  assert.match(html, /location\.replace\(/)
  // 结果经 `'#' + key` 拼进 fragment，而 get 模式传的 key 是 'asm'。
  assert.match(html, /'asm'/, '登录结果没有走 fragment')
})

test('登录结果里的 userHandle 允许为 null', () => {
  const html = readFileSync(new URL('../../public/bind.html', import.meta.url), 'utf8')
  // 有些验证器不返回 userHandle。**那不代表失败** —— discoverable 凭据
  // 会把 userHandle 编进 authenticatorData，由验证方解析。
  assert.match(script, /userHandle: cred\.response\.userHandle \? b64url\(cred\.response\.userHandle\) : null/)
})

test('info 端点与检测同源 —— 页面不自己推断', async () => {
  // **这一条是透明度设计的核心判据**：
  // 页面显示的「支不支持自动登录」必须来自 relaySessions.capabilities()，
  // 而不是页面自己另写一份判断。两份判断一定会漂。
  const { createHarness } = await import('../support/harness.js')
  const harness = await createHarness({ serverCapabilities: ['persistent-sessions.v1'] })
  try {
    const res = await fetch(`${harness.base}/api/webauthn/info`)
    assert.equal(res.status, 200)
    const info = await res.json()
    assert.ok(info.capabilities.includes('persistent-sessions.v1'))
    // **由能力推出来，不单独判断。**
    assert.equal(info.autoLoginAvailable, true)
    assert.equal(info.storage.persistentSessions, true)
  } finally { await harness.close() }
})

test('没开持久化时 info 说清「零存储」', async () => {
  const { createHarness } = await import('../support/harness.js')
  const harness = await createHarness()
  try {
    const info = await (await fetch(`${harness.base}/api/webauthn/info`)).json()
    assert.deepEqual(info.capabilities, [])
    assert.equal(info.autoLoginAvailable, false)
    assert.equal(info.storage.persistentSessions, false)
    // **如实列出磁盘上有什么** —— 不美化，也不假装「什么都不存」。
    assert.ok(info.storage.onDisk.length > 0, '零存储不等于什么都不存，要如实说')
    assert.ok(info.storage.neverOnDisk.includes('会话内容'))
  } finally { await harness.close() }
})

test('页面把结论显示出来，不重新推断', () => {
  const html = readFileSync(new URL('../../public/bind.html', import.meta.url), 'utf8')
  assert.match(html, /\/api\/webauthn\/info/)
  // **页面里不该出现自己的能力判断** —— 它只读别人的结论。
  assert.equal(/persistent-sessions\.v1/.test(html), false, '页面自己判断了能力')
})
