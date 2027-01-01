# dsh-auto-approve-lite

为 DeepSeek Harness（DSH）提供**会话级自动审批、三档策略和审批记录**。出现审批卡时，在对话标题栏选「只这一次」或「开启自动审批」。开启只影响这条对话的**后续新请求**，当前卡片仍由你决定。点击 ✕ 可关闭本对话的自动审批。

**v0.3.4** 适配 DSH `0.4.0-rc.2`。修复补丁移动目标漏判、文件正文误作路径、宿主回执异常时误用缓存以及旧卡片重新出现时被当成新请求的问题。沿用已有的三档策略和记录格式。

**它只加一层「哪些调用不需要问你」的判断**：档位覆盖的调用照常走完 DSH 原有流程（沙箱、其它插件守卫都还在）；档位不覆盖的调用变成一次普通审批，由官方审批卡说明原因。不改权限档、不改审批策略、不动沙箱与工具。

## 三档

在标题栏胶囊的档位下拉框或「设置 → 自动审批」中选择低、中、高档，两处会同步。当前对话已开启自动审批时，切档只影响当前对话的后续调用。关闭时，选择的是下次开启使用的默认档位，初始值为中档。正在等待的审批仍由你处理，也可用胶囊上的「升到中档 / 升到高档」处理当前这一条。

| 档位 | 说明 | 自动放行 | 仍会问你 |
| --- | --- | --- | --- |
| 低 · 工作区内 | 只动当前工作区 | 只读工具、web 搜索/抓取、工作区内读写，以及工作区外的**读**（命令名认不认识都无所谓）；下载/安装到工作区内也算 | 工作区外的写、下载到工作区外、没有本地落点的联网（`pip install`、`git push`、发布）、破坏性命令、读取凭据/密钥/系统目录（`.ssh`、`.aws`、`.dsh`、`C:\Windows` 等）、把命令藏进变量或 `-c "…"` 内联代码 |
| 中 · 工作区外与联网 | 低档 + 走出工作区 + 联网（默认） | 低档全部、工作区外读写文件、下载到工作区外、`curl`（直接输出）/`pip install`/`git push`/`ssh`/`gh`/`docker push` 等 | `rm -rf`、`format`/`mkfs`/`dd`、`sudo`、关机、`git reset --hard`、`git push -f`、`curl … \| bash` 等破坏性 / 系统级命令，以及内联代码 |
| 高 · 完全放开 | 不再拦截 | 全部（含破坏性命令） | 无（文件沙箱、cc-safety-net 之类的守卫仍独立生效） |

服务端 `web_search` / `web_fetch` 这类只读工具在任何档位都不拦截。Shell 判定根据命令中可识别的操作、路径、重定向和下载落点判断。普通未知命令在没有明显越界迹象时沿用工作区内判断。普通外部读取仍可走低档，写到工作区外需中档，凭据路径和已识别的破坏性操作需高档。编码命令、解释器内联代码和无法解析的动态调用默认交由人工确认。Shell 分类只能判断调用文本，脚本内部行为仍由 DSH 的沙箱和守卫约束。审批卡和胶囊会说明原因，例如：

> ⛔ 会写到工作区之外：这条命令的目标不在 `D:\WorkSpace` 里，只有「中」及以上才自动放行。

被拦下时有两条路，别混：

- **只来这一次** —— 审批卡上点「允许」，或胶囊上点「这次」。这一条放行，档位不变，以后同类还会问你。
- **升级当前对话** —— 胶囊上点「升到中档 / 升到高档」。只调整当前对话到足以覆盖该原因的档位，且宿主确认成功后才放行当前这一条；后续是否自动放行仍按档位与自定义规则判定。

## 审批记录

对话顶部的「审批记录」标签列出这个对话的每一条审批，一条一张卡片：

