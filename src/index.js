/**
 * dsh-remote-passkey —— 自托管的 DSH Remote 中继。
 *
 * ## 为什么有这个东西
 *
 * 上游 `ds-harness-remote` 的 Host 插件默认连 `https://dsh.r2049.cn`。它端到端加密，
 * 所以第三方服务器读不到内容——但「我的 dsh 此刻在线」这件事记在别人的机器上。
 * 上游只开源了一个**最小**的 `apps/server`：单账号、密码登录、**没有网页隧道、
 * 没有配对、没有多用户**。完整版「暂不承诺开源」。
 *
 * 于是这个仓库补上那些缺的：
 *
 *   · 公网 P2P 直连（上游会回落 Relay）
 *   · 网页隧道（原版最小版的 `dshWebRequest("grant")` 端点根本不存在）
 *   · WebAuthn 安全密钥登录（YubiKey 之类）
 *   · OAuth 登录
 *   · 多用户 —— 而且**用户不需要先注册账号**（凭据就是密钥）
 *
 * ## 不 fork，只依赖协议
 *
 * 唯一的上游依赖是 `@dsh-remote/protocol`（npm 公开包，依赖 zod + tweetnacl）。
 * 它自己的三条约束里有一条正好是这个仓库的地基：
 *
 *     「**中继只允许 import 类型**。运行时它一个字节都不该碰载荷（结构性零知识）。」
 *
 * 换句话说，**中继本来就被设计成可以有一份第三方实现**——我们不外乎是那份实现。
 * 转发逻辑（Noise 握手、帧路由、能力协商）在协议包里，两端都跑同一份。
 *
 * ## 兼容性的边界（要诚实）
 *
 * 认证方式是我们自己的，**原版客户端不会认识 passkey 这个 provider**。
 * 但协议层完全一致：登录成功的产物是 `{ account, token, expiresAt }`，
 * 而 `account` 在客户端眼里只是一个不透明字符串——
 *
 *     packages/plugin/src/server-api.ts:19   account: string
 *
 * 所以「换个认证方式」不触碰协议。原版 Host 插件能连我们的 server，
 * 前提是它照 `oauthProviders()` 那张表渲染。
 */
export const PACKAGE = '@kihara777/dsh-remote-passkey'
