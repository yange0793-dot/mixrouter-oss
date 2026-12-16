# 命令行与运行边界

这份文档是 `mixctl` 与运行期边界的完整参考:全部子命令、端口与数据目录、客户端接入命令、
槽位与会话活动、日志与归档、备份与还原、只读诊断、可选常驻。

要"在哪里改什么"看[快速开始](quick-start.md);机制细节看[参考手册](reference.md);
按症状排查看[故障排查](troubleshooting.md)。README 只保留最常用的几条命令。

## 1. 命令总览

```text
./mixctl start | stop | restart | status | ls | slots | open | help
./mixctl data-dir
./mixctl data-dir --move <绝对路径> [--apply]
./mixctl explain <claude|codex> <model> [--kind <kind>] [--session <cc:…|cx:…|fp:…|cxf:…>] [--ua <s>] [--body <文本>] [--json]
./mixctl explain <model>                                                    (app 缺省 claude)
./mixctl explain --input <file|-> [--json]
./mixctl split <主渠道ID> <主模型> <子代理渠道ID> <子代理模型> [--apply]
./mixctl split subagent <渠道ID> <模型> [--apply]
./mixctl route <claude|codex> [--slots]
./mixctl backups [--json] [<文件名前缀>]
./mixctl backups --diff <备份名> [--file <现役路径>] [--json]
./mixctl restore <备份名或路径> [--file <受管现役路径>] [--dry-run | --yes] [--json]
./mixctl logs [n] [--history] [--since <时间>] [--until <时间>] [--cursor <游标>] [--limit <条数>] [--json]
./mixctl logs [n] [--app <claude|codex>] [--provider <渠道>] [--model <模型>] [--session <会话>] [--status <ok|err|状态码>] [--slot <槽名>] [--err_class <错误分类>]
./mixctl probe <渠道ID或渠道名> [模型...] [--key-id <KeyID>] [--wire <anthropic|responses|chat|gemini>] [--json]
./mixctl sessions
./mixctl gc [<天数>] [--apply] [--archives-only]
```

`start` / `stop` / `restart` 管后台进程(pid 在 `.run/mixrouter.pid`);`status` 同时核对
运行进程加载的源码指纹。如果 PID 仍存活，但无法确认进程属于当前目录，控制命令会中止并保留 PID 文件。
若 `status` 显示控制台 PID 不匹配，请先检查运行目录和端口。`--slots` 只对 `route claude` 有效;Codex 槽位不是客户端 env,
`mixctl route codex --slots` 会被直接拒绝;普通 `route codex` 已自动使用可用主槽与审查槽别名。
`route` 只接受 `claude` 与 `codex` 两个客户端(旧的 `route zcode` 已移除),
会写客户端配置,查询状态请用 `status` 或 `slots`。`backups`、`restore`、`data-dir` 和 `gc` 是本地命令。
`logs [n]` 可离线尾读，带选项时需要控制台运行。`explain` 通过控制台预览路由，Codex 写作 `explain codex <model>`。
`probe` 通过控制台对每个模型发一次真实生成请求，会消耗额度。省略模型时使用渠道登记的模型，任一模型失败时退出码为 1。

## 2. 端口、端点与数据目录

代理端口 **8787**,按端点自动分派到对应渠道组:

| 端点 | 协议 | 渠道组 |
| --- | --- | --- |
| `POST /v1/messages`、`/v1/messages/count_tokens` | Anthropic | Claude Code |
| `POST /pi/v1/messages`、`/pi/v1/messages/count_tokens` | Anthropic | Pi 使用 Claude 组渠道 |
| `POST /v1/responses` | OpenAI responses(Codex 母语) | Codex |
| `POST /v1/responses/compact` | OpenAI responses | Codex(`responses` 渠道原样透传) |
| `POST /v1/chat/completions` | OpenAI chat | Codex(`wire_api=chat` 的渠道) |
| `POST /v1beta/models/<模型>:streamGenerateContent`、`:generateContent`、`:countTokens` | Gemini | Claude 组 |
| `POST /agy/v1beta/models/<渠道ID>/<模型>:streamGenerateContent`、`:generateContent`、`:countTokens` | Gemini 入口 | agy 使用共享渠道登记的模型与协议 |
| `GET /v1/models` | 只读模型清单 | Codex 组 + 路由目标 |
| `HEAD` 请求上表中的 Messages、Responses 和 Chat 路径（含 Pi） | 探活 | — |