- 时间（`HH:MM:SS`）
- **自动**（插件按档位直接放行）或 **手动**（交给你在审批卡上决定）
- 工具名
- 当时生效的档位（低档 / 中档 / 高档）
- 原因：自动放行时是插件或宿主给出的理由；手动时是「超档：<为什么没自动放行>」或宿主原始的审批理由
- **调用内容**：能匹配到调用时，Shell 记录完整命令行，文件工具记录工具名和目标路径，不再把文件正文、替换文本或补丁内容当作路径写入。命令行本身可能包含敏感信息，请勿直接分享未检查的记录。升级不会改写旧记录。

列表默认只显示今天的记录，按时间从新到旧排列。点「日期范围」打开日历，依次选择开始和结束日期。两端日期都计入范围，连续点同一天两次即可只查看那天。标题处显示所选范围的总数、自动数和手动数，跨天时每条记录也会显示日期。插件不设记录条数上限，界面不提供手动删除操作。

胶囊显示在已有对话的标题栏。点击图钉或在「设置 → 自动审批」勾选「置顶自动审批胶囊」后，当前对话关闭自动审批时也会显示「自动审批未开启」，可从胶囊直接开启。取消置顶后，胶囊恢复按自动审批状态和待审批提示显示。置顶是此客户端的显示偏好，适用于各对话。开启、关闭或切换已开启对话的档位时，胶囊会等宿主确认后再更新状态。

「自动审批」这个开关**跟着对话持久保存**：开启后刷新页面、重启应用都还算开着，直到你点胶囊上的 ✕ 或输入 `/autoapprove off`。真正的拦截判定在宿主进程里，而且以宿主确认为准：开启时客户端先记录当时正在等待的审批，只有后续新审批才可由自动档处理；页面加载时只读取宿主状态并对齐，不会因陈旧的浏览器状态重新开启。宿主状态未确认时客户端不会自动放行（退化成普通人工审批）。只放行一次请用「只这一次」，它不会打开这个开关。

### 数据存在哪

在「设置 → 自动审批 → 存储位置」可以查看并复制插件实际使用的目录。每个目录列出其中的插件文件及用途，包括会话开关和档位、自定义规则、可选调试日志、审批记录和写入中断时可能留下的临时文件。自定义位置也会显示，同一目录只列一次。

手动清理时，先复制所需路径，再停用或卸载插件。按用途删除对应文件即可；若目录与其他应用或插件共用，请保留目录及其他文件。要保留历史，请先确认没有待保存记录，并保留审批记录 JSON。需要一并清理客户端偏好或待保存副本时，在开发者工具的「本地存储（Local Storage）」中，仅删除对应 DSH 网址下以 `dsh-auto-approve-lite/` 开头的键。不同端口的站点存储独立。若要保留历史，请在确认旧记录和待保存副本都已写入宿主文件后，再删除相应的浏览器条目。

| 数据 | 位置 | 生命周期 |
| --- | --- | --- |
| 审批记录（时间 / 自动或手动 / 档位 / 工具 / 原因 / 命令行） | `$DSH_HOME/auto-approve-lite/records/`，每个会话一个 JSON 文件（未设置 `DSH_HOME` 时使用 `~/.dsh`） | 重启宿主、更换桌面端口、归档或恢复会话后可继续读取 |
| 本次运行的调用台账 | 宿主进程内存 | 用于把调用命令行匹配到审批记录 |
| 默认档位 | localStorage `dsh-auto-approve-lite/level/v1` | 全局默认，新开启的对话使用 |
| 胶囊置顶 | localStorage `dsh-auto-approve-lite/pinned/v1` | 同一客户端地址刷新后保留。桌面端口变化后可能需要重新设置 |
| 已开启对话的档位 | localStorage `dsh-auto-approve-lite/session-levels/v1` | 会话级，以宿主状态为准 |
| 「已开启」的对话 | 本地存储（`dsh-auto-approve-lite/v1`） | 会话级缓存，关闭自动审批后清除 |
| 宿主侧的档位状态 | `~/.dsh/auto-approve-lite/armed.json` | 重启及会话卸载时保留，关闭自动审批后清除 |
| 自定义规则 | `~/.dsh/auto-approve-lite/rules.json` | 全局一份 |

