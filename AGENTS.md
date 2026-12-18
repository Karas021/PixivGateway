# PixivGateway

给油猴面板用的本机服务（Python 标准库，无依赖）。**定位**：PC 侧数据源 + 执行器，不做 UI、不做图库浏览。

## 要改 X 先看哪

| 任务 | 文件 |
|---|---|
| 加/改接口、鉴权、状态码 | `server.py`（`Handler._dispatch`） |
| 改文件名复核规则（白名单/appends/扩展名） | `gateway/naming.py`（规则须与 `PixivManager/parser/FileNameParser` 同语义） |
| 母本字段变化 / 映射叠加 | `gateway/master.py`（`Master` 校验视图）；`gateway/inbox.py` 仅留历史迁移用，已停用写入 |
| 面板增删/改名 tag、tagMap 映射增删、丢弃记录 | `gateway/master_edit.py`（`POST /api/master-tag`，op=`add/remove/rename/map-add/map-remove`） |
| pixiv 接口变化（原图 URL/动图帧） | `gateway/pixiv.py` |
| aria2 参数、RPC | `gateway/aria2.py` |
| 任务状态机、ffmpeg 转码 | `gateway/jobs.py` |
| 库存来源（加新图库） | `gateway/storage.py` + `config/settings.json` 的 `libraries` |
| 配置键 | `gateway/config.py` 的 `DEFAULTS` + `config/settings.example.json`；启动参数/配置键速查注在 `run.bat` |
| 油猴面板 UI / 命名组装 | `PixivGatewayPanel.user.js`（Naming / Panel 两个对象；命名规则改动要同步 `gateway/naming.py` 的校验）；标签长按/右键弹编辑删除菜单（`bindLongPress`，写母本走 `/api/master-tag`）；局域网内用 `serve_userscript.bat` 起静态服务供平板/手机油猴从 URL 安装 |
| 面板离线调试 | `tests/panel.html`（GM/ajax 全打桩；`#work=X` 点作品、`#lock=0` 解锁、`#clear=1` 清空、`#pick=a,b` 按序选中、`#drag=1` 拖拽、`#sep=60`/`#wide=80`/`#tall=40` 拖分隔条与边框、`#pages=1`/`#mutual=1`/`#foldui=1` 看页码/互斥/折叠态、`#bind`/`#bindtranslate`/`#bind422`/`#bindoffline`/`#bindrefresh`/`#unmap`（解绑）/`#bindwork`（绑定中换页）/`#dual`（同 href 双文本分别绑定）/`#aitag`（AI生成标签）/`#worknav`（绑定模式点作品换页）/`#addmember`（作品下新增角色归入 membership）/`#searchall`（搜索跨作品）/`#searchclear`（搜索清空按钮）看映射行为，结果写进 title） |

## 硬约束

1. **母本写入口只有两个**：`PixivDownloaderScript/tag_sync.py` 与 `gateway/master_edit.py`（面板经
   `POST /api/master-tag`）。`pixiv_aliases.json` 仍只由 tag_sync 写。删/改名的旧标签记入
   `state/discarded.json`（与母本同构的局部 JSON，无时间戳、不表达 rename；add 同名时按记录恢复计数并清掉该条）。
   tagMap 映射同理：覆盖/删除的旧映射记入 `discarded.json` 的 `tagMap[cat]`（pixivTag→规范名），
   map-add 同名或恢复时清掉丢弃项。缺失/空/格式错都重建，格式错另存 `.bad` 交人工合并。删除作品/角色时母本 `membership` 保留，
   在 `master.retained` 标记；`tag_sync.py` 的 `check_master` / `propagate_deletions` 已跳过 retained 的孤儿清理，
   `apply` 时这些 membership 映射会保留。
