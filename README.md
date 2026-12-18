# PixivGateway

给油猴面板 `PixivGatewayPanel.user.js` 用的本机服务：下发母本、接下载任务、收命名映射、报库存。
纯标准库 Python（3.11+），无第三方依赖；只管 PC 侧，不含任何 UI 页面。

## 启动

`run.bat` 会把网关（server.py）拉起来，**aria2c 由 server.py 自己带 `--conf-path` 启动**，
不需要另外点 aria2 的 run.bat。启动顺序：探测 RPC → 不可达且 `aria2.autostart=true` →
起 `aria2c --conf-path=<aria2.conf>` → 最多等 12 秒确认 RPC 可用。`GET /api/health` 的
`aria2` 字段会报 `ready` / `down`。

前提：`config/settings.json` 的 `aria2.secret` 与 `aria2.conf` 的 `rpc-secret` 一致；ffmpeg 写真实路径。

```
run.bat                                  # 网关 + aria2c（用 settings.json 里的 profile）
python server.py --profile prod          # 临时切正式数据，不改 json
python selftest.py                       # 命名复核自检（规则回归锚点）
```

**最常踩的启动失败**：`aria2.conf` 里 `input-file=D:\Software\aria2\session\aria2.session` 指向不存在的文件，
aria2c 会直接退出（`errorCode=1 Failed to open the file`），表现为「配置像是没生效、RPC 连不上」。
网关启动时会自动补这个空文件；手工启动 aria2 时记得先 `type nul > session\aria2.session`。

默认 `http://127.0.0.1:8644`。局域网（平板访问）需把 `config/settings.json` 的 `host` 改成
`0.0.0.0` 并设置 `token`，脚本侧请求带 `X-Token` 或 `?token=`。

## profile：测试数据与正式数据隔离

`settings.json` 里 `"profile": "test"`，`profiles` 块描述各套路径覆盖（顶层键整体替换，
`libraries` 永远是整体替换，避免两套图库混在一起）：

```json
"profile": "test",
"profiles": {
  "test": {"master_path": "test/master.json", "index_paths": [],
           "state_dir": "test/state", "log_dir": "test/logs",
           "libraries": {"test": "test/downloads"}, "default_library": "test"},
  "prod": {"master_path": "../PixivDownloaderScript/tag_sync/master.json",
           "index_paths": ["../PixivManager/indexes/index_Ark_作品,角色,id作者Tag.json",
                           "../PixivManager/indexes/index_tag.json"],
           "state_dir": "state", "log_dir": "logs",
           "libraries": {"ark": "E:\\Pic\\作品,角色,id作者Tag", "tag": "D:\\Airport\\Downloads\\tag"},
           "default_library": "ark"}
}
```

- 切正式：把 `"profile"` 改成 `"prod"`，或启动时 `--profile prod`（优先级最高）。
- 测试态的一切产物（母本副本、下载图、jobs/ledger/inbox、日志）都在 `test/` 下，
  不会碰正式 `state/` 与图库；`test/master.json`、`test/state/`、`test/downloads/`、`test/logs/` 都 gitignore。
- 启动日志第一行会打 `profile=test|prod`，随后打印接口清单（不再自动开浏览器）；`index_paths` 为空时库存只来自 ledger。

## 油猴面板（`PixivGatewayPanel.user.js`）

合并旧的两个脚本（`PixivFileNameEditor.js` + `PixivDownloaderScript.js`）成一个，装到 Tampermonkey 即可。

局域网内给平板/手机安装：先在 PC 上双击 `serve_userscript.bat`（在项目根起一个端口 8000 的静态服务），
再在平板/手机浏览器的油猴里用 `http://<PC局域网IP>:8000/PixivGatewayPanel.user.js` 这个 URL 安装。
装好后注意两件事：① 浏览器若弹出「允许访问附近设备 / 本地网络」权限，**必须允许**——
HTTPS 的 pixiv 页面请求局域网 http 地址会被浏览器先拦，权限没给时请求发不出去，面板只显示「连不上」；
② 在面板设置里把 Token 填成服务端 `settings.json` 里的值（本机环境是 `114514`），否则接口返回 401。
UI 结构照旧脚本，只是数据与下载都改走网关：

- **布局**：左侧一列分类名（其他 / 作品 / 角色 / 预览），右侧内容区；三个分类纵向堆叠，不切 tab。
- **每类工具**：`×` 清空该类；`↑` 回到列表顶部；作品额外有「锁」开关。
  - 锁定（默认）：点作品标签任意位置 = 换页到该作品的角色 **并**切换它的选中。
  - 解锁：点作品名字只换页，点右侧圆圈才选中。
- **次数**：每个标签右侧显示母本 `options` 里的数字；作品把它放在右侧圆圈里（三位数会自动加宽，不再溢出）。
  三个分类的候选列表都按次数从大到小排；同次数保持母本顺序。
