/**
 * passkey 凭据 —— **这个要落盘**（2026-12-06）。
 *
 * ## 它和零存储的边界
 *
 * 中继存的东西应当是**「这台机器用哪把钥匙」**这一条，而不是
 * 会话、访问记录、谁连过谁。前者是身份，后者是行为。
 *
 * 丢掉它们的代价不同：
 *
 *     会话丢了   → 重新登录（碰一次钥匙）        ← 可以
 *     凭据丢了   → **重新绑定**                  ← 不可以
 *
 * 而在此之前它存在内存里，于是每重启一次，所有钥匙都要重绑。
 *
 * ## 存什么
 *
 *     credentialId → { userHandle, publicKey, counter, transports }
 *
 * **不存**：challenge、会话、访问记录。
 */
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

const EMPTY = { version: 1, credentials: {} }

export class PasskeyStore {
  constructor(path) {
    this.path = path
    this.data = this.#load()
  }

  #load() {
    try {
      const parsed = JSON.parse(readFileSync(this.path, 'utf8'))
      if (parsed?.version !== EMPTY.version) return structuredClone(EMPTY)
      return parsed
    } catch {
      // 第一次运行时本来就没有这个文件 —— 那不是错误。
      return structuredClone(EMPTY)
    }
  }

  #save() {
    mkdirSync(dirname(this.path), { recursive: true })
    const tmp = `${this.path}.tmp`
    writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 })
    renameSync(tmp, this.path)
  }

  get(credentialId) {
    return this.data.credentials[credentialId]
  }

  set(credentialId, record) {
    if (typeof credentialId !== 'string' || credentialId === '') {
      // **不许静默写成 "undefined"** —— 那会让查询永远落空，而症状离真因很远。
      throw new TypeError('PasskeyStore.set 需要 credentialId')
    }
    this.data.credentials[credentialId] = record
    this.#save()
    return record
  }

  delete(credentialId) {
    if (this.data.credentials[credentialId] === undefined) return false
    delete this.data.credentials[credentialId]
    this.#save()
    return true
  }

  /** 供 `credentialCount` 与 `excludeCredentials` 用。 */
  values() {
    return Object.values(this.data.credentials)
  }

  get size() {
    return Object.keys(this.data.credentials).length
  }
}
