/**
 * host 隧道登记表 —— **从 userHandle 直接找到那条隧道**。
 *
 * ## 为什么是字典而不是「逐个算哈希」
 *
 * `userHandle = sha256(hostId)[0..16]` 是**绑定时**就算好的值，而 host 拨号
 * 进来时它自己知道这个值（凭据库里有）。所以建立连接的那一刻就能登记：
 *
 *     host 拨号 → attach(userHandle, tunnel)
 *     收到 assertion → get(userHandle)        ← **O(1)**
 *
 * 而逐个算哈希是 O(在线 host 数) 次 SHA-256 —— 值不大，但没有理由做。
 *
 * ## 关于「线程安全」
 *
 * Node 是单线程事件循环，**不存在两个线程同时改这个 Map 的竞态**。
 * 所以这里不加锁 —— 加锁会让人以为有并发问题，而那是假象。
 *
 * 但有两件真事要保证，它们都在类里收口：
 *
 *     ① **断开时一定删**（否则表会漏，而漏掉的条目会指向已死的 socket）
 *     ② **同一台 host 重连时替换而不是叠加**（否则旧连接还占着那个 key）
 *
 * 写操作只经 `attach` / `detach`，外部拿不到内部 Map —— 那不是并发安全，
 * 是「别让人从旁边改」的安全。
 */
export class TunnelRegistry {
  constructor() {
    /** userHandle → { socket, hostId, connectedAt } */
    this.entries = new Map()
    /** socket → userHandle，用于断开时反查（socket 自己不带这个信息） */
    this.bySocket = new Map()
  }

  /**
   * host 拨号上来。
   *
   * **同一 userHandle 的旧连接会被关掉** —— 一台机器重连时不该有两条隧道
   * 同时活着（那会让请求随机落到旧的那条上，而旧的那条可能已经是死的）。
   *
   * @param {string} userHandle
   * @param {string} hostId
   * @param {import('ws').WebSocket} socket
   * @param {object} [tunnel]  HostTunnel 实例 —— 路由层直接用它 forward，
   *                           **不必再查一次**。
   */
  attach(userHandle, hostId, socket, tunnel) {
    if (typeof userHandle !== 'string' || userHandle === '') {
      throw new TypeError('attach: userHandle 不能为空')
    }
    const existing = this.entries.get(userHandle)
    if (existing !== undefined && existing.socket !== socket) {
      // **先关旧的再登记新的**：顺序反了的话，旧 socket 的 close 事件
      // 会在新条目登记之后才到，那时 detach 会把新的删掉。
      // **不删 bySocket 里的旧 socket**：它迟到的 close 事件还要靠这条记录
      // 认出「哦，这是被替换掉的那条」—— 而不是「我从没见过它」。
      // 而 detach 里会检查 entries 里登记的到底是不是它，所以不会误删。
      try {
        existing.socket.close(4009, 'REPLACED_BY_NEW_TUNNEL')
      } catch {
        // 已经死了的连接不该让登记失败。
      }
    }
    this.entries.set(userHandle, { socket, hostId, tunnel, connectedAt: Date.now() })
    this.bySocket.set(socket, userHandle)
  }

  /**
   * 那条隧道断了。
   *
   * **按 socket 反查**，而不是让调用方再传一次 userHandle ——
   * 断开事件里只有 socket，而传两次就多一个能传错的地方。
   */
  detach(socket) {
    const userHandle = this.bySocket.get(socket)
    if (userHandle === undefined) return false
    this.bySocket.delete(socket)
    // **只在登记的还是这条时才删**：旧的 socket 迟到的 close
    // 不能把新登记的条目带走。
    if (this.entries.get(userHandle)?.socket === socket) {
      this.entries.delete(userHandle)
    }
    return true
  }

  /** 这个 userHandle 的隧道在吗。**O(1)**。 */
  get(userHandle) {
    return this.entries.get(userHandle)
  }

  get size() {
    return this.entries.size
  }

  /** 当前在线的所有 hostId —— 管理界面用。 */
  hostIds() {
    return [...this.entries.values()].map((e) => e.hostId)
  }
}