- **排序**（文件名里的顺序）：
  - 段位固定：`AI作图 → 原创 → 其他(other) → 作品 → 官方 → 角色`；`官方` 虽然属于 other，但固定排在作品之后。
  - 同一段位内，**在选中那一刻**按次数插入（次数多的在前）；已有项不重排，所以手动拖过的顺序不会被后续选中打乱。
  - 预览区的拖拽只允许同段位内换位，跨段位会被忽略（文件名规则会把它们拉回段位顺序）。
- **清空**：头部「全部清空」清掉所有选中；换到另一个作品时角色选中一律清空（以前做成开关，关着会留下
  看不见的选中，容易误发）。分类标题会显示已选数（如「角色 3」）。
- **折叠**：头部「折叠/展开」按钮收起面板正文，移动端可以先藏起来。
- **强制重下**：设置里有「强制重下 / 重转（忽略已存在）」，用于把已经下过的动图按新参数重新转码。
- **角色区**：显示当前作品的成员；没有所属作品的角色统一收进「未分类」——作品列表最前面那个虚线标签
  （仅切换视图，不会进文件名）。具体作品视图不再掺入无归属角色，避免干扰。
- **预览**：只读文件名（可换行，最多约 3 行，超出在框内滚动）+ 可拖拽排序的标签行（自动换行）。
  拖动立即改文件名顺序（appends 联动仍会被强制排到 key 前）；两个区域各自纵向滚动。
- **尺寸**：拖面板右边框改宽度、下边框改预览栏高度、右下角两者一起；三根分隔条分别调「其他/作品/角色」的
  高度（只改上方一栏，下面各栏原高跟着下移）。松手时高度对齐到整行，避免切掉半个标签。
- **默认高度**：其他 2 行、作品/角色 3 行起（作品左侧有 3 个圆形按钮，取「按钮全显示」与「3 行」的较大值，
  实际落在 4 行）、预览 = 输入框 + 3 行标签。
- **滚动**：各栏只纵向滚动、横向一律换行；滚动条用面板同款的细暗条。
- **提交**：`POST /api/jobs` 后轮询 `GET /api/jobs/{id}` 显示逐页进度；422 时列出服务端 errors/suggested，可一键用建议名重发。
- **数据来源**：启动 `GET /api/master`（缓存进 GM），没有内嵌 `DEFAULT_DATA`；元数据读同源 `/ajax/illust/<id>`（浏览器登录态）。
- 其余：筛选框、缩略图「已下」角标（`GET /api/storage`，10 分钟缓存）、面板位置/设置持久化、`window.__pgw` 调试。

离线测试页：`tests/panel.html`（GM 与 ajax 全部打桩，母本为假数据）。
`#work=BangDream` 点该作品名；`#lock=0` 先切解锁；`#clear=1` 先清空；
`#pick=AI作图,原创,官方,BangDream,若叶睦` 按序点击这些标签；`#drag=1` 把最后一个预览标签拖到最前；
`#sep=60` 拖第一根分隔条 60px、`#wide=80` 拖右边框、`#tall=40` 拖下边框（结果行高写进 title）。
结果文件名会写进 `document.title`，用 `--dump-dom` 读回即可做回归。

平板/局域网：把 `API_DEFAULTS.base` 改成 `http://<PC内网IP>:8644`，并在文件头 `@connect` 加该 IP；
网关侧 `host` 改 `0.0.0.0`、设 `token`。

初版没做：分页选择（固定 `pages:"all"`）、`+` 新增标签与 `🔗` 映射模式（母本只读，新增走 `POST /api/naming`）、
离线提交队列（网关没开时提交会直接报错）。

## 文件名复核（`gateway/naming.py`）

复刻 PixivManager `FileNameParser` 的按位置解析：末段 `作品ID_p页码` 或 `作品ID_ugoira`、
倒数第 2 段作者名、倒数第 3 段纯数字作者 ID，其前为 tags。另外校验：

- 每个 tag 在当前白名单（`works/characters/other` 的 options）里，不在就报 `UNKNOWN_TAG`；
- `appends` 联动（如 `Mygo` 必须同时有 `BangDream` 且排在它前面），缺失/顺序错直接拒，并给出修正后的建议名；
- Windows 非法字符、首尾空格、`,,`、`,.ext`、长度；
- 扩展名只认 `jpg/png/gif/jpeg`。

警告（不拦）：缺作者信息、作者 ID 长度异常、tags 区纯数字段、角色缺所属作品、作品/角色顺序倒置。
兜底原名 `<id>_p<N>.png` 会以「缺作者」WARNING 落库，可当作待补名清单。

## 下载与动图

1. `ajax/illust/<id>` 解析类型/作者/标签；静态图走 `ajax/illust/<id>/pages` 拿逐页原图 URL；
   动图走 `ugoira_meta` 拿 zip 与逐帧延时。
2. aria2 JSON-RPC `addUri`（`Referer`/`UA`/`Cookie` 头由服务注入；`auto-file-renaming=false`、
   `allow-overwrite=false`），本服务轮询 `tellStatus`。
