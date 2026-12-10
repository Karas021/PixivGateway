# PixivGateway

给 `PixivFileNameEditor.js`（油猴面板）用的本机服务：下发母本、接下载任务、收命名映射、报库存。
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
  "test": {"master_path": "test/master.json", "indexes_dir": "test/indexes",
           "state_dir": "test/state", "log_dir": "test/logs",
           "libraries": {"test": "test/downloads"}, "default_library": "test"},
  "prod": {"master_path": "../PixivDownloaderScript/tag_sync/master.json",
           "indexes_dir": "../PixivManager/indexes", "state_dir": "state", "log_dir": "logs",
           "libraries": {"ark": "E:\\Pic\\作品,角色,id作者Tag", "tag": "D:\\Airport\\Downloads\\tag"},
           "default_library": "ark"}
}
```

- 切正式：把 `"profile"` 改成 `"prod"`，或启动时 `--profile prod`（优先级最高）。
- 测试态的一切产物（母本副本、下载图、jobs/ledger/inbox、日志）都在 `test/` 下，
  不会碰正式 `state/` 与图库；`test/master.json`、`test/state/`、`test/downloads/`、`test/logs/` 都 gitignore。
- 启动日志第一行会打 `profile=test|prod`；`test/indexes` 为空时库存只来自 ledger。

## 油猴面板（`PixivGatewayPanel.js`）

合并旧的两个脚本（`PixivFileNameEditor.js` + `PixivDownloaderScript.js`）成一个，装到 Tampermonkey 即可：

- **白名单从接口取**：启动时 `GET /api/master`，缓存进 `GM_setValue`；网关不可用时退回上次缓存并打红点。
  没有内嵌 `DEFAULT_DATA`。
- **不自己下载**：面板上的动作是 `POST /api/jobs`（workId + 规范文件名 + library/ugoiraFormat），
  之后轮询 `GET /api/jobs/{id}` 显示逐页进度；422 时把服务端的 `errors` / `suggested` 直接摆出来，
  一键「用建议名发送」。
- **元数据读同源 ajax**：`/ajax/illust/<id>`（浏览器自己的登录态），作者/页数/类型/tags 都比 DOM 猜可靠；
  扩展名取 `/pages` 里的原图后缀。
- 文件名按 `作品,角色…,作者ID,作者名,作品ID_p0.ext` 组装，`appends` 自动补齐并排到 key 前；
  作者名缺失时连作者ID一起省掉（只留 ID 会被按位置解析当作者名）。
- 其余：tag 搜索 + 分类 tab（角色按已选作品过滤）、缩略图「已下」角标（`GET /api/storage`，缓存 10 分钟）、
  面板位置/设置持久化、`window.__pgw` 可在控制台调试。
- 平板/局域网：把 `API_DEFAULTS.base` 改成 `http://<PC内网IP>:8644`，并在文件头 `@connect` 加该 IP；
  网关侧 `host` 改 `0.0.0.0`、设 `token`。

初版没做：分页选择（现在固定 `pages:"all"`）、映射增删的界面（走 `POST /api/naming` 需自己调）、
离线提交队列（网关没开时提交会直接报错）。


## 端点

| 端点 | 说明 |
|---|---|
| `GET /api/master` | 返回母本（`PixivDownloaderScript/tag_sync/master.json`）原样结构，并把 `knowledge_inbox.jsonl` 未合并的映射叠加进 `tagMap`。头：`ETag` / `X-Master-Version` / `X-Inbox-Pending`；支持 `If-None-Match` 304 |
| `POST /api/jobs` | `{workId, filename?, pages?, library?, ugoiraFormat?, force?}` → `202 {jobId}`。有 `filename` 先复核，不过直接 422 并给建议名（不下载）；无 `filename` 用 pixiv 原名 `<id>_p<N>.<ext>` 兜底 |
| `GET /api/jobs/{id}` | 任务状态与逐页进度（`queued/running/done/partial/failed`） |
| `GET /api/jobs` | 最近 20 条任务 |
| `POST /api/naming` | `{op:"add", pixivTag, standardTag, category, workId?}` 写 append-only 收件箱（只增不删；删除/改名手工在母本处理） |
| `GET /api/storage` | 库存 `{asOf, works:{workId:[pages]}, sources}` = 本服务 ledger ∪ PixivManager 索引 |
| `GET /api/health` | 存活探针 + 母本版本 |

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
3. 动图：zip 下到 `state/tmp/`，解压 → concat 清单（逐帧 `duration`）→ ffmpeg 转 **gif 或 APNG（存 .png）**。
   **不要出 mp4/webp**：PixivManager 的扩展名白名单只有 `jpg/png/gif/jpeg`，会判 `ERROR_INVALID_FILE_EXTENSION`。
4. 成功即写 `state/ledger.json`，库存接口立即可见（不依赖 PixivManager 扫描）。

ffmpeg 需 7+ 语法（旧 `-vsync` 已移除，本服务用 `-fps_mode vfr`）。实测：121 帧 1280×1832 的 ugoira
转 APNG 约 90 秒、输出约 137 MB——原图动图本来就大，`ugoira.max_width` / `ugoira.colors` 是唯一旋钮。

**代理**：直连不通常见，`pixiv.proxy` 供 ajax 用，`aria2.proxy` 供图片下载用（会同时下发
`all-proxy` / `http-proxy` / `https-proxy`；只给 `all-proxy` 会被环境变量里的 `HTTP_PROXY` 顶掉）。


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
gateway/storage.py    ledger ∪ 索引库存视图
gateway/inbox.py      命名知识收件箱（append-only）
config/settings.json  本机配置（gitignore；样例见 settings.example.json）
```