2. **文件名入库前必须复核**（`naming.validate`），不允许「客户端给什么名就落什么名」。
3. **动图只出 gif / APNG(.png)**：PixivManager 扩展名白名单只有 jpg/png/gif/jpeg，mp4/webp 会报错。
4. **ffmpeg 7+ 语法**：`-fps_mode vfr`，不要写 `-vsync`（本机 ffmpeg 9 已移除该参数）。
5. **aria2 不是状态源**：已下载清单只认 `state/ledger.json` ∪ `PixivManager/indexes`；不要读 aria2 的下载列表判断库存。
6. `config/settings.json` 含 cookie，已 gitignore；入库的只有 `settings.example.json`（无敏感值）。
7. **油猴面板不自己下载、也不内嵌白名单**：`PixivGatewayPanel.user.js` 只做「从 `/api/master` 拿数据 + 组装文件名 +
   `POST /api/jobs`」，落盘与动图转码都在服务端；改文件名规则时服务端 `naming.validate` 必须同步，否则面板能拼出被拒的名字。

## 高频坑

1. **`profile` 的覆盖是顶层替换**：`libraries` 永远整体替换（`_REPLACE_KEYS`），其余 dict 键深合并；
   `--profile` 参数优先于 `settings.json` 里的 `profile`。测试态所有路径（母本/索引/state/logs/图库）
   都在 `test/` 下，不要只改 `master_path` 就以为隔离了。
2. **aria2 的代理**：`aria2.proxy` 会同时下发 `all-proxy`/`http-proxy`/`https-proxy`——只写 `all-proxy`
   会被环境变量 `HTTP_PROXY`/`HTTPS_PROXY` 顶掉（实测 2722 顶掉了 8691，任务卡在 active 且 totalLength=0）。
   自启 aria2 时已剥掉这些环境变量。
3. **concat 清单里的路径必须绝对**：ffmpeg 按清单文件所在目录解析相对路径，相对路径会拼出
   双份前缀（`.../tmp/.../tmp/...`）而报 `Error opening input`。
4. **aria2 的 `dir` 必须是绝对路径**：相对路径会按 aria2c 自己的 cwd 解析，文件落到
   `D:\Software\aria2\state\...` 这种地方（`Aria2.add` 已 `resolve()`，别绕过它）。
5. **`input-file` 指向不存在的文件会让 aria2c 直接退出**（`errorCode=1 Failed to open the file`），
   表现为「配置没生效、RPC 连不上」。`ensure_aria2()` 启动前会自动补空文件。
6. **确认路径解析基准**：`settings.json` 里的相对路径以项目根为基准（`gateway/config.py::_resolve`），
   不是以配置文件所在目录。
7. **`filename` 是多页模板**：只给第 0 页名的完整规范名，其余页由 `naming.page_variant` 替换 `_pN`；
   没有 `_pN` 的多页提交会被拒（`NAME_NO_PAGE_TOKEN`）。
8. **兜底原名**必须保持 `<id>_p<N>.<ext>` 单段形态：按位置解析下多一段就会被当成作者名。
9. **映射直接写母本，不走 inbox**：`master[cat].options` 才是规范名白名单（文件名复核用 `Master.all_tags`），
   `tagMap[cat]` 是「pixivTag→规范名」映射产物（罗马音/日文/中文命中规范名），两者别混。
   面板绑定/解绑走 `POST /api/master-tag` 的 `op=map-add` / `map-remove`，经 `master_edit.edit` 直接改
   `master.tagMap[cat]`。**`/api/naming` 与 `knowledge_inbox.jsonl` 已停用**：旧队列项由 `Queue.flush`
   转成 map-add；server 启动时 `master_edit.migrate_inbox()` 把历史 pending 映射并入 tagMap 并标 mergedAt。
   `map-add` 的 `standardTag` 必须在 `options` 白名单里（否则 `ValueError`→422），同名映射
   （`椎名立希→椎名立希`）允许且是自动选中必需的；覆盖旧映射时旧值记入 `discarded.json` 的
   `tagMap[cat]`（与母本同构、无时间戳），`map-remove` 同样记旧值，`map-add` 恢复时把丢弃项清掉。
   **不再有 `IDENTITY_MAP` / `MAPPING_CONFLICT` / `PENDING_CONFLICT`**（那是 inbox 时代的规则）。
   `/api/master` 的 ETag 回到母本 sha1：写 tagMap 会改母本 mtime→version 变化，面板带旧 If-None-Match
   得 200 拉到新映射。`bindPageTag` 成功/离线入队后 `Store.persistMaster()` 把母本写回 GM 缓存 `pgw_master`。
   **绑定模式**：换作品页不清 `mapMode`/`mapTarget`，`autoMatch` 在新 DOM 上重画高亮并恢复底栏提示；
   先点规范名定目标是硬前提，点**已绑定**标签走解绑（按该标签自身 cat，非目标 cat），底栏只报规范名；
   `render()` 重建工具栏后要恢复绑定按钮 `.on` 与黄圈目标。绿圈**常驻**（退出绑定模式不撤）。
