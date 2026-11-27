/**
 * 单元测试：内联的 WebAuthn 测试页**是可解析的**。
 *
 * ## 这条测试为什么必须有
 *
 * 2026-11-27 她点了两次按钮，「没有任何反应」，而我一直在服务端找原因。
 *
 * 真实原因在页面里：
 *
 *     源码    location.pathname.replace(/\/start$/, '/')
 *     模板串里 `\/` 被吃掉
 *     浏览器  location.pathname.replace(//start$/, '/')   ← 语法错误
 *
 * **整个 `<script>` 解析失败 → `onclick` 从未挂上 → 点击毫无反应。**
 * 而服务端一切正常，日志里连一条请求都没有 —— 那正是「脚本根本没跑」的样子。
 *
 * 这类错**不能靠人眼看模板字符串**。所以这里把页面抠出来，
 * 用 `new Function` 编译一遍：只要那段内联脚本有语法错误，测试就红。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../../src/server.js', import.meta.url), 'utf8')

/** 把 `const PASSKEY_PAGE = \`...\`` 那段抠出来，取它的**运行时值**。 */
function renderPage() {
  const start = source.indexOf('const PASSKEY_PAGE = `')
  assert.ok(start >= 0, '找不到 PASSKEY_PAGE 定义')
  const end = source.indexOf('\n`', start)
  assert.ok(end > start, '找不到模板字符串结尾')
  const literal = source.slice(start + 'const PASSKEY_PAGE = '.length, end + 2)
  // `new Function` 会按**源码里的模板字符串**求值 —— 转义在这里同样生效，
  // 所以它拿到的是浏览器实际会收到的那份文本。
  return new Function(`return ${literal}`)()
}

/** 取出页面里全部 `<script>…</script>` 的内容。 */
function extractScripts(html) {
  return [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])
}

test('页面里的内联脚本能通过语法检查', () => {
  const html = renderPage()
  const scripts = extractScripts(html)
  assert.ok(scripts.length > 0, '页面里没有 <script> 块')
  for (const [index, code] of scripts.entries()) {
    // **`new Function` 就是语法检查**：解析失败会抛 SyntaxError。
    // 它不执行代码（函数体要调用才跑），所以没有副作用。
    try {
      // eslint-disable-next-line no-new
      new Function(code)
    } catch (error) {
      assert.fail(
        `页面第 ${index + 1} 段脚本有语法错误：${error.message}\n`
        + '—— 浏览器会整块放弃执行，于是按钮看起来毫无反应。',
      )
    }
  }
})

test('页面里没有「模板字符串吃掉反斜杠」的痕迹', () => {
  const html = renderPage()
  // 具体案例：正则字面量的 `\/` 在模板串里变成 `/`，于是 `/\/start$/` 成了 `//start$/`。
  // **`//` 在正则位置等于「空正则 + 注释」，整行剩下的都被当注释吃掉。**
  assert.ok(!/replace\(\s*\/\//.test(html), '页面里有 `replace(//` —— 正则的反斜杠被吃掉了')
})

test('页面用的端点都是相对路径 —— 直连与经反代都能用', () => {
  const html = renderPage()
  // 绝对路径 `/api/v1/...` 在经反代时（挂在 /passkey 下）会打到 dsh 上。
  assert.ok(!/post\('\/api\//.test(html), '页面里有绝对路径 post(\'/api/… —— 经反代会打错服务')
  for (const name of ['register/begin', 'register/finish', 'begin', 'finish']) {
    assert.ok(html.includes(`post('${name}'`), `页面里找不到 post('${name}')`)
  }
})

test('页面用到的所有标识符都有定义 —— 防止改实现时把定义弄丢', () => {
  const html = renderPage()
  const code = extractScripts(html).join('\n')
  // **这条是给「b64url is not defined」那次写的**：我改 base64 实现时
  // 把 `const b64url = …` 整行覆盖掉了，只剩下一行没用的常量。
  // 语法检查过得去（引用未定义变量不是语法错），运行时才炸。
  for (const name of ['b64url', 'fromB64url', 'post', 'log', 'run']) {
    assert.match(
      code,
      new RegExp(`(const|function)\\s+${name}\\b`),
      `页面脚本引用了 ${name} 但没有定义 —— 改实现时把定义弄丢了`,
    )
  }
})
