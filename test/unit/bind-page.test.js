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

const html = readFileSync(new URL('../../public/bind.html', import.meta.url), 'utf8')
const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1]

test('页面有脚本块', () => {
  assert.ok(script, '没有 <script> 块')
})

test('脚本能通过语法检查 —— 解析失败就是「点了没反应」', () => {
  assert.doesNotThrow(() => new Function(script), '绑定页脚本有语法错误')
})

test('**一个网络请求都没有**', () => {
  // 这是 2026-11-28 定稿的核心：attestation 从浏览器直接送到 host，
  // 中继连「绑定成没成」都不该知道。
  for (const forbidden of ['fetch(', 'XMLHttpRequest', 'navigator.sendBeacon', 'new WebSocket']) {
    assert.ok(!script.includes(forbidden), `绑定页里出现了 ${forbidden} —— 数据会经过中继`)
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
  assert.ok(script.includes('缺少参数'), '缺参数时没有提示')
  // 而且要说清「该从哪儿打开」—— 否则用户以为页面坏了。
  assert.ok(script.includes('管理面板'), '没告诉用户该从哪里打开')
})

test('检查安全上下文 —— 不然只有一句 Cannot read properties of undefined', () => {
  assert.ok(script.includes('isSecureContext'), '没检查安全上下文')
})