10. **库存 asOf** 取索引文件 mtime，ledger 更新不进 asOf（看 `generatedAt`）。`index_paths` 接受 str/list，
    目录自动展开 `index_*.json`（跳过 test*），文件直接用；改这里别忘了 `_expand_index_paths`。
11. **库存不要加磁盘校验**：`/api/storage` 只读台账 + 索引，删了图仍然显示已下载。曾经做过「提交时校验文件在不在、
    不在就重下」，会让机械盘反复启停，已被明确否决（commit 9dabc15 的相关逻辑已撤回）。要补下用 `force: true`。
12. **任务串行**：单 worker 顺序处理，页内并发靠 aria2；失败不重试（aria2 `max-tries` 负责网络重试）。
13. 提交后立即 `202`，真实结果看 `GET /api/jobs/{id}`；`failed` 的 `error` 已含 `PIXIV_*` / `ARIA2` 归类。
14. **文件名段位固定**：`AI作图 → 原创 → 其他 → 作品 → 官方 → 角色`（`bandOf`）。`官方` 属 other 但排作品后；
    只允许同段位拖拽换位。同段位按次数插入只在「选中那一刻」发生（`Naming.add`），`normalize` 是稳定排序，
    不要改成每次渲染重排，否则会打乱手动顺序。
15. **面板尺寸**：`ui.rowHeights` 存四栏高度，`snapRows()` 对齐整行（`CHIP_H`/`CHIP_GAP`/`CONTENT_PAD` 与 CSS 必须同步改）；
    分隔条只改上方一栏，`LABEL_MIN` 保证左侧按钮不被裁掉；边框手柄在 `.pgw-resize-*`。
16. **改名**：`_run_illust`/`_run_ugoira` 里，带 `filename` 且图库中同 workId+同页已有其他文件名时走 `rename`
    （→ `renamed`），改完调 `storage.rename_recorded` 同步 ledger；不带 `filename` 时永不走改名，避免把规范名改成兜底名；
    目标已存在则记 `error` 不覆盖；扩展名不同不尝试改名。
17. **动图转码**：APNG 用 Pillow 量化 + **自写容器** `_write_apng`（每帧 fcTL/fdAT）。
    **不要退回 `save_all`**：它会把相同相邻帧合并（133→22 帧），帧数与延时都不是原值。
    ffmpeg 只用于 gif 与 Pillow 缺失时的回退。
    ffmpeg 的 apng 编码器只出 rgba——`paletteuse` 的 pal8 会被还原，量化白做。`-fps_mode` 必须 `passthrough`
    （`vfr` 会丢帧）。`ugoira.max_width` 只缩不放。
18. **未分类** = 没有「有效归属作品」的角色，只作为作品列表最前面的视图分组（`UNCAT`），
    不能进文件名、不能参与选中；具体作品视图只列该作品成员。有效 = 该作品仍在 `works.options` 中；
    已从 works 删除但留在 `membership` 里的作品不算归属，其角色落入未分类。
    **搜索跨作品**：`this.search` 非空时 `fillChips` 跳过作品视图/未分类过滤，对全部白名单规范名匹配，
    搜索的角色栏 scope 显示「全部角色（跨作品）」；搜索框左侧 `×`（`data-act=search-clear`）清空 `search`
    并重绘 rows。清空按钮只重置筛选，不动选中。
19. **底栏与页码**：发送 / 设置 / 页码三个按钮等宽等高，页码区默认折叠；页码从 `0` 开始（与文件名 `_pN` 一致）。
    `selectedPages` 为空或满选都下发 `pages: []`（网关按全量），只发真子集；换作品重置并收起，任务终态成功页显示 `✓N`
    但仍可点击，不自动加 `force`。status 行只承载即时反馈/终态/错误，不写「按映射预选」和逐页进度；
    母本最近同步时间显示在顶栏，保存设置不再提示「设置已保存」。
