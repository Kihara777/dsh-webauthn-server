/**
 * host 端管理面板的页面。
 *
 * ## 为什么单独一个文件
 *
 * 昨天把它内联在 `server.js` 里，结果我在模板字符串里把 `\/`、`\n`、反引号
 * 都写错过一次 —— **每个都让整个 `<script>` 解析失败，而表现都是「按钮没反应」**。
 *
 * 现在它在自己的模块里，用**普通字符串拼接**（`+`）而不是模板字符串：
 * 没有转义层，就没有那类错。而 `page-syntax` 那条测试照旧能盯它。
 *
 * ## 它显示什么（DESIGN.md 第四、五版）
 *
 *     · 正在使用的设备排最前
 *     · 每行只有一个动作：当前 = 断开，其余 = 作废
 *     · 正在使用的行：改名/作废不可用，理由写在按钮旁边
 */
export function renderAdminPage({ hostId, hostName }) {
  // **不用模板字符串**，见文件头。所有插值走 esc()。
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  return '<!doctype html>\n'
    + '<meta charset="utf-8">\n'
    + '<meta name="viewport" content="width=device-width,initial-scale=1">\n'
    + '<title>DSH Remote — 设备与凭据</title>\n'
    + '<style>\n'
    + '  :root { color-scheme: dark }\n'
    + '  body { font: 16px/1.6 system-ui, sans-serif; max-width: 48rem; margin: 3rem auto; padding: 0 1rem; background:#111; color:#eee }\n'
    + '  h1 { font-size: 1.4rem; margin-bottom: .25rem }\n'
    + '  p.sub { color:#999; margin-top:0 }\n'
    + '  ul { list-style: none; padding: 0 }\n'
    + '  li { display:flex; align-items:center; gap:.75rem; padding:.8rem; margin:.5rem 0; border:1px solid #333; border-radius:.5rem }\n'
    + '  li.active { border-color:#4a7; background:#141a14 }\n'
    + '  .grow { flex:1; min-width:0 }\n'
    + '  .name { font-weight:600 }\n'
    + '  .meta { color:#888; font-size:.85rem; overflow:hidden; text-overflow:ellipsis; white-space:nowrap }\n'
    + '  button { font:inherit; padding:.35rem .8rem; border-radius:.4rem; border:1px solid #444; background:#222; color:#eee; cursor:pointer }\n'
    + '  button:disabled { opacity:.35; cursor:not-allowed }\n'
    + '  button.danger { border-color:#a44 }\n'
    + '  .hint { color:#fc6; font-size:.8rem; max-width: 12rem; text-align:right }\n'
    + '  pre { background:#000; padding:1rem; border-radius:.5rem; overflow:auto; font-size:.85rem; white-space:pre-wrap }\n'
    + '  .ok { color:#6c6 } .bad { color:#f66 }\n'
    + '</style>\n'
    + '<h1>设备与凭据</h1>\n'
    + '<p class="sub">' + esc(hostName) + ' · <code>' + esc(hostId) + '</code></p>\n'
    + '<p><button id="bind">绑定一把新的安全密钥</button></p>\n'
    + '<ul id="list"></ul>\n'
    + '<pre id="out">就绪。</pre>\n'
    + '<script>\n'
    + SCRIPT
    + '</script>\n'
}

/**
 * 面板的脚本。
 *
 * ## 三条自我约束（都是昨天的教训）
 *
 *   ① **不用模板字符串** —— 没有转义层就没有「反斜杠被吃掉」那类错
 *   ② **不用正则字面量** —— 同上（`/\/start$/` 曾变成 `//start$/`）
 *   ③ **相对路径** —— 面板可能挂在 `/admin` 也可能挂在别的前缀下
 */
const SCRIPT = String.raw`
const out = document.getElementById('out')
const listEl = document.getElementById('list')
const log = (msg, cls) => {
  out.innerHTML += (cls ? '<span class="' + cls + '">' + msg + '</span>' : msg) + String.fromCharCode(10)
}
// 相对路径：这一页可能挂在 /admin，也可能挂在别的前缀下。
const BASE = location.pathname.replace(new RegExp('/+$'), '') + '/'

const api = async (method, path, body) => {
  const res = await fetch(BASE + path, {
    method: method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const data = await res.json()
  if (!res.ok || data.ok === false) {
    throw new Error((data && data.code) || ('HTTP ' + res.status))
    	}
  return data
}

function row(item) {
  const li = document.createElement('li')
  if (item.active) li.className = 'active'

  const grow = document.createElement('div')
  grow.className = 'grow'
  const name = document.createElement('div')
  name.className = 'name'
  name.textContent = item.name || '未命名设备'
  const meta = document.createElement('div')
  meta.className = 'meta'
  meta.textContent = (item.active ? '● 正在连接 · ' : '') + (item.userName || item.credentialId)
  grow.appendChild(name)
  grow.appendChild(meta)
  li.appendChild(grow)

  const btn = document.createElement('button')
  if (item.action === 'disconnect') {
    btn.textContent = '断开'
    btn.onclick = () => act(btn, 'disconnect', item)
  } else {
    btn.textContent = '作废'
    btn.className = 'danger'
    // **作废不可逆**：走一次确认。断开不用 —— 它是可逆的（重连即可）。
    btn.onclick = () => act(btn, 'revoke', item)
  }
  li.appendChild(btn)
  return li
}

async function act(btn, action, item) {
  if (action === 'revoke' && !confirm('作废「' + (item.name || '未命名设备') + '」？\n\n'
      + '这把钥匙从此连不上这台机器。\n'
      + 'WebAuthn 不允许我们删掉钥匙里的记录 —— 完成后会告诉你该去钥匙里删哪一条。')) {
    return
  }
  btn.disabled = true
  try {
    const result = await api('POST', action, { credentialId: item.credentialId })
    if (action === 'revoke' && result.revocation) {
      log('✔ 已作废。' + result.revocation.hint, 'ok')
    } else if (action === 'disconnect') {
      log('✔ 已断开' + (result.closed > 1 ? '（' + result.closed + ' 条连接）' : '') + '。', 'ok')
    } else {
      log('✔ 完成。', 'ok')
    }
    await refresh()
  } catch (e) {
    log('✘ ' + e.message, 'bad')
  } finally {
    btn.disabled = false
  }
}

async function refresh() {
  const data = await api('GET', 'devices')
  listEl.innerHTML = ''
  if (data.devices.length === 0) {
    const li = document.createElement('li')
    li.textContent = '还没有绑定任何设备。'
    listEl.appendChild(li)
    return
  }
  for (const item of data.devices) listEl.appendChild(row(item))
}

document.getElementById('bind').onclick = async () => {
  try {
    const result = await api('POST', 'bind', { returnUrl: location.href.split('?')[0], label: '新设备' })
    log('→ 正在跳转到安全密钥页面…')
    location.href = result.redirectUrl
  } catch (e) {
    log('✘ ' + e.message, 'bad')
  }
}

refresh().catch((e) => log('✘ 读取设备列表失败：' + e.message, 'bad'))
`
