> **本插件已更名为 `dsh-connect-desktop`**（0.2.0 起）。一个插件，多家桌面客户端：
> 目前支持 **Loomy（讯飞办公助手）** 与 **商汤小浣熊（Raccoon）**。
> 从旧版迁移只需两条命令 —— 见文末「从旧版迁移（0.3.0 起是破坏性变更）」。
> 注意：市场里还有一份同名 `dsh-connect-loomy` 的第三方实现（Windows-only），请以
> `github.com/diudiu62/dsh-connect-desktop` 为准。

# DSH Connect Desktop（原 dsh-connect-loomy）

把 **Loomy（讯飞办公助手）** 里已经登录的聊天模型，接到 **DSH** 的模型选择器里——装完就能像用其它模型一样直接对话，还能随时看到自己还剩多少积分。

> 只读取你在本机 Loomy 客户端已经有的登录状态。插件不提供账号、不共享凭据、不绕过计费：每次对话花的都是你自己账号的积分。

## 截图

| 账号管理 | 输入框旁的账号抽屉 | 积分概览 |
|---|---|---|
| ![账号](docs/assets/dsh-connect-desktop-accounts.png) | ![账号抽屉](docs/assets/dsh-connect-desktop-drawer.png) | ![积分概览](docs/assets/dsh-connect-desktop-credits.png) |
| 模型目录 | 诊断 | 配置 |
| ![模型目录](docs/assets/dsh-connect-desktop-models.png) | ![诊断](docs/assets/dsh-connect-desktop-diagnostics.png) | ![配置](docs/assets/dsh-connect-desktop-config.png) |
| 暗色主题 | | |
| ![暗色](docs/assets/dsh-connect-desktop-dark.png) | | |

## 小浣熊（Raccoon）—— 第二个接入的客户端

同一个插件，同一个设置卡片。只要你在这台机器上装过并登录了**商汤小浣熊桌面端**，
模型选择器里就会出现一组 `raccoon` 模型，规则和 Loomy 完全一样：

- **只读复用**：读客户端自己写的登录态（macOS 为
  `~/Library/Application Support/office-raccoon/agent/config/auth.json`），
  插件**不刷新、不写回、不上传**；令牌过期就去客户端重新登录一次。
- **能做**：对话（含思考链）、模型倍率显示、只读积分余额（可用/每日/奖励/充值分开显示）。
- **不做**：不提供账号、不共享凭据、不绕过计费；也不替你签到。
- **没有客户端就没有这一组**：未安装或未登录时，模型选择器不会多出任何东西，
  Loomy 一侧完全不受影响。