20. **顶栏与互斥**：设置面板与页码区互斥，打开其中一个就把另一个收起（页码按钮回到「页码 ▾」）。
    关闭按钮已移除（原来 `display:none` 后没有恢复入口）。折叠态只留 `.pgw-head-min`：左侧连接灯，
    中间左对齐横向滚动文件名 + 右对齐「发送」，右侧纯时间戳（无「最新同步于:」）+ 展开按钮；
    展开态仍用 `.pgw-head-full`。面板拖动/边框伸缩目前只绑 `mousedown/mousemove/mouseup`，手机 Edge
    的触摸不会触发，且没设 `touch-action`；这是触摸端拖不动的根因，尚未实现修复。
21. **启动同步不阻塞**：`bootstrap()` 先读 GM 缓存并 `render()`，再后台 `loadMaster(true, 3000)`；写操作
    （新增/改名/删除 tag、保存设置）仍用默认 20s 超时。后端离线时不要在 `openArtwork()` 里覆盖状态灯，
    由启动/保存流程维护「正在同步 / 使用母本缓存 / 网关未连接」。无缓存时母本到达后补一次 `autoMatch()`。
22. **状态灯只表达网关连通性，不代表缓存有无**：绿灯只能由确认的服务响应点亮（200/304）。启动与保存
    设置时先给黄灯（`warn`，#e0a92e）「正在验证/重新连接」，成功转绿、失败转红。GM 缓存只用于渲染，
    绝不点亮绿灯——否则关掉服务刷新会一直绿。用 `settled/done` 标志让「成功回调」与「兜底 timer」只认
    第一次；兜底 timer 必须在 `GM_xmlhttpRequest` 不回调 `onerror/ontimeout`（移动端常见）时也能置红
    （启动 = 3000+1500ms，保存 = 21500ms）。失败灯 title 有缓存时写「网关未连接（使用母本缓存）」。
23. **库存快照持久化 + 离线队列**：`/api/storage` 成功快照写 GM storage，键 `pgw_storage:<base>|<library>`；
    启动先 `restoreStorage()` + `scanBadges()` 画缓存角标（不请求），确认网关可达后才 `markDownloaded(true)` 拉新。
    缓存保存时间超 `STORAGE_STALE_MS`(24h) 才给角标加 `.stale` 黄底（**不写 title**，用户明确不要）——
    判据是本地缓存的 `at`，**不是快照的 `asOf`**（那是索引 mtime，本来就可能很旧，按它判会让在线拉到的
    新快照也一直黄）。`markLink()` 对已有角标要 toggle `.stale`，`scanBadges()` 对新快照里已无页的作品
    要撤掉旧角标，否则黄底褪不掉、残留角标也清不掉。缓存只喂角标，不参与是否跳过下载判定
    （真源仍是服务端 ledger ∪ index）。`send()` 在 `status===0`（onerror/ontimeout）时把 payload 入
    `pgw_queue` 持久化队列，重连（启动/保存设置确认可达）后 `Queue.flush()` 按序冲刷；202/422 出队、
    网络失败留队。每任务带 `clientId`，服务端 `JobStore.submit` 按它幂等去重（在文件名复核之前，
    重发不因改名被拒），返回 `dupe` 标志。
24. **master 编辑也排队**：`commitAdd`/`commitTagRename`/`commitTagRemove` 遇 `status===0` 时本地先乐观更新
    （`Naming.add/rename/remove`），再把 `{op,category,tag,newTag}` 以 `kind:'master'` 入同一 `pgw_queue`；
    绑定/解绑映射同理入 `kind:'master'`，带 `op=map-add/map-remove` 与 `pixivTag/standardTag`。
    `Queue.flush()` **先冲 master 再冲 job**：离线新增的 tag 若还不在服务端母本，job 会被 UNKNOWN_TAG 拒。
    master 成功(200)/确定性拒绝(400/422)都出队（重复删除类错误不该卡死队列），网络失败留队且本轮不再发 job；
    有成功则用短超时 `loadMaster(true, 3000)` 刷新母本，重绘由调用方在 flush 的 `.then` 里做。
    **在某作品视图下新增角色归入该作品**：`commitAdd` 在 `cat==='characters'` 且 `activeWork` 是具体作品时
    给 master-tag 的 `add` 带 `work`；后端 `master_edit.edit` 把角色加进 `membership[work]`（去重保序，
    work 必须在 works.options 否则 422），离线入队也要带 work 并在本地乐观写 membership + persistMaster。
    tagMap 映射的 add 不带 work，不受影响。
