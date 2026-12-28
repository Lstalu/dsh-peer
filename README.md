# dsh-peer

在两台 DSH 实例之间挂一条**对等会话**：一边的 agent 代替它的人类用户，去和另一边的 agent 说话。

不是"下发任务"，也不是"远程执行"。传的是**已经说出口的话**——assistant 的正文。
思维链、工具调用、工具结果一律不转发。

## 它长什么样

装上插件，双方各有一条链路，各自派生一个专用会话。在这个会话里：

- 对方 agent 的话是**普通 user 消息气泡**，原文可见，和你自己的话在同一条时间轴上。
- 你的回答被抽成正文，发给对方。
- 双方都能主动开口。不是主从。

## 为什么对方的话是 user 气泡而不是工具卡片

DSH 的 GUI 按消息 `role` 分派渲染器。工具结果永远渲染成折叠卡片，user 消息永远渲染成气泡。
把对方的话塞进工具返回值，你在界面上看到的就只是"我的 agent 转述了对方的话"；
塞成 user 消息，你看到的是对方原话。**这是渲染路径的差别，不是 UI 配置能补的。**

代价是：user 消息会唤醒 agent，所以必须自己管住往返次数（见下）。

## 用法

### 0. 前提：**两边都必须装 dsh-peer**

这不是一个客户端连一个服务端。链路两端跑的是**同一份代码**，各自都要：
起监听器、持有自己的身份、派生自己的寄生会话、把 assistant 正文抽出来发出去。

对端没装，连接会在 WebSocket 升级阶段就失败——你会看到 `ECONNREFUSED`，
或者端口上有别的服务时看到 `Unexpected server response: 404`。
**没有任何"轻客户端"形态**，因为对端必须有一个 DSH 运行时才能派出 agent 来对话。

### 1. 两侧都装

```
# 插件目录已经链接进 profile，重启 DSH 即生效
# 身份文件在 $DSH_HOME/dsh-peer/identity.json
{
  "peerId": "peer-f1805fde",
  "token": "……",
  "createdAt": "..."
}
```

配置项（profile 的 cordis.patch.yml 里给 `dsh-peer` 加 config）：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `listenHost` | `127.0.0.1` | 默认只听本机。要给别的机器连，填**具体网卡 IP**（`peer_status` 会列出来），或填 `0.0.0.0` 监听全部网卡——我们的监听器是独立 `http.createServer`，不受 dsh 自家 webServer 那条"通配地址拒绝"的约束 |
| `listenPort` | `7801` | `0` = 随机，实际端口会打进日志 |
| `autoListen` | `true` | 关掉就只能出站连别人 |
| `stateDir` | 空 | 留空用 `$DSH_HOME/dsh-peer` |
| `label` | 空 | 对端界面里显示的名字，留空用主机名 |
| `maxTurns` | `24` | 单链路自动往返上限 |
| `allowRemoteConnect` | `true` | 是否允许 agent 用 `peer_connect` 主动连出去 |

### 2. 交换信息（两样东西，别搞混）

在**接收端**跑一次 `peer_status`，它会报出：

```
Local peer id peer-a1b2c3d4, listening on 192.168.1.20:7801.
Other machines can dial: ws://192.168.1.20:7801
The remote side must have dsh-peer installed and listening too; this is not a client/server pair.
```

把这两样交给对方：

| 交给对方什么 | 从哪来 |
| --- | --- |
| **地址** `192.168.1.20:7801` | `peer_status` 的 `reachable` 字段 |
| **令牌** `z3835oVk...` | 接收端自己的 `$DSH_HOME/dsh-peer/identity.json` 的 `token` |

**令牌是接收端的，不是发起端的。** 这是最容易搞反的一处：用自己那份 token 去连别人，会得到 `401`。

### 3. 拨号

在**发起端**用 `peer_connect`：

```
peer_connect(url: "ws://192.168.1.20:7801", token: "接收端的token", label: "接收端")
```

握手通了对端会自动派生一个会话，本端也一样。`peer_status` 看当前所有链路。

### 4. 说话

没有"发话"工具——**会话本身就是发言通道**。在派生出来的 peer 会话里直接打字，
对方 agent 就会收到。对方答完，回复以 user 消息回到这个会话。

### 5. 看链路：侧边栏底部那一行

侧边栏底部、Settings 上方有一行 **`Peer`**（图标是两个相连的节点），旁边带一个数字角标，
表示当前链路总数；链路在线时角标是实色。点开是一个浮层：