宿主把每个对话的档位写进 `armed.json`，所以插件重载、宿主重启都不会丢掉「这条对话已开启中档」这件事；页面每次加载会读取宿主状态，不会仅凭浏览器保存的开关重新武装。宿主状态关闭时，客户端也会清除本地开关。

升级后，页面会把当前网址下能读取的旧审批记录迁入宿主文件。迁移可安全重试，宿主确认存盘后才清理已迁入的旧副本。旧记录如果保存在另一个端口的浏览器存储里，需从原网址读取才能迁移。新记录等待宿主确认期间，客户端保留待重试副本。

DSH 0.2.2-rc.5 的 `api-session/removed` 也会在可恢复的会话实例卸载时发出。客户端收到它后作废该会话正在等待的请求，并保留记录。目前缺少独立的永久删除通知，彻底删除会话后，宿主文件中可能仍保留对应记录。

## 自定义规则

「设置 → 自动审批」底部可以写两类规则，每类最多 200 条，超出时不保存。一行一条，支持 `*`（任意字符）与 `?`（单个字符），大小写不敏感：

高档忽略自定义规则：本会话的工具审批（包括请求扩大沙箱权限）自动按「允许一次」处理，不切换会话的默认权限。宿主直接拒绝而不提供审批的操作不会因此获准。

- **强制确认**：低、中档命中就每次都问你，优先于强制放行，也优先于普通档位判断。例如 `git push *`、`*deploy*`
- **强制放行**：命中后覆盖普通档位限制，例如 `npm test`、`node scripts/*.js`；但已识别的破坏性命令与低 / 中档的凭据、密钥和系统目录读取仍会要求确认。高档仍可按其定义放行这些操作。

命令行工具匹配整条命令。强制确认的通配符可跨行，强制放行的通配符不能跨行。文件工具匹配「工具名 + 路径」（例如 `write C:\Users\x\*`）。多目标补丁包括移动前后的路径：任一目标命中强制确认就会询问；要用强制放行覆盖档位限制，同一条规则必须覆盖所有目标。

保存过程中不能重复提交，收到宿主成功回执后才显示「已保存」。规则保存在 `~/.dsh/auto-approve-lite/rules.json`，立即生效，不需要重启。

## 使用