上游接口的实测记录见 [docs/raccoon-upstream.md](https://github.com/diudiu62/dsh-connect-loomy/blob/HEAD/docs/raccoon-upstream.md)（含目录字段、SSE 形状、
以及「`reasoning_effort` 不被校验」这条决定档位下拉的证据）。

## 装之前，先确认两件事

1. **电脑上装了 Loomy 桌面端，并且登录过一次**
   （插件读的是它保存的登录状态；登录一次就行，之后不用一直开着）
2. **电脑上装了 DSH**（版本 0.2.2-rc.1 或更高）

## 安装：三步

打开「终端」，把下面的命令**一段一段**粘贴执行。

**第 1 步：下载并构建**

```bash
cd ~/Documents
git clone https://github.com/diudiu62/dsh-connect-loomy.git
cd dsh-connect-loomy
pnpm install
pnpm build
```

**第 2 步：装进 DSH**

```bash
dsh plugin --profile web add link:$PWD
```

> 注意这里必须用 `link:`，不要用 `file:`。
> `file:` 会把插件**复制**一份到 DSH 里，以后你更新代码就不生效了。

**第 3 步：重启 DSH**

关掉 DSH 再打开。重启后：

- 打开 **设置 → Loomy**，能看到一张设置卡片，说明装好了
- 打开**模型选择器**，能看到 **Loomy** 一组模型，说明接上了

## 怎么用

### 1. 先确认是登录状态

打开 **设置 → Loomy**，最上面显示 **已登录** 和你的手机号就对了。

如果显示未登录：打开 Loomy 桌面端点一下登录，然后回到这里点 **重新检测**。

### 2. 选模型开始聊

在对话框下面的**模型选择器**里选 **Loomy**，再选具体模型，就能像平常一样对话了。

### 3. 随时看积分

模型选择器旁边有个小胶囊，长这样：

```
Loomy · 40,500 积分
```

数字就是**这家客户端所有账号还剩多少积分（合计）**。每次对话会扣一点，点一下胶囊可以看每个账号各自的数字和明细。

### 4. 想用多个账号？

如果你有多个 Loomy 账号（比如工作和个人的），可以都加进来，随时切换：

1. 设置 → Loomy → 点 **新增账号**，用手机验证码登录；或者点**导入**，粘贴另一台电脑导出的账号
2. 回到对话框，**点胶囊**，弹出账号列表
3. 点哪个账号，就用哪个账号的积分

账号**不会**让模型选择器变多：不管加几个号，Loomy 永远只有一组模型。用哪个号付费是
**每次调用**决定的，不是你选的那个分组决定的。

抽屉里还有一个开关：**每次调用随机选一个健康账号**。

- 打开：每次对话自动挑一个还有积分的账号，某个账号失效了会自动跳过它
- 关闭：固定用你在列表里点选的那个账号

插件还内置了两层**限流保护**（不用配置，默认开启）：

- **每账号并发上限**：同时打到上游的请求数被限制在 2（官方客户端自己的形态），
  多余的调用排队而不是发出去。改不了这个值？可以——设置 → 小浣熊 →
  「限流保护」→ `concurrency`，0 表示不限。
- **限流指数冷却**：某个账号被上游限流（小浣熊的 `200108`「异常调用」），它会被
  冷却 10 分钟；冷却期内再次命中就翻倍（20 → 40 → 80 → 160 分钟，封顶六小时）。
  全部账号都在冷却时，插件会直接告诉你最早几点恢复，而不是拿被限制的账号硬试。

### 5. 想把账号搬到另一台电脑？

在设置卡片里点某个账号那行的 **导出**，把内容复制走；到新电脑上点 **导入** 粘进去，就不用再收验证码了。

> 导出的内容**就是登录凭证本身**，等于密码。别发到群里、别提交到 GitHub。

## 常见问题

**看不到 Loomy 设置卡片？**
重启 DSH（不是刷新浏览器）。还不行就检查第 2 步装成功了没有：`dsh plugin --profile web list`。

**模型选择器里没有 Loomy？**
说明还没登录。打开 Loomy 桌面端登录一次，然后到设置卡片点 **重新检测**。

**Windows 上客户端明明登录了，卡片却一直「未登录」？**
Windows 版 Loomy 不写 `auth-session.json`——它把登录态放在 Electron 的本地存储里
（`%APPDATA%\Loomy\Local Storage\leveldb`，键名 `loomy-auth-session`）。插件会先找 JSON 文件，
都找不到时再去读这个本地存储，从 0.3.2 起这条路径是支持的。如果仍然读不到：在 Loomy 客户端里
**重新登录一次**（会重写本地存储），回来点 **重新检测**；或者干脆在卡片里用手机号验证码直接登录。
装在非常规目录时，也可以把客户端的 `auth-session.json` 路径写进 `LOOMY_AUTH_SESSION_FILE`。

**卡片提示「这家客户端还没有注册进模型选择器——原因见下」？**
这不是登录问题：登录态是好的，是插件向模型选择器注册分组的那一步被拒了
（常见原因：provider 名字被另一个插件占用，或注册瞬间赶上热重载竞态）。
这条提示旁边有一个 **重新注册** 按钮，点一下就会把注册流程再走一遍，成功后
提示自动消失；如果仍然失败，原因会换成最新的一条。「重新检测」对这类问题
没有用——它只重读登录态。

**提示「没有找到可用的 Loomy 应用配置」？**
这台电脑没装 Loomy 桌面端，或者装的位置不常见——Windows 会查 `%LOCALAPPDATA%\Programs\Loomy\resources` 和 `%ProgramFiles%\Loomy\resources`，便携版、装在其它盘（比如 `D:\Apps\Loomy`）则查不到。装上之后点 **重新检测**；装在自定义目录时，把那个 `resources\.env.prod` 的完整路径写进环境变量 `LOOMY_APP_ENV_FILE` 再重启 DSH。

**提示「登录态已失效」？**
在 Loomy 桌面端重新登录一次，然后到设置卡片点 **重新检测**。

**胶囊不显示？**
只有当前会话选中了这两家的模型时才会出现。切到其它模型它就隐藏了。

**胶囊上的数字是什么？**
是**所有账号剩余额度的合计**（点开抽屉能看到每个账号各自的数字与明细）。开了账号
轮换、这次换到谁付费，都不影响这个合计。

**胶囊上的数字是 `—`？**
那一次额度没读出来（上游限流、登录态过期、网关 403 都长这样），边框会变成虚线：
鼠标悬停能看到上游原话，点开抽屉可以点 ↻ 重试。插件只对抖动类失败静默重试两次；
**限流/额度类不重试**——那正是「别马上再来」的信号，重试只会把限制确认一遍，
所以它会把原话留在悬停里，等你自己点 ↻。
合计里只算**读得到**的账号——悬停时会点明有几个账号没算进去，打开抽屉看是哪几个。

**抽屉里某一行是 `—`？**
那一行的账号自己读不到（登录态失效、被限流），其它行不受影响；悬停看原因，
把那个账号重新登录一次即可。

**切换账号后数字没变？**
点抽屉里的 **↻** 强制重新读一次——**总额和下面每一行**都会重读（平时为了省请求有
60 秒缓存，失败过的账号还有一段"别马上再来"的静默期）。设置卡片账号段里的
「重新检测 / 刷新」走同一条路：它会强制重读额度，所以刚充值或刚在客户端换过 token
的账号，按一下就能看到结果。

**积分显示「不可用」？**
那个账号的登录状态过期了，重新登录即可；其它账号不受影响。

**账号标着「登录已失效」不动了？**
它不是被永久禁用：插件会在 **30 分钟**后自动复核一次（连续失败退到 6 小时一次），
而且只在别的账号都不可用时才会去试。客户端自己换过 token、多设备互踢结束之后，
打开抽屉点一下 ↻（或等复核到点）它就会回到轮换——不必重新登录一个其实已经好的号。

**这些等待时间能自己调吗？**
能。设置卡片里的「限流」（`config.group.limits`）与「积分」（`config.group.credits`）两组：
失败暂停的基础窗口、积分不足的暂停时长、登录失效后的首次复核等待、积分读取失败的重试
间隔，以及逐账号读余额的并发与间隔。默认值就是文档里写的那些；改完下一次调用就生效，
清空或填非法值会退回默认。

**积分不足的账号会怎样？**
读到可用余额是 0，这个账号就**立刻退出轮换**（抽屉里标「积分不足」），不再被挑中去
撞一次必然失败的调用；充值或者每日额度刷新之后，下一次读余额就会把它放回轮换，
不用等冷却走完。注意只有**读到的数字**才算——余额接口自己被限流（读不到数字）时
不会暂停账号，读不到不等于没钱。

上游把"积分不足"报成 **HTTP 200 空流**或 **没有 body 的 4xx** 时，插件不会瞎猜文案：
它拿这次调用实际花的账号去读一次余额，读到 0 才标成「积分不足」。所以早先
"抽屉/配置页上看不到任何标志"的那种账号，现在会带着徽标出现。

## 卡住了？来群里问

- **QQ 群**：`537149884`（最快，装上就能问）
- **提问题 / 提需求**：[GitHub Issues](https://github.com/diudiu62/dsh-connect-loomy/issues)

提问前先点设置卡片诊断页的 **复制诊断**，把那段文本一起贴上——里面有版本、路径和上游原话，但不含登录凭据、手机号和用户 id。

这一栏也常驻在设置卡片的**右上角**（标题旁），不用滚到底部就能点。联系方式只维护在 [`src/shared/community.ts`](src/shared/community.ts) 一处：群号已经填好，微信/邮箱还是占位符（`[WECHAT_ID]` 这种），占位符不会显示，填上真实值就会自动出现在卡片、`--help` 和这份文档里。

## 想了解更多

- **接入第三家供应商**：[接入手册](https://github.com/diudiu62/dsh-connect-loomy/blob/HEAD/docs/vendor-onboarding.md)
- **架构与为什么这样分层**：[多供应商架构](https://github.com/diudiu62/dsh-connect-loomy/blob/HEAD/docs/product/vendor-capability-architecture.md)
- **宿主 API 契约与实际路由表**：[插件契约](https://github.com/diudiu62/dsh-connect-loomy/blob/HEAD/docs/dsh-plugin-contract.md)
- **上游接口实测**：[Loomy](https://github.com/diudiu62/dsh-connect-loomy/blob/HEAD/docs/loomy-upstream.md) · [小浣熊](https://github.com/diudiu62/dsh-connect-loomy/blob/HEAD/docs/raccoon-upstream.md)
- **命令行**：`node lib/bin.js status --json`（账号与余额）、`node lib/bin.js doctor --json`（网络与登录排查，含上游活体探测）；`--vendor loomy|raccoon` 只看一家
- **配置项**：按供应商分组，形状是 `vendors: { loomy: { ... }, raccoon: { ... } }`；缺项自动回落到默认值
- **现在还不支持**：自动每日签到（Loomy 没有这个接口）、把积分转给别人

## 卸载

```bash
dsh plugin --profile web remove dsh-connect-loomy
```

然后重启 DSH。

## 许可

MIT

## 从旧版迁移（0.3.0 起是破坏性变更）

0.3.0 把「一家供应商」变成了一个**契约**（`src/vendor-sdk/contracts.ts`）：能力声明决定
路由、设置卡片的面板、以及模型选择器里的分组。代价是旧的数据与配置不再沿用：

```bash
dsh plugin --profile web remove dsh-connect-loomy
dsh plugin --profile web add github:diudiu62/dsh-connect-desktop
```

- **账号需要重新登录一次。** 新的数据目录是 `~/.dsh/storages/dsh-connect-desktop/<供应商>/`，
  旧目录 `~/.dsh/storages/dsh-connect-loomy/` 不再读取（产品决定：用户量小，一次性断干净）。
- **配置从平铺字段改成按供应商分组。** 旧 patch 里的 `baseURL` / `raccoonBaseURL` 等不再生效，
  新形状是 `vendors: { loomy: { baseURL }, raccoon: { baseURL } }`，缺省值由插件补全。
- **HTTP 路由统一到** `/plugins/dsh-connect-desktop/<供应商>/…`，CSRF 头统一为
  `x-dsh-connect-csrf`（旧的 `x-loomy-csrf` / `x-raccoon-csrf` 已移除）。
- 聊天记录不受影响：模型 identity（`provider='loomy'` / `'raccoon'`）被刻意冻结。

### 为什么值得这次破坏

新增一家供应商从「复制 2 300 行 + 祈祷别漏页面」变成**只写协议**：

```
src/vendors/<id>/index.ts   # 一个 descriptor（能力声明）+ create() 返回各 driver
```

路由、CSRF/loopback 守卫、TTL 缓存、账号池、pi-ai 适配器、设置卡片的面板，全部由
`src/core` 与 `src/client/capability` 按能力声明生成。`tests/host/vendor-contract.test.mjs`
里有一个从未在仓库中出现过的假供应商，它挂进真实 registry 后自动获得 8 条路由和一条
provider 路由——这就是那条主张的可执行形式。设计说明见
[`docs/product/vendor-capability-architecture.md`](https://github.com/diudiu62/dsh-connect-loomy/blob/HEAD/docs/product/vendor-capability-architecture.md)，
逐步接入手册见 [`docs/vendor-onboarding.md`](https://github.com/diudiu62/dsh-connect-loomy/blob/HEAD/docs/vendor-onboarding.md)。

**每次 push / PR 自动跑哪些检查**：类型与架构门禁、构建、全部测试，外加两条只能在
真实浏览器里量的门禁——五个宽度（340–700px）下不出现横向溢出、浅色与暗色两种主题下
文字对比度都不低于 WCAG AA 的 4.5:1。见 `.github/workflows/ci.yml`。本地等价命令是
`pnpm run check` 与 `pnpm run audit:visual`。