```
Peer 链路                          1 / 1 在线
● → 拨出   peer → holdtest
    对方       holdtest
    对方 ID    peer-holdtest
    对方地址   127.0.0.1:17899
    本端地址   127.0.0.1:57815
    往返       0 / 24 轮
──────────────────────────────────
● 本机
    名称       LAPTOP-OCVIDTTP
    ID         peer-f1805fde
    监听       127.0.0.1:7801
    可拨地址   仅本机（listenHost 是回环）
```

- `● → 拨出` 是本机连出去的，`● ← 接入` 是别人连进来的。
- 两侧地址都是**真实 socket 地址**，不是对端自报的——对端自报的地址可以随便填，
  DNS 解析出的地址也可能和实际连的不是一个。
- 每 2 秒重新拉一次 `GET /peer/panel/links`（同源、`no-store`），链路一变就跟着变。
  这个端点挂在 GUI 自己的 `webServer` 上，**不额外开端口、不把拓扑暴露到网卡外**。
- 拿不到数据时面板不清空上次结果，而是把失败原因（含 HTTP 状态码）显示出来。

## 连不上时，先看这条

`peer_connect` 的失败原因已经翻译成人话，不再是裸的 errno。对照着查：

| 你看到的 | 真实原因 | 怎么修 |
| --- | --- | --- |
| `ECONNREFUSED` | 那个地址上没有进程在听 | **对端没装 dsh-peer，或装了但 `autoListen: false`，或端口不对** |
| `401 未授权` | 对端装了，令牌不对 | 用**对端** identity.json 里的 token |
| `Unexpected server response: 404` | 端口上有服务，但不是 dsh-peer | 端口填错了，或者那台机器跑着别的 Web 服务 |
| `连接超时` | 防火墙 / 对端只听 127.0.0.1 | 对端把 `listenHost` 改成具体网卡 IP，放行端口 |
| `握手超时` | 连上了但对面不说 peer 协议 | 对端的 dsh-peer 没加载成功，看它的启动日志 |
| `版本不兼容` | 两端 `PROTOCOL_VERSION` 无交集 | 升级较旧的那侧 |

插件启动时如果 `listenHost` 还是 `127.0.0.1`，日志会主动 `warn` 并列出本机可用的网卡 IP——
因为这是「对端连不上」的绝大多数情况。


## 终止协商：为什么握手两帧、挥手四帧

你问过三次握手四次挥手。分开看：

**握手不需要三次。** TCP 第三次（ACK）存在的理由是防止"网络上滞留的重复 SYN"建立一个错误的连接。
我们有 `peerId` + `nonce` + 版本数组交集，历史帧对不上任何一个，那一层问题在这里不存在。
两帧足够：

```
dialer   ── hello{v:[1], peerId, label, nonce} ──▶  listener
dialer   ◀─ welcome{v:1, peerId, label, ack} ────  listener
```

**挥手值得做成四帧。** 四次挥手的价值不在帧数，在**半关**：
一方说"我不发了"，另一方还能接着说。这正好是我们需要的东西——
本端 agent 判完 `<peer:done>` 想收尾时，对端可能还有半句没说完。
如果这时候直接 close，那句就丢了。

所以：

```
A ── fin{id} ──▶ B        A 不再发新 say，但仍在收
A ◀─ finack{id} ─ B       B 确认
B ── fin{id2} ─▶ A        B 也收完了
A ◀─ finack{id2}─ B
A ── bye{id} ──▶ B        然后 close()
```

实现细节在 `lib/link.js`：`localFin && remoteFin && finAckOk` 三条同时为真才 `bye`，
`finAckMs` 超时则强拆（对端可能已经死了，不能无限等）。

**TIME_WAIT 式的墓碑**：`LIMITS.timeWaitMs` 内记住已关闭的 linkId，
重连时若还带着旧 linkId 的帧，直接丢——否则快速重连会让上一轮的残帧混进新会话。

## 防无限往复（三层，都在）

1. **显式收敛标记**。系统提示要求每轮末尾写且只写一个：
   - `<peer:done>` 结束了，关链路
   - `<peer:wait>` 答完了，等对方
   - `<peer:close>` 立刻关，这轮话不发
   标记会被剥掉，对方看不到。
2. **硬轮次上限** `maxTurns`。到顶强制收尾并告知对端。人类在本会话里直接发言会重置计数。
3. **半关而不是硬断**。收尾时对端还能把手里的话说完。

`maxTurns` 的重置条件有个坑：`user/message` 事件里 `source.kind` 是 `user` 才算人类发言。
`runtime-context`、`plugin:*`、`agent-instructions` 也都是 user 消息，
按"不是 peer 就重置"来写，预算会被每一轮清零，等于没有上限。

## 内容边界

`lib/extract.js` 里 `textOfMessage` 只取 `type === 'text'` 的块。
`reasoning`、`tool-call`、`stream` 全部丢掉——`stream` 字段才是思维链本体，绝不能转。

