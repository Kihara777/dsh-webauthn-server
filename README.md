# dsh-passkey-remote

自托管的 DSH Remote 中继：WebAuthn 安全密钥 + OAuth 登录，不依赖第三方服务器。

## 为什么

上游 `ds-harness-remote` 的 Host 插件默认连 `dsh.r2049.cn`。端到端加密，内容读不到——
但「我的 dsh 此刻在线」记在别人的机器上。上游只开源了最小版 `apps/server`：
单账号、密码登录、没有网页隧道、没有配对、没有多用户。

## 不 fork，只用协议

唯一的上游依赖是 `@dsh-remote/protocol`。它自己写着：

> **中继只允许 import 类型。运行时它一个字节都不该碰载荷（结构性零知识）。**

换句话说，**中继本来就被设计成可以有一份第三方实现**。

## 版本必须对齐

```
@dsh-remote/protocol  npm 0.5.4   ← hello / enc / pair-*        旧代
@dsh-remote/protocol  workspace 0.5.21 ← connect.request / signal.*  与 0.6.8 同代
```

**按 0.5.4 写出来的网关对 0.6.8 插件完全无效，而 `classifyEndpointFrameText()`
当时还判它通过**——因为它校验的是自己那一代。一个包说「合法」，不代表对端认得。

## 四个踩过的坑（都是同一个机制）

帧的 schema **会静默剥掉未声明字段**。写错字段名的表现是「帧发出去了、对端没反应」，
看起来像网络问题。

| 字段 | 我以为在 | 其实在 |
|---|---|---|
| `connectionId` | `connect.request` | 只有 `connect.accepted` 有；请求侧**没有**，由中继生成 |
| `clientDeviceId` | `connect.accepted` | 只有 `connect.incoming` 有 |
| `clientIdentityKey` | `hello` | 只有 `connect.incoming` 有；值来自**设备登记记录** |
| 做法 | 改测试数据 | **先查 `*.shape`** |

## 现状

```
✅ hello 握手（凭据校验 / 协议协商 / 替换旧连接）
✅ client → host   connect.request
✅ 中继生成 connectionId、双向会话表
✅ 中继补 connect.incoming
✅ host → client   connect.accepted
⬜ passkey / OAuth 登录
⬜ 网页隧道（dshWebRequest 的 grant 端点）
⬜ P2P 直连
```

## 跑

```bash
npm install
node src/main.js        # 8899
node --test test/providers.test.js
node test/ws-relay.mjs  # 需要 server 先起来
```