生成请求必须是 `Content-Type: application/json` 的 POST(可带 charset)。除上述探活外，生成路径使用其他方法返回 404。响应头带
`x-mixrouter-app` / `x-mixrouter-provider` / `x-mixrouter-model` / `x-mixrouter-session`
便于排查。

控制台在 **8788**:概览、用量统计、渠道与 Key、压缩设置、会话、诊断、设置与备份。渠道支持搜索、筛选、
测试、编辑、删除与客户端接入;「压缩设置」集中压缩专用渠道/模型/Key 与 Claude 压缩上下文窗口;
会话页显示实际使用的模型和槽位。诊断日志可按协议组和短 ID 找回对话。「用量统计」按区间汇总请求数、tokens、缓存命中率、
速度与首字延迟,只报真实消耗,不折算金额。控制台与代理都只接受**字面量回环 Host**:
`127.0.0.1:端口` 或 `[::1]:端口`(当前服务只绑 IPv4)。用 `localhost` 或自定义域名访问
会得到 403——这不是故障,是 DNS rebinding 防护。写请求拒绝跨站/异源来源。

**启动入口与数据目录**:

- `npm run local` 是面向新安装的前台入口。它默认把数据放在用户主目录下的
  `.local/share/mixrouter/data`,支持 `--data-dir <绝对路径>`、`--port`、`--ui-port`,
  不写源码目录、不改客户端配置、不安装后台服务。若源码目录里已有存量数据
  (`providers.json` 等)且未通过 `--data-dir` 或 `MIXR_DATA_DIR` 指定目录，它会**拒绝静默开空库**。
- `npm start`、`node mixrouter.js` 和 `mixctl` 的本地文件命令依次采用 `MIXR_DATA_DIR`、有效的 `.run/data-dir` 指针、代码目录。
  `./mixctl data-dir` 显示本次命令解析出的路径与来源。`--move` 默认预览，`--apply` 才备份、复制、校验并更新指针，不重启服务或修改环境变量。
  用 `mixctl` 清点或恢复 `npm run local` 的数据时，在当前终端设置相同的 `MIXR_DATA_DIR`。
- `mixctl start` 是后台常驻入口。
  `npm run local` 是前台进程、没有 pid 文件,不由 `mixctl` 管理:停止用 Ctrl+C,
  重启就是再跑一次同一命令;只有 `mixctl start` 起的实例才用 `mixctl restart`。

数据文件是 `providers.json`(含明文 Key,`0600`)、`routes.json`(现在只承载压缩设置;
旧版本的通用规则字段留在盘上但**不再执行**)、`slots.json`、`sessions.json` 与 `logs/`。
服务启动只读不写,不会删除或改写这份历史数据;但保存压缩设置或服务正常退出时,
`routes.json` 会被内存里的归一化结果整体重写,已废弃条件与顶层 `default` 不会写回。
这些都是本机状态,不要提交到 git 或随发布包分发。
把 `MIXR_DATA_DIR` 指到一个固定目录,升级换代码时数据才不跟着代码走;
更换代码目录且没有有效指针时，旧入口可能读到空库。

**兼容监听**:`MIXROUTER_ALT_PORTS=15721`(逗号分隔)时,本进程在别的端口上也服务同一个
代理,用于接管旧客户端里写死的端口;端口被占用只告警,不影响主端口。

## 3. 客户端接入

路由模式下，客户端使用本机占位令牌，代理转发时才注入渠道 Key。直连模式会将渠道 Key 写入客户端配置。
`mixctl route` 通过运行中的服务写入。路径覆盖变量应在服务启动前设置，本地 `backups` / `restore` 也要使用同一组变量。

### Claude Code