3. 动图：zip 下到 `state/tmp/`，解压 → **APNG 用 Pillow 量化 + 自写 APNG 容器**（首帧生成全局调色板，
   其余帧映射；每帧单独写 fcTL/fdAT，帧数与逐帧延时都按 `ugoira_meta` 原样）；没装 Pillow 才回退 ffmpeg。
   gif 仍用 ffmpeg 的 palettegen/paletteuse。
   **不要出 mp4/webp**：PixivManager 的扩展名白名单只有 `jpg/png/gif/jpeg`，会判 `ERROR_INVALID_FILE_EXTENSION`。
4. 成功即写 `state/ledger.json`，库存接口立即可见（不依赖 PixivManager 扫描）。
5. **改名**：提交时带了 `filename`，而图库里这个作品已有文件但名字不同 → 直接按新名改名（任务里显示 `renamed`），
   不重新下载、也不覆盖已存在的目标名（冲突时报错）。只有显式给文件名才改名；扩展名变了（如 APNG→GIF）
   无法靠改名完成，会按新格式重新下载。

ffmpeg 需 7+ 语法（旧 `-vsync` 已移除）。**用 `-fps_mode passthrough`，不要用 `vfr`**——vfr 会按时间戳把相邻帧
合并掉（实测 133 帧只剩 121）。`ugoira.max_width` 是「上限」：只缩不放，源图小于它时保持原尺寸
（以前无条件放大到 1280，既糊又肥，是 137MB 的主要来源）。

实测同一部 ugoira（133 帧，源帧只有 480×687）：

| 方案 | 体积 | 帧数 | 耗时 |
|---|---|---|---|
| 旧：放大到 1280 + ffmpeg APNG(rgba) | 137 MB | 121 | ~90 s |
| 新：原尺寸 + 调色板 + 自写 APNG 容器 | 25.1 MB | 133 | 4.7 s |

ffmpeg 的 apng 编码器只写 rgba，`paletteuse` 出来的 pal8 会被还原成 rgba，所以量化在 ffmpeg 路线上没有收益；
真要小就必须走 Pillow（可选依赖，缺了自动回退，体积大数倍）。

**坑**：Pillow 的 `save_all` 会把「完全相同」的相邻帧合并成一帧并累加延时——静态停留多的动图会从 133 帧掉到
20 来帧（播放没问题，但帧数/逐帧延时不再是原值）。所以只借 Pillow 做量化，APNG 容器自己拼（`_write_apng`），
每帧都写完整帧 + 自己的延时。

**代理**：直连不通常见，`pixiv.proxy` 供 ajax 用，`aria2.proxy` 供图片下载用（会同时下发
`all-proxy` / `http-proxy` / `https-proxy`；只给 `all-proxy` 会被环境变量里的 `HTTP_PROXY` 顶掉）。


## 旧索引与「删图」

`index_paths` 可以是单个路径、目录（自动展开 `index_*.json`，跳过 `test*`）或数组。当前指向
`index_Ark_作品,角色,id作者Tag.json` 与 `index_tag.json`，两份库存会合并进 `/api/storage`。

**库存不读磁盘**：`/api/storage` 与面板的「已下」角标只认台账 + 旧索引。你把图删了，它照样显示已下载——
这是刻意的：按请求扫盘会让机械盘反复启停，而且删掉的多半是不需要的。

想把某张图补回来，勾面板 ⚙ 里的「强制重下 / 重转」，那一单会带上 `force: true`，忽略已有文件与台账重新下。

## 写入口纪律

`master.json` 由本服务**只读**。面板刷图时新增的映射只落 `state/knowledge_inbox.jsonl`，
合并进母本仍走 `PixivDownloaderScript/tag_sync.py apply`（唯一写入口）：

```
# 查看未合并项
type state\knowledge_inbox.jsonl
# 手工把 add 项并进母本 pixiv_aliases/tagMap 后
python ..\PixivDownloaderScript\tag_sync.py apply
```

## 已知缺口

- 没有 staging：`filename` 复核不过就是拒收，不落「待命名」区；无名字则用原名兜底。
- `naming` 只支持 `add`；删除与改名（含 typo 修正）手工在母本处理。
- 无 UI：`/pick` 命名页、油猴侧提交与待发队列都还没做。
- 母本 `appends` 的自动修复只用于「建议名」，不会回写母本。

## 目录

```
server.py             HTTP 路由与鉴权（X-Token）
gateway/naming.py     文件名复核/建议/派生
gateway/master.py     母本读取与 inbox 叠加（只读）
gateway/pixiv.py      ajax 元数据/多页/动图
gateway/aria2.py      JSON-RPC 客户端
gateway/jobs.py       任务队列、轮询、动图转码、落库记账
gateway/storage.py    ledger ∪ 旧索引的库存视图（`index_paths` 支持单路径/目录/数组）
gateway/inbox.py      命名知识收件箱（append-only）
config/settings.json  本机配置（gitignore；样例见 settings.example.json）
```
