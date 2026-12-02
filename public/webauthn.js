/**
 * WebAuthn 页面的共用逻辑 —— 绑定页与登录页各自只是一层薄壳。
 *
 * ## 为什么拆出这一份（2026-12-02）
 *
 * 原来是**一个页面 + 一个 `m` 参数**切换 create / get 两条分支。
 * 那有两个毛病：
 *
 *     ① 意图藏在 URL 参数里 —— 看页面名字看不出它要做什么
 *     ② **分支只有一条被测到**：`if (mode === 'get')` 那一半
 *        在默认路径下永远走不到，而走不到就等于没测
 *
 * 现在：两个页面，一份逻辑，各自名字就说明意图。
 *
 * ## 它不做什么
 *
 * **一个网络请求都没有。** 页面唯一的输入是 `location.hash`。
 * 那份数据（options / pendingId / 回调地址）从 host 来、经浏览器、
 * 再回 host —— 中继连见都没见过。
 *
 * ## 纪律
 *
 * **不用模板字符串、不用正则字面量、不用反引号。**
 * 这文件会被内联进 HTML 或经 script 标签加载，而那两种环境下
 * 反斜杠与反引号出过错（2026-11-27、11-28 各一次），
 * 表现都是「按钮点了没反应」。
 */
;(function (global) {
  'use strict'

  // ── base64url ────────────────────────────────────────────────

  function b64url(buf) {
    var bytes = new Uint8Array(buf)
    var bin = ''
    for (var i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i])
    var b = btoa(bin)
    return b.split('+').join('-').split('/').join('_').split('=').join('')
  }

  function fromB64url(s) {
    var t = s.split('-').join('+').split('_').join('/')
    return Uint8Array.from(atob(t), function (c) { return c.charCodeAt(0) })
  }

  // ── 参数 ─────────────────────────────────────────────────────

  /**
   * 读 fragment。**这是这份页面唯一的输入。**
   *
   * @returns {{ ok: true, params: URLSearchParams } | { ok: false, reason: string }}
   */
  function readParams() {
    var params = new URLSearchParams(location.hash.slice(1))
    if (!params.get('p') || !params.get('o') || !params.get('r')) {
      return { ok: false, reason: '这个页面必须从 host 的管理面板打开 —— 直接访问它什么也做不了。' }
    }
    var r = params.get('r')
    // **回调地址的形态检查也要做** —— 免得把凭据送到别处。
    if (r.indexOf('http://') !== 0 && r.indexOf('https://') !== 0) {
      return { ok: false, reason: '回调地址不合法。' }
    }
    if (!global.isSecureContext || !global.navigator.credentials) {
      return {
        ok: false,
        reason: '这个地址不是安全上下文，WebAuthn 不可用。请用 https 或 localhost 打开。',
      }
    }
    return { ok: true, params: params }
  }

  /**
   * 把 fragment 里的 options 还原成 WebAuthn 要的形状。
   *
   * **二进制字段在 JSON 里是 base64url 字符串，这里要把它们还原。**
   */
  function parseOptions(params, mode) {
    var publicKey = JSON.parse(new TextDecoder().decode(fromB64url(params.get('o'))))
    publicKey.challenge = fromB64url(publicKey.challenge)
    if (mode === 'create') {
      if (publicKey.user && publicKey.user.id) publicKey.user.id = fromB64url(publicKey.user.id)
      if (publicKey.excludeCredentials) {
        publicKey.excludeCredentials = publicKey.excludeCredentials.map(function (c) {
          return { type: c.type, id: fromB64url(c.id), transports: c.transports }
        })
      }
    } else if (publicKey.allowCredentials) {
      publicKey.allowCredentials = publicKey.allowCredentials.map(function (c) {
        return { type: c.type, id: fromB64url(c.id), transports: c.transports }
      })
    }
    return publicKey
  }

  /**
   * 把结果交回 host。
   *
   * 数据带在 fragment 里 —— 不经过中继的网络栈。
   * **用 replace 而不是 assign**：别把凭据留在浏览器历史里。
   */
  function back(params, key, payload) {
    var encoded = b64url(new TextEncoder().encode(JSON.stringify(payload)))
    location.replace(
      params.get('r') + '#' + key + '=' + encoded + '&p=' + encodeURIComponent(params.get('p')),
    )
  }

  // ── 两个动作 ─────────────────────────────────────────────────

  /** 绑定：拿一份 attestation。 */
  function create(log) {
    var got = readParams()
    if (!got.ok) return log('✘ ' + got.reason, 'bad')
    var publicKey
    try {
      publicKey = parseOptions(got.params, 'create')
    } catch (e) {
      return log('✘ host 给的选项解析失败：' + e.message, 'bad')
    }
    log('→ 等待你碰一下钥匙…')
    global.navigator.credentials.create({ publicKey: publicKey }).then(function (cred) {
      log('✔ 钥匙已响应，正在交回 host…', 'ok')
      back(got.params, 'att', {
        id: cred.id,
        rawId: b64url(cred.rawId),
        type: cred.type,
        response: {
          clientDataJSON: b64url(cred.response.clientDataJSON),
          attestationObject: b64url(cred.response.attestationObject),
          transports: cred.response.getTransports ? cred.response.getTransports() : [],
        },
      })
    }).catch(function (e) {
      log('✘ ' + (e && e.message ? e.message : String(e)), 'bad')
    })
  }

  /** 登录：拿一份 assertion。 */
  function get(log) {
    var got = readParams()
    if (!got.ok) return log('✘ ' + got.reason, 'bad')
    var publicKey
    try {
      publicKey = parseOptions(got.params, 'get')
    } catch (e) {
      return log('✘ host 给的选项解析失败：' + e.message, 'bad')
    }
    log('→ 等待你碰一下钥匙…')
    global.navigator.credentials.get({ publicKey: publicKey }).then(function (cred) {
      log('✔ 钥匙已响应，正在交回 host…', 'ok')
      back(got.params, 'asm', {
        id: cred.id,
        rawId: b64url(cred.rawId),
        type: cred.type,
        response: {
          clientDataJSON: b64url(cred.response.clientDataJSON),
          authenticatorData: b64url(cred.response.authenticatorData),
          signature: b64url(cred.response.signature),
          // 有些验证器不返回 userHandle。**那不代表失败** ——
          // discoverable 凭据会把 userHandle 编进 authenticatorData。
          userHandle: cred.response.userHandle ? b64url(cred.response.userHandle) : null,
        },
      })
    }).catch(function (e) {
      log('✘ ' + (e && e.message ? e.message : String(e)), 'bad')
    })
  }

  global.DshWebauthn = { create: create, get: get, b64url: b64url, fromB64url: fromB64url }
})(window)