```bash
./mixctl route claude               # 更新连接地址和占位令牌
./mixctl route claude --slots       # 同时写入已绑定槽位的别名，清除未绑定槽位的旧 mixr-* 值
```

默认修改 `~/.claude/settings.json` 的 `env`，可用 `MIXR_CLAUDE_SETTINGS` 指定文件。
默认端口下写入 `ANTHROPIC_BASE_URL=http://127.0.0.1:8787`（不带 `/v1`）和 `ANTHROPIC_AUTH_TOKEN=mixrouter-local`。
Claude Code 直连只支持 Anthropic，Responses、Chat 和 Gemini 渠道需要路由转换。

### Codex

```bash
./mixctl route codex                # config.toml 顶层 model_provider 换成 mixr-router
```

默认修改 `~/.codex/config.toml`，可用 `MIXR_CODEX_CONFIG` 指定文件。顶层 `model_provider` 换成本机 provider，
可用的 `main` / `reviewer` 自动写为 `model` / `review_model` 的槽位别名,
`model_catalog_json` 指向托管目录。缺少两个默认槽时,普通接入用首个启用且有默认模型与 Key 的
Codex 渠道补齐。已有无效槽不覆盖，需先修复。选中 profile 时拒绝改写全局配置。
默认端口下，本机 provider 使用 `base_url = "http://127.0.0.1:8787/v1"`（带 `/v1`）、
`wire_api = "responses"` 和 `experimental_bearer_token = "mixrouter-local"`。Codex 直连只支持 Responses。
首次切换接入后让客户端重新读取连接配置;已接入后的槽位落点变更不需要再重启,见下节。

### Pi