25. **网页标签绑定**：预览工具栏「绑定」按钮进入映射模式；**先点面板规范名定目标（硬前提）**，再点网页标签。
    `pixivTag` 键**取每个 link 自己的显示文本**（`pageTagInfo().key`，清洗后缀/零宽字符），与参考脚本
    `PixivFileNameEditor.js::getPageTagText()` 同语义。日文主标签「胡蝶しのぶ」与中文副标签「蝴蝶忍」
    共用同一个 href，**按 href 取键会把两者并成一条**；按文本取才能各绑各的，母本 tagMap 本来就是
    一个规范名配多条多语言键。`findMappedTarget` 也只按文本查，**绝不能按 hrefKey 兜底**——否则
    副标签会命中主标签的映射，又变回「绑一个两个都动」。
    可绑定范围 `PAGE_TAG_SEL = a[href*="/tags/"], li a[href*="pixiv.help"]`：后者覆盖「AI生成」这类
    href 指向说明文章、没有 /tags/ 的特殊标签（母本 other 已有 `AI生成→AI作图`）；不依赖 gtm class。
    **命中规范名（`Naming.autoSelect`）必须用「网页显示文本 ∪ ajax tags」做候选**：ajax 的
    `meta.tags` 只有官方名（胡蝶しのぶ/オリジナル），中文翻译（蝴蝶忍）与 AI生成 不在其中——
    只按 ajax tags 查，绑了中文/AI生成 也命中不了。DOM 文本用 `PAGE_TAG_SEL` 收集（排除面板自身），
    `cleanTag` 清洗；SPA 换页 DOM 晚于 meta 渲染，`autoMatch` 末尾延迟 1500ms 补一次（workId 校验，
    autoSelect 幂等），否则晚渲染的标签首轮命不中。两套候选并存兼容旧映射（オリジナル→原创）。
    请求走 `POST /api/master-tag` 的 `op=map-add`（绑定）/ `map-remove`（解绑），直接改母本 tagMap；
    离线先本地改 `master.tagMap` 并以 `kind:'master'` 入同一队列，重连 flush 排在 job 之前（master → job）。
    **点已绑定标签 = 解绑**（按该标签自身 cat，不是目标的 cat；删的是 `mapped.key` 实际命中键），底栏只报规范名（不带类别前缀）。
    绑定模式下换作品页：不清 `mapMode`/`mapTarget`，`autoMatch()` 在新 DOM 重画高亮并恢复底栏提示；
    `render()` 重建工具栏后要恢复绑定按钮 `.on` 与目标黄圈。Esc 或再点按钮退出。
    **绑定模式下点作品 tab 一律换页**（`bind()` 的 `data-act=work` 不再劫持成 `armMapTarget('works',...)`；
    `onWorkClick` 在 mapMode 下只 `setActiveWork` 不 toggle 选中），作品类网页标签要绑定就走 works 栏 chip 选目标。
    **绿圈常驻**：`refreshMappedPageTags()` 在母本就绪/绑定后刷新，退出绑定模式只撤
    「可绑定」虚线框（`pgw-tag-mappable`→`pgw-tag-mappable`），不撤绿圈（`pgw-tag-mapped`）；样式用
    `html body a.pgw-tag-*` 提高权重并加 `box-shadow`，避免 Pixiv 自身 `a{outline:none}` 盖掉。
    `API.request` 的 onload 必须解析 `data.error` 成 `code：message`——否则 422 只剩「HTTP 422」。

## 提交纪律

见工作区根 `AGENTS.md`：改动自洽即提交，尾注 `Aided-By: <模型名>`；变更历史交给 git，不落文档。