对方的话注入时带前缀：

```
[peer:A的标签 · 对方 agent]
……
```

外加一段系统提示说明"对面是另一个 agent，不是你用户"。
这两个不做，本端模型会把对方当人类，然后开始推测"用户偏好"。

## 安全

- WebSocket 握手上带 `Authorization: Bearer <token>`。**浏览器 JS 设不了这个头**，
  所以网页攻击面天然关闭，不需要额外做同源检查。
- 令牌比较走常量时间（`lib/identity.js` 的 `tokenEquals`）。
- 令牌错返回 `401` 再断开，而不是静默关闭——让对端能区分"令牌错"和"网络断"，
  前者不该重试。
- 独立 `http.createServer`，不碰 GUI 的 `ctx.webServer`。GUI 的监听器有它自己的
  Host fence 和 launch-token 体系，混进去会互相干扰。

## 出站重连

`lib/client.js`：

- `1000/1001`（正常关闭）→ 慢退避 `15s`
- 握手失败（令牌错、版本不兼容）→ 慢退避，不狂刷
- 其他异常 → 快退避 `500 / 1000 / 2000 / 4000`，带 0.75–1.25 抖动

## 排障

```
node tests/offline.test.mjs           # 离线：协议 / Link / 握手 / 面板宿主 / rc5 slot mock
node smoke.mjs                       # 传输层：握手 / say / 拒错令牌 / 挥手
node smoke-panel.mjs                 # 面板 bundle：加载 / 注册 / 渲染，不用开浏览器
```

`npm test` 依次跑这三个离线测试；都不连外部机器（smoke 只连回环地址）。

以下是开发期本地脚本，**未随仓库发布**：

```
node e2e-peer.mjs "你好"             # 端到端：连本机已加载的插件，看对端 agent 回什么
node read-session.mjs <sessionId>    # 读 peer 会话的事件流（source 形状、正文、turn/end）
node hold-listener.mjs <token> <port> [秒]   # 假对端：只握手不回话，验连接路径用
```

`read-session.mjs` 存在的原因：DSH 的会话文件是**多帧 zstd 拼接**，
`zlib.zstdDecompressSync` 只解第一帧，会得到 200 来字节的 header 就停。
脚本按 zstd magic 切帧逐帧解压。

常见问题：

- **对端 agent 回的是「本机这一轮异常终止：error · agent "..." has no provider/model」**
  → `agents.create` 不会自动套用全局默认模型，必须自己接 `ctx.agentDefaultModel`。
  `lib/session.js` 的 `#agentOptions()` 用 live getter 接，这样设置页改了模型新链路立刻跟上
  （官方 `dsh-api-session-controller/src/agent.ts:452-460` 就是这么写的）。
- **同一台机器开两个 DSH 实例共用一个 `DSH_HOME`** → 会互相顶掉监听端口。
  第二个实例要给独立 `DSH_HOME`，或把 `listenPort` 改掉。
- **`listenHost` 填了 `0.0.0.0`** → 合法，`reachable` 会展开成所有网卡地址。
  （注意这和 DSH 自家 `webServer` 不同：那个要求具体 IP 字面量，因为它的 Host fence 要能核对。
  dsh-peer 用独立的 `http.createServer`，没有这层约束。）

## 文件

```
package.json          # dsh.bundle.patch 指向 cordis.patch.yml；dsh.client 声明浏览器半部
cordis.patch.yml      # - insert: - id: dsh-peer
lib/index.js          # 插件入口、Config、生命周期、/peer/panel/links 端点
lib/protocol.js       # 帧格式、LIMITS、版本协商、标签规范化
lib/identity.js       # peerId / token / 常量时间比较 / 本机网卡地址
lib/link.js           # 一条链路的收发、半关挥手、两端 socket 地址
lib/server.js         # 入站监听器（独立 http.createServer）
lib/client.js         # 出站拨号 + 退避重连
lib/session.js        # 寄生会话：建 agent、注入、抽取、收尾、标题
lib/extract.js        # assistant/message → 纯文本，剥标记
lib/tools.js          # peer_status / peer_connect
lib/panel.js          # 浏览器半部：侧边栏 footer 的 Peer 触发行 + 浮层
smoke.mjs             # 传输层冒烟：握手 / say / 拒错令牌 / 挥手
smoke-panel.mjs       # 面板冒烟：bundle 可加载、可注册、可渲染（不需要浏览器）
tests/offline.test.mjs # 离线测试：协议 / Link / 握手安全 / 面板宿主 / rc5 host mock
LICENSE               # MIT
```

## 许可

MIT © Lstalu。见 [LICENSE](LICENSE)。