在控制台 Pi 页面同步模型目录、选择主模型与子代理模型。Pi 使用独立地址 `http://127.0.0.1:8787/pi`，
配置位于 `~/.pi/agent`，可用 `PI_CODING_AGENT_DIR` 指定目录。Pi 和 [agy](#agy) 均不使用 `mixctl route`。

> 旧的 `./mixctl route zcode`、`MIXR_ZCODE_CONFIG`
> 与 ZCode 接入向导入口都已移除;`~/.zcode/v2/config.json` 不再由本项目读写。
> 以前接过的话,按[升级与回退](upgrade-and-rollback.md#4-把客户端恢复成原来的配置)手工撤销。

## 4. 槽位与会话

**Claude Code 五个固定槽**:`main` / `opus` / `sonnet` / `haiku` / `subagent`,
别名 `mixr-<槽名>`,分别写 `ANTHROPIC_MODEL` / `ANTHROPIC_DEFAULT_*_MODEL` /
`CLAUDE_CODE_SUBAGENT_MODEL`。在控制台「渠道」页的槽位表里绑定「渠道 @ 模型」,
再点「应用槽位到客户端」。旧版本遗留的 `fable` 槽不再使用,加载时会从内存槽表清理。

**Codex 自拟槽名**(如 `worker` / `reviewer`):在控制台「渠道」页 Codex 标签下添加,
然后用 `codex exec -m mixr-worker`。每个槽分别选择渠道与落点模型,可选渠道登记项或自定义模型;
模型留空继承渠道默认 `model`,不修改渠道库默认值。已接入路由后，修改槽位主目标会同步托管模型目录，
后续 `mixr-main` / `mixr-reviewer` 等别名请求按新落点转发,无需另点应用。
首次接入用 `./mixctl route codex`,命令行仍没有 `route codex --slots` 参数;
`POST /api/router/codex {"slots":true}` 保留为严格要求两个槽都可用的接入接口。
槽位保存不改 Codex 推理强度;原生选择器缓存显示名,重新打开客户端才读取新目录。
profile、项目覆盖和未登记的真实模型名不自动跟随主槽。
仅与登记项精确匹配的旧默认 ID 同时满足原生 Codex 标识、本地路由凭据、可靠 `cx:` 会话与
本机受管接入配置时按兼容映射跟随;标识支持现有 CLI 形式及 `codex_desktop/`,不放宽其它未知
`codex_*` 前缀。显式 `-m` 选择同一旧默认 ID 也会命中,因为请求上无法区别它与仍持有旧默认
的会话。无关原生模型 ID 与其它 OpenAI 客户端不受影响。

Claude 与 Codex 槽位都可在控制台「槽位后备池」编辑备池(`pool`)的顺序、成员模型与权重，
也可通过 `PUT /api/slots` 维护；候选来自 `GET /api/slots/candidates`，只返回登记了同一模型的
启用渠道。手动会话绑定优先于槽位。未绑定时按槽位自己的策略选择，**不复用**对话的自动渠道粘性，不改写对话绑定。
保存主渠道或模型仍保留未带出的 `pool` / `strategy` / `dropTools`;清空备池必须明确传
`pool: []`。可选 `expected_slot` 做乐观并发检查，槽位已被别处改过时返回 409。Codex 槽位
只改备池时不重写客户端 TOML 与托管模型目录。

`./mixctl sessions` 列出活跃会话、最近实际渠道和完整会话键。控制台「会话」可以查看一条会话的历史日志，或删除该条活动记录。

- 会话标签(工作目录 / 首条用户消息片段)存在 `sessions.json` 的会话记录里,
  **不写进请求日志或 `/api/metrics`**,但 `sessions.json` 本身是敏感文件,
  不要提交或外发。`MIXR_SESSION_LABEL=0` 可关闭标签采集。

## 5. 压缩、日志与归档

- **压缩模型**:控制台左侧「压缩设置」→ 压缩模型/Key,或 `GET/POST /api/compact`。它只改
  压缩专用目标,不动主模型与普通转发。Key 默认跟随渠道当前账号;固定 `key_id` 只影响压缩,
  且只支持单渠道。失效时返回 `provider_key_unavailable_error`。压缩识别只读最后一条 user
  消息的直接文本,命中判据见[参考手册](reference.md#6-压缩设置与压缩窗口)。
- **压缩窗口**:控制台「压缩设置」→ 压缩上下文窗口,或 `GET/POST /api/compact/window`,
  改磁盘配置里的 `autoCompactWindow`,接受 `100k`–`1M` 或 `auto`。
  环境变量 `CLAUDE_CODE_AUTO_COMPACT_WINDOW` 优先于磁盘设置,保存不会热改运行中的会话。
  「压缩设置」在左侧导航有独立入口(视图 `#compact`,旧 `#routes` 链接会归一到这里);
  `PUT /api/routes` 已移除(打过去固定回 410,说明通用规则不再存在)。
- `mixctl logs` 优先查询 `GET /api/logs`，默认返回最近 20 条。服务启动时从磁盘恢复最近 1,000 条记录，更早的记录用 `--history` 查询。
  带选项查询时**服务必须运行**。仅当控制台不可达时，`mixctl logs [n]` 才退回本机 `requests.jsonl` 的有界尾读。
  游标是短期快照,`CURSOR_EXPIRED` 时重新发起查询,不能当永久书签。
  路由准备阶段的本机拒绝在返回错误前同步入日志,`attempts` 与 tokens 为 0、渠道与出站模型
  及 `rule` / `slot` 为空,不发上游。记录日志不额外创建/结算会话或尝试过程、不计为 active;
  无路由失败不新建会话,固定 Key 等准备路径此前可能已有记录。不回填历史,
  入口安全/格式校验错误不记入这类日志。
  统计包含这些新拒绝;0 tokens 本身不代表有没有调用上游,需结合 `attempts` 与错误码。
  `GET /api/stats` 聚合当前内存窗口,`history=1` 查磁盘;`by_slot` 只按日志里明确记录的
  槽位统计,空槽记 `none`,旧日志缺字段记 `unknown`,不拿模型名猜。
- **返回归档默认关闭**:只有以 `MIXR_RESPONSE_ARCHIVE=on` 启动才开启。
  它保存上游响应正文,每次尝试一个私有目录(`0700`/`0600`),raw 与 derived **分别最多 16MiB**,
  最多 100 份归档,**不自动删除旧档**。已知渠道 Key 与本次客户端凭据
  会被替换,但**响应正文仍可能含其他敏感数据**,分享前逐份检查。
- **运行期清理**:`responses` 归档目录与 `logs/launchd.log` 由 `MIXR_LOG_RETAIN_DAYS`
  (默认 2 天,`0` 关闭)清理。`mixctl gc` 默认预览，`--apply` 才执行，`--archives-only` 只处理 `responses/`。`requests.jsonl` 另有一套
  UTC 日界 + 5MiB 轮转,默认保留 30 天。

## 6. 备份与还原

`mixctl backups` 按文件清点渠道库 `providers.json`、Claude 和 Codex 配置的同目录备份。
设置了 `PI_CODING_AGENT_DIR` 或已有 `~/.pi/agent` 时，还会分别清点 Pi 的 `models.json` 和 `settings.json`，即使目录里只剩备份。
普通改写前备份已有文件，每个文件默认保留 5 份。首次创建没有旧版可备份。

```bash
./mixctl backups settings.json       # 列出所有文件名匹配此前缀的备份池
./mixctl backups --diff <备份名> --file <现役路径>
./mixctl restore <备份名或路径>       # **默认只预览**，不写文件
./mixctl restore <备份名或路径> --yes # 确认后恢复，文件缺失时原位重建
```

Claude 与 Pi 的 `settings.json` 同名时，`backups --diff` 即使给完整备份路径也要用 `--file` 指明现役文件。
差异预览只按格式脱敏，自定义 Key 可能保留。`restore` 可用完整备份路径或 `--file <受管现役路径>` 消歧，Pi 两个文件分别恢复。
`restore` 只接受受管文件原目录里的 `.bak-mixui-*`，拒绝链接、目录与超过 512 KiB 的文件。
现役文件存在时先另存安全备份，缺失时直接重建，若目标已被并发创建则中止。恢复不轮换备份，不自动重启进程。
TOML 只接受普通表、单行字符串、单行一维字符串数组、布尔与十进制数,其他合法语法报 `unsupported_toml`
—这是拒绝自动恢复,不是判定配置损坏。恢复前请停止对应客户端与路由器。

## 7. 只读诊断

```bash
./mixctl explain claude claude-opus-5
./mixctl explain codex gpt-5 --kind chat/completions
./mixctl explain --input body.json
```

`explain` 与 `POST /api/routing/preview` 复用真实 resolver,零副作用、不回显凭据,
且只解释当前快照,不承诺上游成功。离线故障注入脚本**默认离线**:

```bash
node scripts/diagnose-upstream.js --help
node scripts/diagnose-upstream.js --scenario mixed --concurrency 2 --requests 8
```

它起临时实例、上游只连本地故障桩,不读真实配置或 Key。会花钱的渠道模式必须显式确认:

```text
MIXR_DATA_DIR=/absolute/path node scripts/diagnose-upstream.js --mode provider --provider ID --requests N --confirm-run [--model NAME]
```

`--confirm-run` 只是执行确认,不等于取得账号使用授权。该模式**未实际测试真实上游**,
低输出上限也不承诺零费用。

## 8. 常驻(可选,launchd,macOS)

想要开机自启与崩溃拉起,可以放一个 LaunchAgent 指向仓库里的 `scripts/launchd-run.sh`:

```xml
<key>ProgramArguments</key><array>
  <string>/bin/sh</string><string>/绝对路径/mixrouter/scripts/launchd-run.sh</string>
</array>
<key>WorkingDirectory</key><string>/绝对路径/mixrouter</string>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
```

脚本先写 `.run/mixrouter.pid` 再 `exec`(exec 不换 PID),所以 `mixctl status|stop` 认的是
同一个进程;正常退出不会被拉起,非正常退出由 launchd 自愈。装了 `*.mixrouter.plist` 的机器上,
`mixctl start` 会走 `launchctl kickstart`，启动失败时报告错误，不会强制重启现有服务或另派生进程。

`scripts/install-macos.sh` 与 `app/MixrouterApp.swift` 桌面外壳是**可选、实验性**的:
安装脚本只把源码复制到一个不可变发布目录并生成建议 plist,不装载服务、不写
`~/Library/LaunchAgents`、不改客户端配置;桌面外壳需要 macOS + CommandLineTools。
新入口 `npm run service` 管理可选 macOS 登录服务，`npm run update` 明确检查官方更新，
`npm run upgrade` 校验运行包并执行受控切换与失败回退。服务安装、升级默认预览，
只有明确 `--apply` 才写入；不接管其它部署。仅切 `current` 不能代表进程已加载新代码，
完整参数与边界见[安装说明](installation.md)和[升级与回退](upgrade-and-rollback.md)。

## 9. 本机自检

```bash
npm run doctor
npm run --silent doctor -- --json      # 纯 JSON;普通 npm run 会先印命令横幅
npm run doctor -- --offline            # 完全不连接本机端口
npm run doctor -- --data-dir /absolute/path --port 8787 --ui-port 8788
```

`npm run doctor` 是本机只读检查:Node 版本、运行入口文件、数据目录可写与权限、
四个配置文件的 JSON 与顶层结构,以及回环地址上的代理/控制台是否可达。默认数据目录与
`npm run local` 相同;检查旧 `npm start` 的数据时用 `--data-dir` 明确指定。
`--offline` 不连接端口,也不建目录或改配置。

它**不发上游请求、不修改配置、不打印 Key、渠道 URL 或会话内容**,也不证明 Key 或模型可用;
配置只校验顶层结构。服务未启动属于 **WARN**,不是失败。退出码:`0` 无阻断问题(可以有警告),
`1` 发现阻断问题,`2` 参数写错。JSON 输出包含数据目录路径,分享前检查其中的用户名与本机路径。

## agy

1. 在「agy → 渠道库」选择 Claude / Pi 或 Codex。这里复用共享渠道管理，编辑地址、Key、登记模型或启停会影响使用该渠道的客户端。
2. 在「模型设置」选择一个主模型、一个子代理模型和推理强度。子代理可跟随主模型。各模型按所选渠道的协议发送。重新打开 agy 后读取已保存的主模型和推理强度，也可在 `/model` 临时切换模型。

网关接收 Gemini 请求，再按所选协议转发，响应转回 Gemini 格式。原生 Gemini 会转发 `countTokens`，其他协议使用本地字节数估算。

使用 `scripts/agy-mixr.sh` 启动 Antigravity CLI。原生可执行文件默认位于
`~/.local/libexec/antigravity/agy`，也可以用 `MIXR_AGY_BIN` 指定。原生文件已经在 `PATH` 时，
可以在项目根目录执行以下命令，`MIXR_AGY_BIN` 应指向原生文件本身。

```sh
MIXR_AGY_BIN="$(command -v agy)" ./scripts/agy-mixr.sh models
MIXR_AGY_BIN="$(command -v agy)" ./scripts/agy-mixr.sh -p '/model'
```

启动器只为当前进程设置 `GOOGLE_GEMINI_BASE_URL` 和本地占位 `GEMINI_API_KEY`。
默认网关地址是 `http://127.0.0.1:8787/agy`，自定义代理端口通过 `MIXROUTER_PORT` 传入。
`--model mixr-agy-main` 按保存的默认项启动，在参数中另传 `--model 渠道前缀/模型名` 可以临时切换。
`/model` 中带渠道前缀的条目来自共享渠道库。控制台为子代理指定模型后，子代理请求按所选渠道转发。

`GET /api/agy/config` 读取当前设置和候选模型，`POST` 以 JSON 提交 `revision` 及要修改的字段
`selected`、`subagent` 或 `thinking_level`。模型用 GET 返回的 `models[].id` 指定，`subagent` 为空串时跟随主模型。版本过期返回 409。
共享渠道保存后会同步 agy 的候选模型。子代理选择与 CLI 模型映射保存在运行数据目录的 `agy-catalog.json`。
保存时备份 `~/.gemini/antigravity-cli/settings.json`，更新 `modelProvider`、`model` 与
`customModelsConfig.customModels` 下的 `mixr-agy-` 条目，其他设置保留。重新启动 agy 使用新设置。
网关用渠道自身的 Key 请求上游，日志与用量按 `app=agy` 筛选。