1. 从插件市场安装，或从 [v0.3.4 正式版](https://github.com/Calorios/dsh-auto-approve-lite/releases/tag/v0.3.4) 下载附件，在下载目录运行：

   ```bash
   dsh plugin --profile <profile> add ./dsh-auto-approve-lite-0.3.4.tgz
   ```

   将 `<profile>` 替换为实际配置名。此项目通过 GitHub Release 分发，不依赖 npm 同名包。

2. 会话权限可保持「工作区内修改」。把审批策略设为「请求批准」，插件才能在出现审批时按档位处理。
3. 按插件管理器的生效提示操作。若提示需要重启，重启 DSH 桌面端，再到「设置 → 自动审批」确认入口。
4. 下一次审批出现时，点对话标题栏胶囊上的「开启自动审批」，之后这一档内的调用就不再问你（只想放行这一次就点「只这一次」）。

## 行为

| 操作 | 结果 |
| --- | --- |
| 出现审批，未开启 | 显示「要不要自动审批？」，并给「只这一次」「开启自动审批」两个按钮；默认不自动放行（该条记为「手动」） |
| 点「只这一次」 | 只放行这一条（记录记「手动」），开关保持关闭，下一个审批还会问 |
| 点「开启自动审批」 | 开启本对话后续调用的自动处理；当前已等待的审批仍由你决定 |
| 档位未确认 | 暂停自动答复，按「重试」重新读取宿主状态。重试不会开启开关或补批旧卡片 |
| 开启但超出档位 | 不自动放行，胶囊显示「⛔ 拦下 · 简短原因」（完整原因在审批卡与悬停提示里），记录记「手动 · 超档」；此时**不会再问「要不要自动审批」**，点「开启」也绝不会顺带放行这一条 |
| 被拦下后点「这次」 | 只放行这一次，档位不变；记录改记「手动 · 只放行这一次」（审批卡上的「允许」效果相同） |
| 被拦下后点「升到中档 / 升到高档」 | 只为当前对话升到满足此原因所需的档位；Host 确认成功后，仅放行这张审批卡一次 |
| 自动审批中 | 胶囊显示「✓✓ 自动审批中」和档位下拉框，自动放行时闪「已自动放行 <工具>」 |
| 点 ✕ | 关闭当前对话的自动审批。已置顶时，胶囊回到「自动审批未开启」 |
| 点提示的 ✕ | 只关闭这一次提示，不放行 |
| 切到别的对话 | 胶囊显示新对话自己的状态，置顶偏好沿用 |
| 刷新页面 / 重启应用 | 仅当宿主仍报告该会话已开启时才恢复客户端状态；不会用浏览器旧状态自动重开 |
| 对话顶部「审批记录」 | 全部记录：自动 / 手动 / 档位 / 原因 / 完整命令行 |
| 设置 → 自定义规则 | 在内置三档之上加「强制确认」「强制放行」的 glob 规则 |
| 输入 `/autoapprove on [low\|medium\|high]` | 命令行开启 / 切档 |
| 输入 `/autoapprove off` | 命令行关闭 |

## 安装形态

- 宿主半边 `lib/index.js`：注册 `/autoapprove` 命令，用 `tools/pre-execute` 判断本次调用是否在档位内（在档内 `next()` 交给原有流程；超档返回带 ⛔ 原因的 `ask`，由官方审批卡渲染），并把每次判定的完整命令行记进内存台账。另注册本地路由 `/api/auto-approve-lite/{journal,arm,rules,records,storage}`，分别提供本次运行的调用台账、会话开关及档位、自定义规则、持久化审批记录和只读存储路径。宿主审批策略不是 `ask`（例如「完全权限」）时不介入。
- 客户端半边 `lib/client.js`：手写单文件 bundle（`window.__ModuleLoader__.load` 包装，需要 `react`），负责胶囊 / 记录标签 / 设置页，且**只**对不带 ⛔ 原因的审批回答 `allowed-once`。
- 「开着自动」以宿主确认为准：页面加载会 `GET /api/auto-approve-lite/arm` 校验宿主状态，不会因为客户端残留状态而重新开启。开启操作的 `POST` 成功后，客户端才会自动处理后续新审批；宿主未确认时退化成普通人工审批。
- `cordis.patch.yml` 仅插入一条 `auto-approve-lite` 条目，不修改任何既有配置。

使用 `workingDirectory.get(session)` 取得当前工作区；旧版缺少该服务时回退到 `session.header.cwd`。Shell 命令按可识别的分隔符拆段，取最严格的结果。低、中档无法识别文件写入目标，或不能从本机核实远程执行环境的命令和路径时，交由人工确认。

## 兼容性

- 版本范围：`^0.2.2-rc.1 || ^0.3.0-rc.1 || ^0.4.0-rc.2`。保留旧版内联会话状态和独立状态服务两种加载方式。宿主优先使用公开的 `approval.overrideOf(session)` 和配置策略，连接服务替换时重新注册路由。
- 在 DSH `0.4.0-rc.2` 随附的 Cordis `4.3.0` 中隔离验证版本检查、命令、审批策略、补丁目标、本地路由及客户端服务延迟加载和重载。这不是在各版本桌面端逐一安装、审批和升级的验收结果。

## 打包与发布

工程目录约定：

- `lib/index.js` — 宿主半边：档位判定（`tools/pre-execute`）、`/autoapprove` 命令、本地路由和审批记录文件读写。
- `lib/client.js` — 浏览器半边：对话标题栏胶囊、设置页（档位 + 自定义规则）、对话顶部的「审批记录」标签。
- `cordis.patch.yml` — 让 profile 把这个包挂成一个 bundle。
- `tests/host.mjs` / `tests/client.cjs` — 两套自测，`node tests/host.mjs`、`node tests/client.cjs`，末行应为 `ALL PASS`。
- `tests/runtime.cjs` — 可选的 DSH 0.4 桌面运行时集成测试。在设置了 `DSH_INSTALL_DIR` 的 DSH 环境内，用能读取应用包的随附运行时以 Node 模式执行，不需要修改配置或安装插件。
- `assets/icon.svg` 和 `locale/*.json` — 图标及中英文插件信息，随安装包分发。

改完代码后：

```bash
pnpm pack --pack-destination dist
```

发布新版时，先更新 `package.json` 的 `version`，再打包并把生成的 `.tgz` 上传至对应的 GitHub Release。DSHMarket 的收录信息由 [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) 维护。

调试：设置环境变量 `AUTO_APPROVE_LITE_DEBUG=1` 后，宿主会往 `~/.dsh/auto-approve-lite/debug.log` 写每次判定（默认不写）。

## License

MIT

---

# dsh-auto-approve-lite (English)

A session-scoped auto-approve switch with three tiers and an approval ledger for
DeepSeek Harness. When an approval is pending, a chip in that conversation's title
bar asks "auto-approve?" — the chip is registered per conversation, so it never
follows you to another conversation or view. Enabling affects subsequent approvals;
the approval already on screen remains yours to decide. Calls outside the selected
tier still ask you, and the chip plus the approval card say why they were held
back.

The **Approval log** tab shows the time, automatic or manual handling, tier, tool,
reason, and command line when available. It opens on today's entries and shows
counts for the selected date range. Both dates are included. Select the same date
twice to view a single day. The Host saves records in per-session JSON files
under `$DSH_HOME/auto-approve-lite/records/` and imports legacy records that the
current browser origin can access. DSH 0.2.2-rc.5 shares one removal notification
between temporary detachment and permanent deletion, so the plugin preserves the
log on that notification.

Settings → Auto-approve lists each configured directory once, with the names and purposes of the plugin files it contains. Copy the paths before disabling or uninstalling the plugin, then remove only the files you want to clear. To keep approval history, keep its per-session JSON files and confirm pending records have been saved. Browser preferences and pending records use `dsh-auto-approve-lite/` keys in Local Storage for each DSH origin.

The settings page also takes custom glob rules (up to 200 per list) — "always ask" and "always allow" —
layered on top of the built-in tiers; they are saved to
`~/.dsh/auto-approve-lite/rules.json` and apply immediately.

Pick the tier under Settings → Auto-approve: **low** (inside the workspace, including
downloads that land there), **medium** (also outside-workspace writes, downloads
elsewhere and network without a local target, the default), **high** (nothing held
back). The plugin never changes policy, presets,
the sandbox or any tool: covered calls go straight through the normal pipeline,
uncovered ones become a normal approval with an explanation.
`/autoapprove on|off` toggles it from the keyboard; ✕ on the chip stops it
instantly.

Version 0.3.4 supports DSH `0.4.0-rc.2` and retains the inline and separate session status paths. A missing or invalid Host confirmation leaves the request manual. Retrying does not approve an existing card. File operations log target paths, including both sides of a move, rather than file contents. Shell command lines may contain sensitive data.

Download the [release asset](https://github.com/Calorios/dsh-auto-approve-lite/releases/tag/v0.3.4) and run `dsh plugin --profile <profile> add ./dsh-auto-approve-lite-0.3.4.tgz`. Follow the activation instructions from DSH. Use an approval policy that asks for confirmation: the plugin cannot grant calls the Host rejects outright.
