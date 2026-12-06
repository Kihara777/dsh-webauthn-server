/**
 * 设备登记表 —— **这个要落盘**（2026-12-06）。
 *
 * ## 为什么它和「零存储」不冲突
 *
 * 零存储说的是**不记用户行为**：会话内容、访问记录、哪把钥匙连过哪台机器。
 * 而这一份记的是**这台机器是谁** —— 不是行为，是身份。
 *
 * 丢了的代价完全不同：
 *
 *     会话丢了     → 重新登录（碰一次钥匙）        ← 可以接受
 *     登记丢了     → **重新绑定**                 ← 不可接受
 *
 * 而在此之前它存在内存里，于是每重启一次，所有 host 都要重绑。
 * 那不是零存储，那是把代价转嫁给用户。
 *
 * ## 存什么
 *
 *     deviceId      机器的 id（hostId / clientId）
 *     role          host | client
 *     identityKey   Noise 身份公钥 —— 中继要靠它给 connect.incoming 填字段
 *     registeredAt
 *
 * **不存**：token、会话、访问记录。那些仍然只在内存里。
 */
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

const EMPTY = { version: 1, devices: {} }

export class DeviceStore {
  constructor(path) {
    this.path = path
    this.data = this.#load()
  }

  #load() {
    try {
      const parsed = JSON.parse(readFileSync(this.path, 'utf8'))
      // **版本要检查**：以后改结构时，旧文件不能静默被当成新格式读。
      if (parsed?.version !== EMPTY.version) return structuredClone(EMPTY)
      return parsed
    } catch {
      // 文件不存在或损坏 —— 从空开始，**不抛**：第一次运行时本来就没有这个文件。
      return structuredClone(EMPTY)
    }
  }

  /** 原子写：先写临时文件再 rename。半截 JSON 会让下次启动丢掉所有登记。 */
  #save() {
    mkdirSync(dirname(this.path), { recursive: true })
    const tmp = `${this.path}.tmp`
    writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 })
    renameSync(tmp, this.path)
  }

  get(deviceId) {
    return this.data.devices[deviceId]
  }

  /**
   * 存一台设备。
   *
   * **签名与 Map 兼容**：`set(id, device)`。原来的调用处就是那么写的，
   * 而我第一版写成了 `set(device)` —— 于是 key 落到 `"undefined"` 上，
   * 查的时候永远查不到。而那症状是「查不到 host（404）」，离真因很远。
   */
  set(deviceId, device) {
    // 只给一个参数时也能用 —— 从对象里取 id。
    if (device === undefined) {
      device = deviceId
      deviceId = device?.deviceId
    }
    if (typeof deviceId !== 'string' || deviceId === '') {
      throw new TypeError('DeviceStore.set 需要 deviceId')
    }
    this.data.devices[deviceId] = device
    this.#save()
    return device
  }

  delete(deviceId) {
    if (this.data.devices[deviceId] === undefined) return false
    delete this.data.devices[deviceId]
    this.#save()
    return true
  }

  list() {
    return Object.values(this.data.devices)
  }
}
