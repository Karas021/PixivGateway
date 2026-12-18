// ==UserScript==
// @name         Pixiv Gateway 面板（命名 + 发送下载）
// @namespace    pixiv-gateway
// @version      0.2.0
// @description  合并旧的两个脚本：面板里选规范 tag 生成文件名，下载交给本机 PixivGateway（aria2 + ffmpeg），脚本自己不再下载
// @author       Karas
// @match        https://www.pixiv.net/*
// @icon         https://www.pixiv.net/favicon20250122.ico
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addStyle
// @connect      192.168.1.3
// @connect      localhost
// ==/UserScript==

/**
 * 与旧脚本的差别
 *   1. 白名单数据（DEFAULT_DATA）不再内嵌，启动时从 GET /api/master 取，缓存进 GM storage；
 *   2. 下载按钮不再 GM_download / 浏览器保存，改成 POST /api/jobs，由网关用 aria2 下、ffmpeg 转动图；
 *   3. 作者/标签/页数/类型直接读作品页的 ajax（同源带 cookie），不再从 DOM 里猜。
 *
 * 局域网访问：把 API_DEFAULTS.base 改成 PC 的局域网地址，并在 @connect 里加一行该 IP。
 *
 * ★ 平板 / 手机首次使用（重要）：
 *   本脚本运行在 https://www.pixiv.net 页面里，却要请求 http://192.168.x.x 这种局域网地址。
 *   浏览器（Chromium 内核）会把它当作「HTTPS 页面访问本地网络」而先拦一道，弹出
 *   「允许访问附近设备 / 本地网络」的权限提示——必须点允许，否则请求根本发不出去，
 *   面板只会显示「连不上 / 网关未连接」，看不出是权限被拒。
 *   解决：在浏览器弹出该提示时允许；若之前误点了拒绝，到 站点设置 → 附近设备/本地网络
 *   权限里改回允许（清站点数据、浏览器大版本更新后可能要重新授权）。
 *   注意：这一关在 token 之前，权限不给，token 填得再对也连不上。
 *
 * 导入方式（局域网）：在 PC 上运行 serve_userscript.bat，然后在平板/手机的油猴里用
 *   http://<PC局域网IP>:8000/PixivGatewayPanel.user.js 这个地址安装（详见 README）。
 */

(function () {
    'use strict';

    // 重复注入保护：油猴热重载 / 手动重跑会让整个 IIFE 再执行一次。
    // mount() 有 #pgw-panel 保护不会重建 DOM，但 bootstrap 里的 setInterval 会无条件新建，
    // 多个定时器 + 观察器叠加是内存与卡顿隐患。这里在最外层一次性拦住。
    if (window.__pgwBooted) return;
    window.__pgwBooted = true;

    // ===================== 配置 =====================
    const API_DEFAULTS = {
        base: 'http://192.168.1.3:8644',
        token: '',
        library: '',          // 空 = 用网关的 default_library
        ugoiraFormat: 'apng', // apng | gif（网关只接受这两种）
        force: false,         // 强制重下/重转（忽略已下载与已存在）
    };
    const UI_DEFAULTS = {
        left: 20,
        top: 70,
        width: 440,
        collapsed: false,
        lockMode: true,      // 作品锁定：点标签即换页并选中
        rowHeights: null,    // 各栏高度，null=用默认值
    };
    const POLL_INTERVAL = 1500;
    const POLL_MAX_FAILS = 5;   // 连续失败到这个数就停轮询，避免网关不可达时无限重试
    // 可绑定的网页标签链接：普通 /tags/ 链接 + 作品页标签区里指向 pixiv.help 的
    // 特殊标签（如「AI生成」，href 是说明文章、没有 /tags/）。识别用文本，不看 gtm class。
    const PAGE_TAG_SEL = 'a[href*="/tags/"], li a[href*="pixiv.help"]';
    // 与 CSS 对齐的尺寸基准（改样式时一起改）
    const CHIP_H = 23, CHIP_GAP = 4, CONTENT_PAD = 10;
    const LABEL_MIN = { other: 52, works: 102, characters: 77, preview: 56 };
    const CHIP_MIN = { other: 60, works: 87, characters: 87, preview: 105 };
    const STORAGE_TTL = 10 * 60 * 1000;
    const STORAGE_STALE_MS = 24 * 60 * 60 * 1000;  // 快照 asOf 超过 24h，角标改黄底提示可能过期
    const STARTUP_MASTER_TIMEOUT = 3000;  // 启动时后台同步用短超时，不阻塞面板渲染
    const QUEUE_KEY = 'pgw_queue';  // 离线任务队列（GM 持久化）
    const CHIP_LIMIT = 400;

    const SEP = ',';
    const ILLEGAL = /[\\/:*?"<>|]/g;
    const CATS = ['works', 'characters', 'other'];
    const CAT_LABEL = { works: '作品', characters: '角色', other: '其他' };
    const UNCAT = '__uncategorized__';
    // 文件名里的固定段位：AI作图 → 原创 → 其他(other) → 作品 → 官方 → 角色
    const BAND_RANK = { AI作图: 0, 原创: 1, 官方: 4 };

    function bandOf(cat, tag) {
        if (cat === 'works') return 3;
        if (cat === 'characters') return 5;
        return Object.prototype.hasOwnProperty.call(BAND_RANK, tag) ? BAND_RANK[tag] : 2;
    }

    // ===================== 小工具 =====================
    const $ = (sel, root = document) => root.querySelector(sel);
    const el = (tag, cls, text) => {
        const n = document.createElement(tag);
        if (cls) n.className = cls;
        if (text !== undefined) n.textContent = text;
        return n;
    };
    const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

    function cleanTag(text) {
        return String(text || '')
            .replace(/[\u200b-\u200f\u202a-\u202e\ufeff]/g, '')
            .replace(/\s*[\d,]+\+?\s*(users入り|加入书籤|ブックマーク|bookmarks?|收藏)\s*$/i, '')
            .trim();
    }

    function sanitizeSegment(name) {
        return String(name || '')
            .replace(/[\u200b-\u200f\u202a-\u202e\ufeff]/g, '')
            .replace(ILLEGAL, ' ')
            .replace(/,/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 60);
    }

    function loadJson(key, fallback) {
        try {
            const raw = GM_getValue(key, '');
            return raw ? JSON.parse(raw) : fallback;
        } catch (e) {
            return fallback;
        }
    }

    function saveJson(key, value) {
        GM_setValue(key, JSON.stringify(value));
    }

    function headerValue(raw, name) {
        if (!raw) return '';
        const m = String(raw).match(new RegExp('^' + name + ':\\s*(.+)$', 'mi'));
        return m ? m[1].trim() : '';
    }

    // ===================== 网关客户端 =====================
    const API = {
        cfg: Object.assign({}, API_DEFAULTS, loadJson('pgw_api', {})),

        save(patch) {
            Object.assign(this.cfg, patch || {});
            saveJson('pgw_api', this.cfg);
        },

        request(method, path, body, extraHeaders, timeout) {
            const url = this.cfg.base.replace(/\/+$/, '') + path;
            return new Promise((resolve) => {
                GM_xmlhttpRequest({
                    method,
                    url,
                    headers: Object.assign(
                        { 'Content-Type': 'application/json' },
                        extraHeaders || {},
                        this.cfg.token ? { 'X-Token': this.cfg.token } : {}
                    ),
                    data: body === undefined ? undefined : JSON.stringify(body),
                    timeout: timeout || 20000,
                    onload: (r) => {
                        let data = null;
                        try { data = JSON.parse(r.responseText || 'null'); } catch (e) { data = null; }
                        // 4xx 的详情在 data.error 里（{code,message,...}）；不解析出来
                        // 面板只能显示「HTTP 422」，根本看不出是哪条校验拒的。
                        let error = null;
                        if (data && data.error) {
                            error = typeof data.error === 'string' ? data.error
                                : (data.error.code
                                    ? data.error.code + '：' + (data.error.message || '')
                                    : JSON.stringify(data.error));
                        }
                        resolve({
                            ok: r.status >= 200 && r.status < 300,
                            status: r.status,
                            data,
                            error,
                            version: headerValue(r.responseHeaders, 'x-master-version'),
                            pending: headerValue(r.responseHeaders, 'x-inbox-pending'),
                        });
                    },
                    onerror: () => resolve({ ok: false, status: 0, data: null, error: '连接网关失败' }),
                    ontimeout: () => resolve({ ok: false, status: 0, data: null, error: '网关超时' }),
                });
            });
        },

        get(path, headers, timeout) { return this.request('GET', path, undefined, headers, timeout); },
        post(path, body) { return this.request('POST', path, body); },
    };

    // ===================== 母本 / 已下载清单缓存 =====================
    const Store = {
        master: null,
        masterVersion: '',
        masterSyncedAt: 0,
        masterError: '',
        pendingInbox: 0,
        storage: null,
        storageAt: 0,
        storageStale: false,
        usingCache: false,   // 当前角标是否来自 GM 缓存；只有缓存快照才判过期

        // 快照按网关地址 + 图库分键，换网关/换图库不串数据
        storageCacheKey() {
            return 'pgw_storage:' + (API.cfg.base || '') + '|' + (API.cfg.library || '');
        },

        async loadMaster(force, timeout) {
            if (!this.master) {
                const cached = loadJson('pgw_master', null);
                if (cached && cached.data) {
                    this.master = cached.data;
                    this.masterVersion = cached.version || '';
                    this.masterSyncedAt = cached.at || 0;
                }
            }
            // 换页等非强制路径只用内存/GM 缓存，不再每次拉母本
            if (!force) return !!this.master;
            const headers = this.masterVersion ? { 'If-None-Match': '"' + this.masterVersion + '"' } : {};
            const res = await API.get('/api/master', headers, timeout);
            if (res.status === 304) {
                this.masterSyncedAt = Date.now();
                this.masterError = '';
                return true;   // 版本没变，缓存继续用，不重绘
            }
            if (!res.ok || !res.data) {
                this.masterError = res.error || ('HTTP ' + res.status);
                return false;
            }
            this.master = res.data;
            this.masterVersion = res.version || '';
            this.masterSyncedAt = Date.now();
            this.pendingInbox = Number(res.pending || 0);
            this.masterError = '';
            saveJson('pgw_master', { at: Date.now(), data: res.data, version: this.masterVersion });
            return true;
        },

        // 本地母本被改动（绑定映射）后落盘：刷新/关页再从 GM 读回时映射不丢。
        // version 沿用旧值：后端把 inbox 计进 ETag，下次请求版本必然不同，会拉回权威视图。
        persistMaster() {
            if (!this.master) return;
            saveJson('pgw_master', { at: Date.now(), data: this.master, version: this.masterVersion });
        },

        // 启动时先读 GM 里的库存快照，让角标在后端不可用也能画出来。
        restoreStorage() {
            if (this.storage) return this.storage;
            const cached = loadJson(this.storageCacheKey(), null);
            if (cached && cached.snapshot && cached.snapshot.works) {
                this.storage = cached.snapshot;
                this.storageAt = cached.at || 0;
                this.usingCache = true;
            }
            this.refreshStale();
            return this.storage;
        },

        refreshStale() {
            // 只有本地缓存快照才可能「过期」：在线刚拉到的快照是服务端当前数据，
            // 即使 asOf（索引 mtime）很旧也不该标黄，否则角标会一直黄。
            // 判据用缓存写入时间 storageAt，不用 snapshot.asOf。
            this.storageStale = this.usingCache && Number.isFinite(this.storageAt)
                && (Date.now() - this.storageAt > STORAGE_STALE_MS);
        },

        async loadStorage(force) {
            this.restoreStorage();
            if (!force && this.storage && Date.now() - this.storageAt < STORAGE_TTL) return this.storage;
            const res = await API.get('/api/storage');
            if (res.ok && res.data) {
                this.storage = res.data;
                this.storageAt = Date.now();
                this.usingCache = false;
                this.refreshStale();
                // 只存成功拉到的完整快照；失败保留旧缓存，不清空
                saveJson(this.storageCacheKey(), { at: this.storageAt, snapshot: res.data });
            }
            return this.storage;
        },

        pagesOf(workId) {
            return (this.storage && this.storage.works && this.storage.works[workId]) || [];
        },

        countOf(cat, tag) {
            const options = ((this.master || {})[cat] || {}).options || {};
            const v = options[tag];
            return typeof v === 'number' ? v : 0;
        },
    };

    // ===================== 离线任务队列 =====================
    // 网关不可达时把组好的 job / master 编辑存入 GM，重连（启动/保存设置成功）后按序冲刷。
    // clientId 由本端生成，服务端按它去重 job，避免重发产生重复下载。
    const Queue = {
        items: null,

        all() {
            if (!this.items) {
                const cached = loadJson(QUEUE_KEY, []);
                this.items = Array.isArray(cached) ? cached : [];
            }
            return this.items;
        },

        save() { saveJson(QUEUE_KEY, this.all()); },

        count() { return this.all().length; },

        // 生成 clientId：时间 + 随机，避免同一毫秒内多次提交撞车
        newClientId() {
            return 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
        },

        enqueue(payload, kind) {
            const item = Object.assign({}, payload);
            if (!item.clientId) item.clientId = this.newClientId();
            item.kind = kind || 'job';
            this.all().push(item);
            this.save();
            return item;
        },

        // master 编辑先于 job 冲刷：离线新增的 tag 若还没写进服务端母本，
        // 排队的 job 会被 naming 复核以 UNKNOWN_TAG 拒掉。
        // 成功(200/202)或确定性拒绝(400/422)都出队；网络失败(0)留队等下次。
        async flush() {
            const list = this.all();
            if (!list.length) return 0;
            let sent = 0;
            let masterChanged = false;
            let masterFail = false;

            // 绑定/解绑也走 master-tag（op=map-add/map-remove），与规范名编辑同队同序。
            // 旧队列里残留的 kind:'naming' 项转成 map-add，避免卡在已停用的 /api/naming。
            for (const item of list.filter(x => x.kind === 'master' || x.kind === 'naming')) {
                const payload = {
                    op: item.op === 'add' && item.pixivTag ? 'map-add' : item.op,
                    category: item.category, tag: item.tag, newTag: item.newTag,
                    pixivTag: item.pixivTag, standardTag: item.standardTag, work: item.work,
                };
                const res = await API.post('/api/master-tag', payload);
                if ((res.ok && res.data && res.data.ok) || res.status === 400 || res.status === 422) {
                    list.splice(list.indexOf(item), 1);
                    sent++;
                    if (res.ok && res.data && res.data.ok) masterChanged = true;
                } else {
                    masterFail = true;
                    break;
                }
            }
            if (masterFail) {
                // master 没写进去就别发 job，否则会用旧母本复核而失败
                this.save();
                return sent;
            }
            if (masterChanged) {
                // 服务端母本已变：刷新缓存（短超时），重绘交给调用方，避免此处提前引用 panel
                try { await Store.loadMaster(true, STARTUP_MASTER_TIMEOUT); } catch (e) { /* 不影响冲刷 */ }
            }

            for (let i = 0; i < list.length; i++) {
                const item = list[i];
                const res = await API.post('/api/jobs', item);
                if ((res.status === 202 && res.data && res.data.jobId)
                    || res.status === 422) {
                    list.splice(i, 1);
                    i--;
                    sent++;
                } else {
                    // 网关又断了：停止本轮，剩下的下次再冲
                    break;
                }
            }
            this.save();
            return sent;
        },
    };

    // ===================== 作品元数据（同源 ajax） =====================
    async function fetchMeta(workId) {
        const r = await fetch(`/ajax/illust/${workId}`, { credentials: 'include' });
        if (!r.ok) throw new Error('作品信息请求失败 HTTP ' + r.status);
        const j = await r.json();
        if (j.error) throw new Error(j.message || '作品信息返回错误');
        const b = j.body || {};
        const type = b.illustType === 2 ? 'ugoira' : 'illust';
        let ext = 'jpg';
        if (type === 'illust') {
            try {
                const pr = await fetch(`/ajax/illust/${workId}/pages`, { credentials: 'include' });
                const pj = await pr.json();
                const url = (((pj.body || [])[0] || {}).urls || {}).original || '';
                const guess = (url.split('.').pop() || '').toLowerCase();
                if (['jpg', 'jpeg', 'png', 'gif'].includes(guess)) ext = guess;
            } catch (e) { /* 拿不到按 jpg */ }
        }
        return {
            workId,
            type,
            pageCount: Number(b.pageCount || 1),
            authorId: String(b.userId || ''),
            authorName: String(b.userName || ''),
            title: String(b.title || ''),
            tags: ((b.tags || {}).tags || []).map(t => String(t.tag || '')).filter(Boolean),
            ext,
        };
    }

    // ===================== 命名状态 =====================
    const Naming = {
        order: [],            // [{cat, tag}]，顺序即文件名里的顺序
        activeWork: null,     // 角色区当前展示的作品

        key(cat, tag) { return cat + '\u0001' + tag; },
        has(cat, tag) { return this.order.some(x => x.cat === cat && x.tag === tag); },

        toggle(cat, tag) {
            if (this.has(cat, tag)) {
                this.order = this.order.filter(x => !(x.cat === cat && x.tag === tag));
            } else {
                this.add(cat, tag);
            }
        },

        // 选中那一刻按「段位 + 次数」插入：同段位里次数多的在前；已有项不重排，手动拖过的顺序得以保留
        add(cat, tag) {
            if (this.has(cat, tag)) return;
            const band = bandOf(cat, tag);
            const count = Store.countOf(cat, tag);
            const items = this.order;
            let idx = items.findIndex(x => bandOf(x.cat, x.tag) === band
                && Store.countOf(x.cat, x.tag) < count);
            if (idx < 0) {
                let last = -1;
                items.forEach((x, i) => { if (bandOf(x.cat, x.tag) === band) last = i; });
                if (last >= 0) {
                    idx = last + 1;
                } else {
                    idx = items.findIndex(x => bandOf(x.cat, x.tag) > band);
                    if (idx < 0) idx = items.length;
                }
            }
            items.splice(idx, 0, { cat, tag });
            this.normalize();
        },

        // 按段位稳定归位（同段位内保持手工顺序）
        normalize() {
            this.order = this.order.slice().sort((a, b) => bandOf(a.cat, a.tag) - bandOf(b.cat, b.tag));
        },

        clearAll() { this.order = []; },
        clearCat(cat) { this.order = this.order.filter(x => x.cat !== cat); },
        clearCharacters() { this.clearCat('characters'); },
        setActiveWork(work) { this.activeWork = work; },

        // 母本改名/删除后同步已选：选中项跟着走，删掉的作品退回未分类视图
        rename(cat, oldTag, newTag) {
            if (!newTag || oldTag === newTag) return;
            this.order.forEach(x => { if (x.cat === cat && x.tag === oldTag) x.tag = newTag; });
            if (cat === 'works' && this.activeWork === oldTag) this.activeWork = newTag;
        },
        remove(cat, tag) {
            this.order = this.order.filter(x => !(x.cat === cat && x.tag === tag));
            if (cat === 'works' && this.activeWork === tag) this.activeWork = UNCAT;
        },

        // appends 联动：该出现的补齐并排到 key 前（与网关命名规则一致）
        orderedTags() {
            const master = Store.master;
            const out = this.order.map(x => x.tag);
            if (!master) return out;
            const appends = master.appends || {};
            Object.keys(appends).forEach(key => {
                const vals = (appends[key] || []).filter(v => v && v !== key);
                const present = this.order.some(x => x.tag === key);
                if (!present) return;
                if (vals.every(v => out.includes(v))) {
                    const first = out.indexOf(vals[0]);
                    const keyAt = out.indexOf(key);
                    if (first >= 0 && first < keyAt && vals.every(v => out.indexOf(v) < keyAt)) return;
                }
                const group = new Set(vals.concat([key]));
                const keep = out.filter(t => !group.has(t));
                const first = out.findIndex(t => group.has(t));
                const pos = first < 0 ? keep.length : out.slice(0, first).filter(t => !group.has(t)).length;
                out.length = 0;
                out.push(...keep.slice(0, pos), ...vals, key, ...keep.slice(pos));
            });
            return out;
        },

        filename(meta) {
            if (!meta) return '';
            const tags = this.orderedTags();
            const ext = meta.type === 'ugoira'
                ? (API.cfg.ugoiraFormat === 'gif' ? 'gif' : 'png')
                : meta.ext;
            const tail = meta.type === 'ugoira'
                ? `${meta.workId}_ugoira.${ext}`
                : `${meta.workId}_p0.${ext}`;
            // 作者名缺失时连作者ID一起省掉：只留 authorId 会被按位置解析当成作者名
            const authorName = sanitizeSegment(meta.authorName);
            const authorPart = authorName ? [meta.authorId, authorName] : [];
            return tags.concat(authorPart, [tail]).filter(p => p !== '').join(SEP);
        },

        // 网页标签 → tagMap → 白名单里的规范名
        autoSelect(meta) {
            const master = Store.master;
            if (!master) return [];
            const map = master.tagMap || {};
            const hits = [];
            const candidates = new Set();
            // ajax 返回的官方 tag 名（日文原名/オリジナル等）：兼容旧映射
            (meta.tags || []).forEach(tag => {
                candidates.add(tag);
                const cleaned = cleanTag(tag);
                if (cleaned && cleaned !== tag) candidates.add(cleaned);
            });
            // 网页上真实显示的标签文本：绑定键取的就是这个（中文翻译、AI生成 等
            // 不在 ajax tags 里的文本），必须以它为准才能命中新绑的映射。
            document.querySelectorAll(PAGE_TAG_SEL).forEach(link => {
                if (panel && panel.root && panel.root.contains(link)) return;
                const text = cleanTag((link.textContent || '').trim().replace(/^#+/, '').trim());
                if (text) candidates.add(text);
            });
            candidates.forEach(tag => {
                CATS.forEach(cat => {
                    const target = (map[cat] || {})[tag];
                    if (!target) return;
                    const options = (master[cat] || {}).options || {};
                    if (Object.prototype.hasOwnProperty.call(options, target) && !this.has(cat, target)) {
                        this.add(cat, target);
                        hits.push(cat + ':' + target);
                    }
                });
            });
            this.ensureAppends();
            this.normalize();
            return hits;
        },

        // 选中项若带 appends 联动，把缺的补进选择（排序在 orderedTags 里做）
        ensureAppends() {
            const master = Store.master;
            if (!master) return;
            const appends = master.appends || {};
            const has = (tag) => this.order.some(x => x.tag === tag);
            Object.keys(appends).forEach(key => {
                if (!has(key)) return;
                (appends[key] || []).forEach(value => {
                    if (!value || value === key || has(value)) return;
                    const cat = CATS.find(c => Object.prototype.hasOwnProperty.call(
                        ((master[c] || {}).options) || {}, value));
                    if (cat) this.add(cat, value);
                });
            });
        },
    };

    // ===================== 面板 =====================
    class Panel {
        constructor() {
            this.meta = null;
            this.jobId = null;
            this.job = null;
            this.pollTimer = null;
            this.search = '';
            this.check = null;
            this.busy = false;
            this.addCat = null;      // 正在输入新标签的分类（null=无）
            this.addDraft = '';      // 输入框草稿，重绘后保留
            this.press = null;       // 长按手势 {cat, tag, timer, x, y}
            this.menu = null;        // 当前打开的标签操作菜单
            this.pageOpen = false;   // 页码区默认折叠
            this.mapMode = false;    // 网页标签 → 规范名 绑定模式
            this.mapTarget = null;   // {cat, tag}，当前绑定的规范名目标
            this.selectedPages = new Set();  // 空 = 全量；满选也按全量下发
            this.donePages = new Set();      // 任务成功后在页码前显示 ✓
            this.dragEl = null;
            this.dragKey = null;
            this.ui = Object.assign({}, UI_DEFAULTS, loadJson('pgw_ui', {}));
        }

        mount() {
            if ($('#pgw-panel')) return;
            GM_addStyle(CSS);
            this.root = el('div', 'pgw');
            this.root.id = 'pgw-panel';
            this.root.innerHTML = `
                <div class="pgw-head">
                    <div class="pgw-head-full" data-role="head-full">
                        <span class="pgw-title">自定义选择面板</span>
                        <span class="pgw-dot" data-role="dot" title="网关状态"></span>
                        <span class="pgw-workid" data-role="workid"></span>
                        <span class="pgw-sync" data-role="sync" title="母本最近一次同步时间"></span>
                        <span class="pgw-spacer"></span>
                        <button class="pgw-hbtn pgw-fold" data-act="collapse" title="折叠 / 展开面板">折叠</button>
                    </div>
                    <div class="pgw-head-min" data-role="head-min">
                        <span class="pgw-dot" data-role="dot-min" title="网关状态"></span>
                        <div class="pgw-min-name" data-role="min-name" title="当前合成的文件名"></div>
                        <button class="pgw-hbtn pgw-min-send" data-act="send" title="发送当前文件名">发送</button>
                        <span class="pgw-min-sync" data-role="min-sync" title="母本最近一次同步时间"></span>
                        <button class="pgw-hbtn pgw-fold" data-act="collapse" title="展开面板">展开</button>
                    </div>
                </div>
                <div class="pgw-body">
                    <div class="pgw-meta" data-role="meta">等待作品信息…</div>
                    <div class="pgw-search-box">
                        <button class="pgw-search-clear" data-act="search-clear" title="清空搜索">×</button>
                        <input class="pgw-search" data-role="search" placeholder="搜索所有规范名…" />
                    </div>
                    <div class="pgw-rows" data-role="rows"></div>
                    <div class="pgw-actions">
                        <button class="pgw-primary" data-act="send">发送到网关</button>
                        <button data-act="settings" title="网关设置">⚙ 设置</button>
                        <button data-act="pages" title="展开 / 收起页码选择">页码 ▾</button>
                    </div>
                    <div class="pgw-pages" data-role="pages" hidden>
                        <div class="pgw-pages-bar">
                            <button data-act="page-all" title="选中全部页码">全选</button>
                            <button data-act="page-none" title="清空页码选择（发送时按全量）">全不选</button>
                            <span class="pgw-pages-hint" data-role="pages-hint"></span>
                        </div>
                        <div class="pgw-pages-list" data-role="pages-list"></div>
                    </div>
                    <div class="pgw-status" data-role="status"></div>
                    <div class="pgw-check" data-role="check"></div>
                    <div class="pgw-settings" data-role="settings" hidden>
                        <label>网关地址<input data-set="base" /></label>
                        <label>Token<input data-set="token" /></label>
                        <label>图库 key<input data-set="library" placeholder="空=默认" /></label>
                        <label>动图格式
                            <select data-set="ugoiraFormat">
                                <option value="apng">APNG(.png)</option>
                                <option value="gif">GIF</option>
                            </select>
                        </label>
                        <label class="pgw-checkline">
                            <input type="checkbox" data-check="force" /> 强制重下 / 重转（忽略已存在）
                        </label>
                        <button data-act="save">保存</button>
                    </div>
                </div>`;
            const handle = (cls) => { const h = el('div', 'pgw-resize ' + cls); this.root.appendChild(h); return h; };
            handle('pgw-resize-r');
            handle('pgw-resize-b');
            handle('pgw-resize-br');

            document.body.appendChild(this.root);
            this.ui.rowHeights = Object.assign(this.defaultHeights(), this.ui.rowHeights || {});
            this.applyLayout();
            this.bind();
            this.bindResize();
            this.syncSettings();
        }

        // 高度对齐到整行：避免默认高度切掉半个标签
        snapRows(cat, h) {
            const min = this.minHeight(cat);
            const nMin = Math.max(1, Math.ceil((min - CONTENT_PAD + CHIP_GAP) / (CHIP_H + CHIP_GAP)));
            const n = Math.max(nMin, Math.round((h - CONTENT_PAD + CHIP_GAP) / (CHIP_H + CHIP_GAP)));
            return CONTENT_PAD + n * CHIP_H + (n - 1) * CHIP_GAP;
        }

        defaultHeights() {
            return {
                other: this.snapRows('other', LABEL_MIN.other),
                works: this.snapRows('works', LABEL_MIN.works),
                characters: this.snapRows('characters', LABEL_MIN.characters),
                preview: Math.max(LABEL_MIN.preview, 24 + 4 + CONTENT_PAD + 3 * 21 + 2 * 2),
            };
        }

        minHeight(cat) { return LABEL_MIN[cat] || 52; }

        applyRowHeights() {
            if (!this.root) return;
            const heights = this.ui.rowHeights || {};
            this.root.querySelectorAll('[data-row]').forEach(row => {
                const cat = row.dataset.row;
                const h = heights[cat];
                if (h) row.style.height = h + 'px';
            });
        }

        applyLayout() {
            const ui = this.ui;
            this.root.style.left = ui.left + 'px';
            this.root.style.top = ui.top + 'px';
            this.root.style.width = clamp(ui.width, 360, 720) + 'px';
            this.root.classList.toggle('collapsed', !!ui.collapsed);
            this.root.querySelectorAll('[data-act=collapse]').forEach(fold => {
                fold.textContent = ui.collapsed ? '展开' : '折叠';
            });
            this.applyRowHeights();
        }

        // 分隔条：拖动只改上方那一栏的高度，下方各栏高度不变、跟着下移
        bindSplitters() {
            const box = $('[data-role=rows]', this.root);
            box.addEventListener('mousedown', (e) => {
                const sp = e.target.closest('.pgw-splitter');
                if (!sp) return;
                e.preventDefault();
                const cat = sp.dataset.above;
                const startY = e.clientY;
                document.body.style.userSelect = 'none';
                const startH = this.ui.rowHeights[cat];
                const move = (ev) => {
                    this.ui.rowHeights[cat] = clamp(startH + ev.clientY - startY, this.minHeight(cat), 720);
                    this.applyRowHeights();
                };
                const up = () => {
                    document.removeEventListener('mousemove', move);
                    document.removeEventListener('mouseup', up);
                    document.body.style.userSelect = '';
                    if (cat !== 'preview') {
                        this.ui.rowHeights[cat] = this.snapRows(cat, this.ui.rowHeights[cat]);
                        this.applyRowHeights();
                    }
                    saveJson('pgw_ui', this.ui);
                };
                document.addEventListener('mousemove', move);
                document.addEventListener('mouseup', up);
            });
        }

        // 边框拖动：右边改宽度，下边改预览栏高度，右下角两者一起
        bindResize() {
            const start = (dir, ev) => {
                ev.preventDefault();
                document.body.style.userSelect = 'none';
                const state = {
                    x: ev.clientX, y: ev.clientY,
                    w: parseInt(this.root.style.width, 10) || this.ui.width,
                    h: this.ui.rowHeights.preview,
                };
                const move = (e2) => {
                    if (dir !== 'b') {
                        this.ui.width = clamp(state.w + e2.clientX - state.x, 340, 720);
                        this.root.style.width = this.ui.width + 'px';
                    }
                    if (dir !== 'r') {
                        this.ui.rowHeights.preview = clamp(state.h + e2.clientY - state.y,
                            this.minHeight('preview'), 720);
                        this.applyRowHeights();
                    }
                };
                const up = () => {
                    document.removeEventListener('mousemove', move);
                    document.removeEventListener('mouseup', up);
                    document.body.style.userSelect = '';
                    saveJson('pgw_ui', this.ui);
                };
                document.addEventListener('mousemove', move);
                document.addEventListener('mouseup', up);
            };
            const r = $('.pgw-resize-r', this.root);
            const b = $('.pgw-resize-b', this.root);
            const br = $('.pgw-resize-br', this.root);
            if (r) r.addEventListener('mousedown', (e) => start('r', e));
            if (b) b.addEventListener('mousedown', (e) => start('b', e));
            if (br) br.addEventListener('mousedown', (e) => start('br', e));
        }

        bind() {
            this.root.addEventListener('click', (e) => {
                const act = e.target.closest('[data-act]');
                if (act) {
                    if (act.dataset.act === 'work') {
                        // 绑定模式下点作品一律换页（切角色视图），不再把作品当映射目标；
                        // 作品类网页标签若要绑定，走 works 栏里的普通 chip 选目标。
                        return this.onWorkClick(act.dataset.work, !!e.target.closest('.pgw-circle'));
                    }
                    return this.action(act.dataset.act, act);
                }
                const chip = e.target.closest('.pgw-chip');
                if (chip && chip.dataset.cat) {
                    // 绑定模式下点规范名只是选目标，不改变选中状态
                    if (this.mapMode) this.armMapTarget(chip.dataset.cat, chip.dataset.tag);
                    else Naming.toggle(chip.dataset.cat, chip.dataset.tag);
                    this.render();
                    if (this.mapMode) this.applyMapTargetHighlight();
                    return;
                }
                const tool = e.target.closest('.pgw-tool');
                if (tool) return this.toolAction(tool.dataset.tool, tool.dataset.cat);
                const dragItem = e.target.closest('.pgw-drag-item');
                if (dragItem) {
                    Naming.toggle(dragItem.dataset.cat, dragItem.dataset.tag);
                    this.render();
                }
            });

            const search = $('[data-role=search]', this.root);
            search.addEventListener('input', () => {
                this.search = search.value.trim().toLowerCase();
                this.renderRows();
            });

            $('[data-role=check]', this.root).addEventListener('click', (e) => {
                const b = e.target.closest('[data-act=usuggest]');
                if (b) this.send(b.dataset.name);
            });

            // 长按标签（含作品 tab）弹出编辑/删除；与单击选中、拖拽排序互不干扰
            this.bindLongPress();

            this.makeDraggable();
            this.makeSortable();
            this.bindSplitters();
            this.bindPageTags();
        }

        // ---------- 标签长按：编辑 / 删除 ----------
        bindLongPress() {
            const box = $('[data-role=rows]', this.root);
            const LONG_MS = 480;
            const chipOf = (target) => {
                if (!target || !target.closest) return null;
                const node = target.closest('.pgw-chip[data-cat][data-tag], .pgw-tab[data-cat][data-tag]');
                return node && !node.classList.contains('pgw-tab-uncat') ? node : null;
            };
            const cancelPress = () => {
                if (!this.press) return;
                clearTimeout(this.press.timer);
                this.press = null;
            };

            box.addEventListener('pointerdown', (e) => {
                if (this.mapMode) return;  // 绑定模式下不触发长按编辑/删除
                if (e.pointerType === 'mouse' && e.button !== 0) return;
                const chip = chipOf(e.target);
                if (!chip) return;
                cancelPress();
                const cat = chip.dataset.cat;
                const tag = chip.dataset.tag;
                const x = e.clientX;
                const y = e.clientY;
                this.press = {
                    x, y,
                    timer: setTimeout(() => {
                        this.press = null;
                        this.openTagMenu(cat, tag, x, y);
                    }, LONG_MS),
                };
            });
            box.addEventListener('pointermove', (e) => {
                if (!this.press) return;
                if (Math.abs(e.clientX - this.press.x) > 8 || Math.abs(e.clientY - this.press.y) > 8) cancelPress();
            });
            ['pointerup', 'pointercancel', 'pointerleave'].forEach(t => box.addEventListener(t, cancelPress));
            // 长按后浏览器仍会补一个 click：吞掉它，避免误选中/误换页
            box.addEventListener('click', (e) => {
                if (!this.pressGuard) return;
                this.pressGuard = false;
                e.stopPropagation();
                e.preventDefault();
            }, true);
            // 右键同样打开菜单（桌面端更顺手）
            box.addEventListener('contextmenu', (e) => {
                if (this.mapMode) return;
                const chip = chipOf(e.target);
                if (!chip) return;
                e.preventDefault();
                this.openTagMenu(chip.dataset.cat, chip.dataset.tag, e.clientX, e.clientY);
            });
        }

        menuButton(label, cls) {
            const b = el('button', 'pgw-tagmenu-btn' + (cls ? ' ' + cls : ''), label);
            b.type = 'button';
            return b;
        }

        openTagMenu(cat, tag, x, y) {
            this.closeTagMenu();
            this.pressGuard = true;
            setTimeout(() => { this.pressGuard = false; }, 800);

            const menu = el('div', 'pgw-tagmenu');
            menu.setAttribute('data-role', 'tag-menu');
            menu.appendChild(el('div', 'pgw-tagmenu-title', CAT_LABEL[cat] + ' · ' + tag));
            const edit = this.menuButton('编辑');
            edit.addEventListener('click', () => this.showTagEdit(menu, cat, tag));
            const del = this.menuButton('删除', 'danger');
            del.addEventListener('click', () => this.showTagDelete(menu, cat, tag));
            menu.appendChild(edit);
            menu.appendChild(del);
            document.body.appendChild(menu);
            this.menu = menu;
            menu.style.left = clamp(x, 4, Math.max(4, window.innerWidth - (menu.offsetWidth || 150) - 4)) + 'px';
            menu.style.top = clamp(y, 4, Math.max(4, window.innerHeight - (menu.offsetHeight || 90) - 4)) + 'px';

            // 点菜单外关闭；延后一帧绑定，避免刚打开就被本次 pointerdown 关掉
            const outside = (ev) => {
                if (this.menu !== menu || menu.contains(ev.target)) return;
                this.closeTagMenu();
                document.removeEventListener('pointerdown', outside, true);
            };
            this.menuOutside = outside;
            setTimeout(() => {
                if (this.menu === menu) document.addEventListener('pointerdown', outside, true);
            }, 0);
        }

        closeTagMenu() {
            if (this.menuOutside) {
                document.removeEventListener('pointerdown', this.menuOutside, true);
                this.menuOutside = null;
            }
            if (this.menu) {
                this.menu.remove();
                this.menu = null;
            }
        }

        showTagEdit(menu, cat, tag) {
            menu.innerHTML = '';
            menu.appendChild(el('div', 'pgw-tagmenu-title', '改名 · ' + tag));
            const input = el('input', 'pgw-tagmenu-input');
            input.type = 'text';
            input.value = tag;
            input.setAttribute('data-role', 'tag-edit-input');
            input.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') { e.preventDefault(); this.commitTagRename(cat, tag, input.value); }
                else if (e.key === 'Escape') { e.preventDefault(); this.closeTagMenu(); }
            });
            menu.appendChild(input);
            const ok = this.menuButton('确定');
            ok.addEventListener('click', () => this.commitTagRename(cat, tag, input.value));
            const cancel = this.menuButton('取消');
            cancel.addEventListener('click', () => this.closeTagMenu());
            menu.appendChild(ok);
            menu.appendChild(cancel);
            input.focus();
            input.select();
        }

        showTagDelete(menu, cat, tag) {
            menu.innerHTML = '';
            menu.appendChild(el('div', 'pgw-tagmenu-title', '删除 · ' + tag));
            menu.appendChild(el('div', 'pgw-tagmenu-hint', cat === 'works'
                ? '保留作品→角色映射，角色会落到未分类'
                : '旧名与计数记入丢弃记录，可人工追回'));
            const ok = this.menuButton('确认删除', 'danger');
            ok.addEventListener('click', () => this.commitTagRemove(cat, tag));
            const cancel = this.menuButton('取消');
            cancel.addEventListener('click', () => this.closeTagMenu());
            menu.appendChild(ok);
            menu.appendChild(cancel);
        }

        async commitTagRename(cat, oldTag, raw) {
            const name = sanitizeSegment(raw);
            this.closeTagMenu();
            if (!name || name === oldTag) { this.render(); return; }
            const payload = { op: 'rename', category: cat, tag: oldTag, newTag: name };
            const res = await API.post('/api/master-tag', payload);
            if (res.ok && res.data && res.data.ok) {
                Naming.rename(cat, oldTag, name);
                this.check = null;
                await Store.loadMaster(true);
                this.setStatus('已改名：' + oldTag + ' → ' + name
                    + (res.data.warning ? '（' + res.data.warning + '）' : ''), 'ok');
            } else if (res.status === 0) {
                // 网关不可达：本地先改，重连后补写母本
                Naming.rename(cat, oldTag, name);
                this.check = null;
                Queue.enqueue(payload, 'master');
                this.setStatus('已本地改名，待发送（' + Queue.count() + ' 条）：'
                    + oldTag + ' → ' + name, 'warn');
            } else {
                this.setStatus('改名失败：' + (res.error || ('HTTP ' + res.status)), 'bad');
            }
            this.render();
        }

        async commitTagRemove(cat, tag) {
            this.closeTagMenu();
            const payload = { op: 'remove', category: cat, tag };
            const res = await API.post('/api/master-tag', payload);
            if (res.ok && res.data && res.data.ok) {
                Naming.remove(cat, tag);
                this.check = null;
                await Store.loadMaster(true);
                this.setStatus('已从母本删除：' + tag
                    + (res.data.warning ? '（' + res.data.warning + '）' : ''), 'ok');
            } else if (res.status === 0) {
                Naming.remove(cat, tag);
                this.check = null;
                Queue.enqueue(payload, 'master');
                this.setStatus('已本地删除，待发送（' + Queue.count() + ' 条）：' + tag, 'warn');
            } else {
                this.setStatus('删除失败：' + (res.error || ('HTTP ' + res.status)), 'bad');
            }
            this.render();
        }

        makeDraggable() {
            const head = $('.pgw-head', this.root);
            let drag = null;
            head.addEventListener('mousedown', (e) => {
                if (e.target.closest('button')) return;
                drag = { x: e.clientX, y: e.clientY, left: parseInt(this.root.style.left, 10), top: parseInt(this.root.style.top, 10) };
                e.preventDefault();
            });
            window.addEventListener('mousemove', (e) => {
                if (!drag) return;
                this.ui.left = clamp(drag.left + e.clientX - drag.x, 0, window.innerWidth - 140);
                this.ui.top = clamp(drag.top + e.clientY - drag.y, 0, window.innerHeight - 60);
                this.root.style.left = this.ui.left + 'px';
                this.root.style.top = this.ui.top + 'px';
            });
            window.addEventListener('mouseup', () => {
                if (!drag) return;
                drag = null;
                saveJson('pgw_ui', this.ui);
            });
        }

        // 预览区拖拽排序：拖动时就地插排，松手后按 DOM 顺序同步回 Naming.order
        makeSortable() {
            const box = $('[data-role=rows]', this.root);
            box.addEventListener('dragstart', (e) => {
                const item = e.target.closest('.pgw-drag-item');
                if (!item) return;
                this.dragEl = item;
                this.dragKey = item.dataset.key;
                item.classList.add('dragging');
                if (e.dataTransfer) {
                    e.dataTransfer.effectAllowed = 'move';
                    e.dataTransfer.setData('text/plain', this.dragKey);
                }
            });
            box.addEventListener('dragover', (e) => {
                if (!this.dragEl) return;
                const over = e.target.closest('.pgw-drag-item');
                if (!over || over === this.dragEl) return;
                // 只允许同一段位内换位：跨段拖拽会被文件名规则打回，直接不允许
                if (over.dataset.band !== this.dragEl.dataset.band) return;
                e.preventDefault();
                const parent = over.parentNode;
                const kids = [...parent.children].filter(n => n.classList.contains('pgw-drag-item'));
                const from = kids.indexOf(this.dragEl);
                const to = kids.indexOf(over);
                if (from < 0 || to < 0) return;
                to < from ? parent.insertBefore(this.dragEl, over)
                          : parent.insertBefore(this.dragEl, over.nextSibling);
            });
            box.addEventListener('drop', (e) => e.preventDefault());
            box.addEventListener('dragend', () => {
                if (!this.dragEl) return;
                this.dragEl.classList.remove('dragging');
                const dragBox = $('[data-role=drag]', this.root);
                if (dragBox) {
                    const keys = [...dragBox.querySelectorAll('.pgw-drag-item')].map(n => n.dataset.key);
                    const byKey = new Map(Naming.order.map(x => [Naming.key(x.cat, x.tag), x]));
                    Naming.order = keys.map(k => byKey.get(k)).filter(Boolean);
                }
                this.dragEl = null;
                this.dragKey = null;
                this.render();
            });
        }

        // ---------- 数据入口 ----------
        async openArtwork(workId) {
            this.meta = null;
            this.job = null;
            this.jobId = null;
            this.check = null;
            this.stopPoll();
            this.pageOpen = false;
            this.selectedPages.clear();
            this.donePages.clear();
            Naming.clearAll();
            Naming.setActiveWork(UNCAT);
            this.render();

            // 母本只在启动 / 保存设置时拉取（带 ETag），换页直接用缓存；
            // 状态灯由启动/保存流程维护，换页不要覆盖「正在同步 / 离线缓存」提示。

            try {
                this.meta = await fetchMeta(workId);
            } catch (e) {
                this.meta = null;
                this.setStatus('读取作品信息失败：' + e.message, 'bad');
                this.render();
                return;
            }
            this.autoMatch();
        }

        // 按当前作品标签 + 母本映射重新选中（打开新作品页与「重新匹配」共用同一逻辑）
        autoMatch() {
            if (!this.meta) {
                this.setStatus('还没有作品信息，无法匹配', 'bad');
                return;
            }
            Naming.clearAll();
            Naming.setActiveWork(UNCAT);
            this.check = null;
            Naming.autoSelect(this.meta);
            const firstWork = Naming.order.find(x => x.cat === 'works');
            if (firstWork) Naming.setActiveWork(firstWork.tag);
            // 自动匹配结果直接体现在预览与选中状态里，status 行只留即时反馈（提交/复核/任务终态等）
            // 绑定模式下换作品页：保持 mapMode/mapTarget，新 DOM 的网页标签要重画高亮，
            // 底栏恢复绑定提示（不要被 autoMatch 的空状态抹掉）。
            if (this.mapMode) {
                this.highlightPageTags();
                this.applyMapTargetHighlight();
                this.setStatus(this.mapTarget
                    ? '目标：' + this.mapTarget.tag + '　——点已绑定标签解绑，点其他标签绑定到该规范名（Esc 退出）'
                    : '绑定模式：点面板规范名定目标 → 点网页标签绑定（Esc 退出）', 'warn');
            } else {
                this.setStatus('', '');
            }
            this.render();
            markDownloaded();
            // SPA 换页时网页标签 DOM 往往晚于 ajax meta 渲染；首次 match 时 DOM 文本可能
            // 还没出来，导致中文翻译/AI生成这类绑定命不中。延迟补一次（autoSelect 幂等，
            // 已选的不重复加），用 workId 校验防止旧页的补匹配污染新页。
            const matchWork = this.meta.workId;
            setTimeout(() => {
                if (!this.meta || this.meta.workId !== matchWork || !Store.master) return;
                const before = Naming.order.length;
                Naming.autoSelect(this.meta);
                if (Naming.order.length !== before) {
                    this.render();
                }
            }, 1500);
        }

        // ---------- 交互 ----------
        onWorkClick(work, isCircle) {
            Naming.setActiveWork(work);
            // 换作品只切视图：角色选中保留，允许多个作品 + 各自角色同时在文件名里
            // 未分类是视图分组，不是真 tag：只切换角色列表
            if (work === UNCAT) {
                this.render();
                return;
            }
            // 绑定模式下点作品只为换页看该作品的角色，绝不改选中（也不当映射目标）
            if (this.mapMode) {
                this.render();
                return;
            }
            // 锁定：点标签任意位置都选中；解锁：只有点圆圈才选中，点名字仅换页
            if (this.ui.lockMode || isCircle) Naming.toggle('works', work);
            this.render();
            const chars = $('[data-role=content-characters]', this.root);
            if (chars) chars.scrollTo({ top: 0 });
        }

        // 新标签：写母本（/api/master-tag），删改的旧标签由后端记入丢弃 JSON。
        // 网关不可达时本地先加入并排队，重连后补写母本；其他错误仍提示会被复核拒绝。
        async commitAdd(cat, raw) {
            const name = sanitizeSegment(raw);
            this.cancelAdd(false);
            if (!name) { this.render(); return; }
            // 在某作品视图下新增角色：带 work 让后端把角色写进该作品 membership
            const work = (cat === 'characters' && Naming.activeWork && Naming.activeWork !== UNCAT)
                ? Naming.activeWork : '';
            const payload = { op: 'add', category: cat, tag: name };
            if (work) payload.work = work;
            const res = await API.post('/api/master-tag', payload);
            // 本地乐观：把角色加进当前作品 membership，新增后立刻在该作品视图里可见
            const localMembership = (work && Store.master) ? (Store.master.membership || (Store.master.membership = {})) : null;
            const addLocalMember = () => {
                if (!localMembership) return;
                const members = localMembership[work] || (localMembership[work] = []);
                if (!members.includes(name)) members.push(name);
            };
            if (res.ok && res.data && res.data.ok) {
                await Store.loadMaster(true);
                Naming.add(cat, name);
                this.setStatus('已写入母本' + (work ? '并归入「' + work + '」' : '') + '：' + name
                    + (res.data.warning ? '（' + res.data.warning + '）' : ''), 'ok');
            } else if (res.status === 0) {
                addLocalMember();
                Naming.add(cat, name);
                Store.persistMaster();
                Queue.enqueue(payload, 'master');
                this.setStatus('已本地加入，待发送（' + Queue.count() + ' 条）：' + name, 'warn');
            } else {
                Naming.add(cat, name);
                this.setStatus('网关未接受，已本地加入：' + name + '（提交会被复核拒绝）', 'bad');
            }
            this.render();
        }

        cancelAdd(doRender = true) {
            this.addCat = null;
            this.addDraft = '';
            if (doRender) this.render();
        }

        // ---------- 网页标签 → 规范名 绑定 ----------
        bindPageTags() {
            // 捕获阶段拦截，抢在 pixiv 自己的跳转处理之前；面板内的点击不拦
            window.addEventListener('click', (e) => {
                if (!this.mapMode) return;
                if (this.root && this.root.contains(e.target)) return;
                const link = e.target && e.target.closest ? e.target.closest(PAGE_TAG_SEL) : null;
                if (!link) return;
                e.preventDefault();
                e.stopPropagation();
                this.bindPageTag(link);
            }, true);
            document.addEventListener('keydown', (e) => {
                if (!this.mapMode || e.key !== 'Escape') return;
                if (e.target && ['INPUT', 'TEXTAREA'].includes(e.target.tagName)) return;
                this.toggleMapMode();
            });
        }

        toggleMapMode(btn) {
            this.mapMode = !this.mapMode;
            this.mapTarget = null;
            const b = btn || $('[data-act=bind]', this.root);
            if (b) b.classList.toggle('on', this.mapMode);
            if (this.mapMode) {
                this.highlightPageTags();
                // 已有目标时保留（换作品页不清目标），提示只报规范名
                this.setStatus(this.mapTarget
                    ? '目标：' + this.mapTarget.tag + '　——点已绑定标签解绑，点其他标签绑定到该规范名（Esc 退出）'
                    : '绑定模式：点面板规范名定目标 → 点网页标签绑定（Esc 退出）', 'warn');
            } else {
                this.clearPageTagHighlight();
                this.setStatus('', '');
            }
            this.render();
        }

        armMapTarget(cat, tag) {
            this.mapTarget = { cat, tag };
            // 底栏只报规范名：用户要的是「当前为哪个规范名绑定」，类别前缀是噪音
            this.setStatus('目标：' + tag + '　——点已绑定标签解绑，点其他标签绑定到该规范名（Esc 退出）', 'warn');
        }

        applyMapTargetHighlight() {
            this.root.querySelectorAll('.mapping-target').forEach(n => n.classList.remove('mapping-target'));
            if (!this.mapTarget) return;
            const { cat, tag } = this.mapTarget;
            const node = [...this.root.querySelectorAll('.pgw-chip[data-cat][data-tag]')]
                .find(n => n.dataset.cat === cat && n.dataset.tag === tag);
            if (node) node.classList.add('mapping-target');
        }

        cleanPageTag(text) {
            return String(text || '')
                .replace(/[\u200b-\u200f\u202a-\u202e\ufeff]/g, '')
                .replace(/\s*[\d,]+\+?\s*(users入り|加入书籤|ブックマーク|bookmarks?|收藏)\s*$/i, '')
                .trim();
        }

        // 键取每个 link 自己的显示文本（清洗后）：日文主标签「胡蝶しのぶ」与中文副标签
        // 「蝴蝶忍」共用同一个 href，若按 href 取键就会被合并成一条；按文本取才能各绑各的。
        // href 解码值只作 fallback（文本为空时）与旧映射兼容查询，不再当主键。
        pageTagInfo(link) {
            const m = (link.getAttribute('href') || '').match(/\/tags\/([^/?#]+)/);
            let hrefKey = '';
            if (m) {
                try { hrefKey = decodeURIComponent(m[1]); } catch (e) { hrefKey = m[1]; }
            }
            const text = this.cleanPageTag((link.textContent || '').trim().replace(/^#+/, '').trim());
            return { key: text || this.cleanPageTag(hrefKey), text, hrefKey: this.cleanPageTag(hrefKey) };
        }

        // 查映射只按本 link 的显示文本（=绑定键）。绝不能按 hrefKey 兜底：日文主标签与
        // 中文副标签同 href，兜底会让两个 link 互相命中对方的映射，又变回「绑一个两个都动」。
        // 母本里「原创/オリジナル/Original」本来就各是一条独立键，纯文本查询能各自命中。
        findMappedTarget(link) {
            const { key, text } = this.pageTagInfo(link);
            const k = key || text;
            if (!k) return null;
            const map = (Store.master && Store.master.tagMap) || {};
            for (const cat of CATS) {
                const table = map[cat] || {};
                if (table[k]) return { cat, tag: table[k], key: k };
            }
            return null;
        }

        highlightPageTags() {
            document.querySelectorAll(PAGE_TAG_SEL).forEach(link => {
                if (this.root && this.root.contains(link)) return;
                link.classList.add('pgw-tag-mappable');
                const mapped = this.findMappedTarget(link);
                if (mapped) {
                    link.classList.add('pgw-tag-mapped');
                    link.dataset.pgwTitle = link.title || '';
                    link.title = '已绑定到' + (CAT_LABEL[mapped.cat] || mapped.cat) + '：' + mapped.tag;
                }
            });
        }

        clearPageTagHighlight() {
            // 已映射标签的绿圈是常驻状态，退出绑定模式只撤「可绑定」虚线框。
            document.querySelectorAll('a.pgw-tag-mappable').forEach(link => {
                link.classList.remove('pgw-tag-mappable');
            });
            this.refreshMappedPageTags();
        }

        // 母本就绪 / 映射变化后刷新网页标签上的常驻绿圈（与绑定模式无关）。
        refreshMappedPageTags() {
            if (this.mapMode) return;  // 绑定模式里由 highlightPageTags 统一处理
            document.querySelectorAll(PAGE_TAG_SEL).forEach(link => {
                if (this.root && this.root.contains(link)) return;
                const mapped = this.findMappedTarget(link);
                if (mapped) {
                    if (!link.classList.contains('pgw-tag-mapped')) {
                        link.dataset.pgwTitle = link.title || '';
                    }
                    link.classList.add('pgw-tag-mapped');
                    link.title = '已绑定到' + (CAT_LABEL[mapped.cat] || mapped.cat) + '：' + mapped.tag;
                } else if (link.classList.contains('pgw-tag-mapped')) {
                    link.classList.remove('pgw-tag-mapped');
                    if (Object.prototype.hasOwnProperty.call(link.dataset, 'pgwTitle')) {
                        link.title = link.dataset.pgwTitle;
                        delete link.dataset.pgwTitle;
                    }
                }
            });
        }

        async bindPageTag(link) {
            // 硬前提（用户确认）：先点面板规范名定目标，再点网页标签。
            if (!this.mapTarget) {
                this.setStatus('请先点面板里的规范名作为目标', 'warn');
                return;
            }
            const { key, text } = this.pageTagInfo(link);
            if (!key) return;
            const { cat, tag } = this.mapTarget;
            // 点已绑定的标签 = 解绑：按该标签自身的分类删（不是目标的分类），
            // 且删的是实际命中的键（可能是兼容旧映射的 hrefKey），不是本 link 的显示文本。
            // 目标此时只作为「先选规范名」的前提，不参与解绑内容。
            const mapped = this.findMappedTarget(link);
            const unbind = !!mapped;
            const opCat = unbind ? mapped.cat : cat;
            const bindKey = unbind ? mapped.key : key;  // 绑定键=显示文本；解绑键=命中的实际键
            const payload = unbind
                ? { op: 'map-remove', category: opCat, pixivTag: bindKey }
                : { op: 'map-add', category: cat, pixivTag: key, standardTag: tag };

            // 本地先改 tagMap（与后端同语义），失败分支再回滚
            const master = Store.master;
            let undo = null;
            if (master) {
                const map = master.tagMap || (master.tagMap = {});
                if (unbind) {
                    undo = { cat: opCat, key: bindKey, prev: map[opCat] ? map[opCat][bindKey] : undefined };
                    if (map[opCat]) delete map[opCat][bindKey];
                } else {
                    undo = { cat, key, prev: map[cat] ? map[cat][key] : undefined,
                             others: [] };
                    CATS.forEach(c => {
                        if (c !== cat && map[c] && key in map[c]) {
                            undo.others.push({ cat: c, key, value: map[c][key] });
                            delete map[c][key];
                        }
                    });
                    (map[cat] || (map[cat] = {}))[key] = tag;
                }
            }
            const label = tag;  // 底栏只报规范名
            const res = await API.post('/api/master-tag', payload);
            if (res.ok && res.data && res.data.ok) {
                Store.persistMaster();
                if (unbind) {
                    link.classList.remove('pgw-tag-mapped');
                    if (Object.prototype.hasOwnProperty.call(link.dataset, 'pgwTitle')) {
                        link.title = link.dataset.pgwTitle;
                        delete link.dataset.pgwTitle;
                    }
                    this.setStatus('已解除：' + (text || key) + '（原绑定到 ' + mapped.tag + '）', 'ok');
                } else {
                    link.classList.add('pgw-tag-mappable', 'pgw-tag-mapped');
                    link.dataset.pgwTitle = link.title || '';
                    link.title = '已绑定到' + label;
                    this.setStatus('已绑定：' + (text || key) + ' → ' + label, 'ok');
                }
            } else if (res.status === 0) {
                Queue.enqueue(payload, 'master');
                Store.persistMaster();
                this.setStatus('网关未连接，已本地' + (unbind ? '解除' : '绑定') + '并待发送（'
                    + Queue.count() + ' 条）：' + (text || key) + (unbind ? '' : ' → ' + label), 'warn');
            } else {
                // 确定性拒绝：回滚本地改动，别让绿圈显示一个服务端不认的映射
                if (master && undo) {
                    const map = master.tagMap || (master.tagMap = {});
                    if (undo.prev === undefined) {
                        if (map[undo.cat]) delete map[undo.cat][undo.key];
                    } else {
                        (map[undo.cat] || (map[undo.cat] = {}))[undo.key] = undo.prev;
                    }
                    (undo.others || []).forEach(x => {
                        (map[x.cat] || (map[x.cat] = {}))[x.key] = x.value;
                    });
                    Store.persistMaster();
                }
                this.setStatus((unbind ? '解除失败' : '绑定失败') + '：'
                    + (res.error || ('HTTP ' + res.status)), 'bad');
            }
            this.render();
            this.applyMapTargetHighlight();
        }

        toolAction(tool, cat) {
            if (tool === 'add') {
                if (this.addCat === cat) {
                    this.cancelAdd();
                } else {
                    this.cancelAdd(false);
                    this.addCat = cat;
                    this.render();
                    const input = $('[data-role=add-input]', this.root);
                    if (input) input.focus();
                }
            } else if (tool === 'clear') {
                Naming.clearCat(cat);
                this.cancelAdd(false);
                this.check = null;
                this.render();
            } else if (tool === 'scroll') {
                const box = $(`[data-role=content-${cat}]`, this.root);
                if (box) box.scrollTo({ top: 0, behavior: 'smooth' });
            } else if (tool === 'lock') {
                this.ui.lockMode = !this.ui.lockMode;
                saveJson('pgw_ui', this.ui);
                this.render();
                this.setStatus('作品标签：' + (this.ui.lockMode
                    ? '锁定，点标签即换页并选中' : '解锁，点标签只换页、点圆圈才选中'), '');
            }
        }

        // 设置与页码区互斥：谁打开就把另一个收起（页码按钮同步回「页码 ▾」）
        setPagesOpen(open) {
            this.pageOpen = !!open;
            if (this.pageOpen) {
                const settings = $('[data-role=settings]', this.root);
                if (settings) settings.hidden = true;
            }
            this.renderPages();
        }

        setSettingsOpen(open) {
            const box = $('[data-role=settings]', this.root);
            if (!box) return;
            box.hidden = !open;
            if (open && this.pageOpen) {
                this.pageOpen = false;
                this.renderPages();
            }
        }

        action(act, node) {
            switch (act) {
                case 'collapse':
                    this.ui.collapsed = !this.ui.collapsed;
                    saveJson('pgw_ui', this.ui);
                    this.applyLayout();
                    return;
                case 'clear-all':
                    Naming.clearAll();
                    this.check = null;
                    this.render();
                    return;
                case 'search-clear': {
                    const box = $('[data-role=search]', this.root);
                    if (box) box.value = '';
                    this.search = '';
                    this.renderRows();
                    if (box) box.focus();
                    return;
                }
                case 'rematch':
                    this.autoMatch();
                    return;
                case 'bind':
                    this.toggleMapMode();
                    return;
                case 'settings': {
                    const box = $('[data-role=settings]', this.root);
                    if (!box) return;
                    this.setSettingsOpen(box.hidden);
                    return;
                }
                case 'save': {
                    const patch = {};
                    this.root.querySelectorAll('[data-set]').forEach(input => {
                        patch[input.dataset.set] = input.value.trim();
                    });
                    this.root.querySelectorAll('[data-check]').forEach(input => {
                        patch[input.dataset.check] = !!input.checked;
                    });
                    API.save(patch);
                    this.syncSettings();
                    this.setDot('warn', '正在重新连接网关…');
                    let done = false;
                    const finish = (ok) => {
                        if (done) return;
                        done = true;
                        this.setDot(ok ? 'ok' : 'bad',
                            ok ? '网关已连接'
                                : (Store.master ? '网关未连接（使用母本缓存）' : Store.masterError));
                        if (ok) {
                            markDownloaded(true);
                            Queue.flush().then(n => {
                                if (n) {
                                    this.setStatus('待发送 ' + n + ' 条已提交', 'ok');
                                    this.render();
                                }
                            });
                        }
                        this.render();
                    };
                    // 与启动同语义：确认才绿，失败/超时必红；GM 不回调时兜底落定。
                    setTimeout(() => finish(false), 21500);
                    Promise.resolve(Store.loadMaster(true)).then(finish, () => finish(false));
                    return;
                }
                case 'copy':
                    this.copyName();
                    return;
                case 'pages':
                    this.setPagesOpen(!this.pageOpen);
                    return;
                case 'page-all': {
                    const n = this.pageCount();
                    this.selectedPages = new Set(Array.from({ length: n }, (_, i) => i));
                    this.renderPages();
                    return;
                }
                case 'page-none':
                    this.selectedPages.clear();
                    this.renderPages();
                    return;
                case 'page': {
                    if (!node || node.dataset.page === undefined) return;
                    const page = Number(node.dataset.page);
                    if (!Number.isInteger(page) || page < 0 || page >= this.pageCount()) return;
                    if (this.selectedPages.has(page)) this.selectedPages.delete(page);
                    else this.selectedPages.add(page);
                    this.renderPages();
                    return;
                }
                case 'send':
                    this.send();
                    return;
                default:
                    return;
            }
        }

        syncSettings() {
            const map = {
                base: API.cfg.base,
                token: API.cfg.token,
                library: API.cfg.library,
                ugoiraFormat: API.cfg.ugoiraFormat,
                force: API.cfg.force,
            };
            this.root.querySelectorAll('[data-set]').forEach(input => {
                input.value = map[input.dataset.set] || '';
            });
            this.root.querySelectorAll('[data-check]').forEach(input => {
                input.checked = !!map[input.dataset.check];
            });
        }

        copyName() {
            const box = $('[data-role=name]', this.root);
            const name = (box && box.textContent) || Naming.filename(this.meta);
            if (!name) return;
            const done = () => this.setStatus('已复制文件名', 'ok');
            if (navigator.clipboard && navigator.clipboard.writeText) {
                navigator.clipboard.writeText(name).then(done).catch(() => this.fallbackCopy(name, done));
            } else {
                this.fallbackCopy(name, done);
            }
        }

        fallbackCopy(text, done) {
            const ta = el('textarea');
            ta.value = text;
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            try { document.execCommand('copy'); done(); } catch (e) { this.setStatus('复制失败', 'bad'); }
            ta.remove();
        }

        pageCount() {
            if (!this.meta) return 0;
            if (this.meta.type === 'ugoira') return 1;
            return Math.max(0, Number(this.meta.pageCount || 0));
        }

        async send(overrideName) {
            if (this.busy) return;
            if (!this.meta) {
                this.setStatus('还没有作品信息，先打开一个作品页', 'bad');
                return;
            }
            // 只发真子集；未选或全选都发空数组，网关按全量处理（与「全不选也全量」一致）
            const total = this.pageCount();
            const chosen = [...this.selectedPages]
                .filter(p => Number.isInteger(p) && p >= 0 && p < total)
                .sort((a, b) => a - b);
            const payload = {
                workId: this.meta.workId,
                filename: overrideName || Naming.filename(this.meta),
                pages: (chosen.length === 0 || chosen.length === total) ? [] : chosen,
            };
            if (API.cfg.library) payload.library = API.cfg.library;
            if (API.cfg.force) payload.force = true;
            if (this.meta.type === 'ugoira') payload.ugoiraFormat = API.cfg.ugoiraFormat;

            this.busy = true;
            this.check = null;
            this.setStatus('提交中…');
            this.renderCheck();
            const res = await API.post('/api/jobs', payload);
            this.busy = false;

            if (res.status === 202 && res.data && res.data.jobId) {
                this.jobId = res.data.jobId;
                this.setStatus('已提交：' + this.jobId, 'ok');
                this.startPoll();
                return;
            }
            // 网关不可达（onerror/ontimeout → status 0）：入队，重连后自动提交
            if (res.status === 0) {
                Queue.enqueue(payload);
                this.setStatus('网关未连接，已加入待发送队列（' + Queue.count() + ' 条）', 'warn');
                return;
            }
            if (res.status === 422 && res.data && res.data.error) {
                this.check = res.data.error.check || { errors: [{ message: res.data.error.message }] };
                this.setStatus('文件名未通过复核，未下载', 'bad');
                this.renderCheck();
                return;
            }
            this.setStatus('提交失败：' + ((res.data && res.data.error && res.data.error.message)
                || res.error || ('HTTP ' + res.status)), 'bad');
        }

        startPoll() {
            this.stopPoll();
            let fails = 0;
            const tick = async () => {
                if (!this.jobId) return;
                const res = await API.get('/api/jobs/' + this.jobId);
                if (res.ok && res.data && res.data.job) {
                    fails = 0;
                    this.job = res.data.job;
                    this.renderJob();
                    if (['done', 'partial', 'failed'].includes(this.job.state)) {
                        this.stopPoll();
                        this.markDonePages(this.job);
                        Store.loadStorage(true).then(() => markDownloaded(true));
                        return;
                    }
                } else {
                    // 网关不可达 / 响应异常：连续失败到上限就停，别无限发请求
                    fails++;
                    if (fails >= POLL_MAX_FAILS) {
                        this.stopPoll();
                        this.setStatus('任务状态查询连续失败 ' + fails + ' 次，已停止轮询（可重发任务）', 'bad');
                        return;
                    }
                }
                this.pollTimer = setTimeout(tick, POLL_INTERVAL);
            };
            tick();
        }

        stopPoll() {
            if (this.pollTimer) clearTimeout(this.pollTimer);
            this.pollTimer = null;
        }

        // ---------- 渲染 ----------
        render() {
            if (!this.root) return;
            this.renderHead();
            this.renderMeta();
            this.renderRows();
            this.renderCheck();
            this.renderPages();
            // 工具栏每次 render 都重建 DOM：绑定态与黄圈目标要跟状态恢复，
            // 否则绑定过程中一次 render 就让按钮看着像退出了（mapMode 其实还在）。
            const b = $('[data-act=bind]', this.root);
            if (b) b.classList.toggle('on', !!this.mapMode);
            if (this.mapMode) this.applyMapTargetHighlight();
        }

        renderHead() {
            const workid = $('[data-role=workid]', this.root);
            if (workid) workid.textContent = this.meta ? '#' + this.meta.workId : '';

            const at = Store.masterSyncedAt;
            const d = at ? new Date(at) : null;
            const hms = d ? d.toLocaleTimeString('zh-CN', { hour12: false }) : '';
            const title = d ? '母本最近一次同步：' + d.toLocaleString('zh-CN', { hour12: false })
                : '尚未同步母本';
            const sync = $('[data-role=sync]', this.root);
            if (sync) {
                sync.textContent = d ? '最新同步于:' + hms : '';
                sync.title = title;
            }
            // 折叠态：右侧只要时间戳，不要「最新同步于:」前缀
            const minSync = $('[data-role=min-sync]', this.root);
            if (minSync) {
                minSync.textContent = hms;
                minSync.title = title;
            }
            const minName = $('[data-role=min-name]', this.root);
            if (minName) {
                const name = Naming.filename(this.meta) || '';
                minName.textContent = name;
                minName.title = name || '当前合成的文件名';
            }
        }

        renderMeta() {
            const box = $('[data-role=meta]', this.root);
            const master = Store.master;
            if (!this.meta) {
                box.textContent = master ? '不在作品页（打开作品页后重试）' : '母本未加载';
                return;
            }
            const pages = Store.pagesOf(this.meta.workId);
            const kind = this.meta.type === 'ugoira' ? '动图' : `${this.meta.pageCount} 页`;
            let text = `${this.meta.authorName || '未知作者'}（${this.meta.authorId || '-'}）· ${kind}`;
            if (pages.length) text += ` · 已下载 ${pages.length}p`;
            if (!master) text += ' · 网关未连接';
            box.textContent = text;
        }

        renderRows() {
            const box = $('[data-role=rows]', this.root);
            if (!box) return;
            // 重绘会重建列表，先把各栏滚动位置记下来，否则点一个深处的 tag 就跳回顶部
            const keep = {};
            CATS.forEach(cat => {
                const n = $(`[data-role=content-${cat}]`, this.root);
                if (n) keep[cat] = n.scrollTop;
            });
            box.textContent = '';
            box.appendChild(this.buildRow('other'));
            box.appendChild(this.buildSplitter('other'));
            box.appendChild(this.buildRow('works'));
            box.appendChild(this.buildSplitter('works'));
            box.appendChild(this.buildRow('characters'));
            box.appendChild(this.buildSplitter('characters'));
            box.appendChild(this.buildPreviewRow());
            this.applyRowHeights();
            CATS.forEach(cat => {
                const n = $(`[data-role=content-${cat}]`, this.root);
                if (n && keep[cat]) n.scrollTop = keep[cat];
            });
        }

        buildSplitter(above) {
            const sp = el('div', 'pgw-splitter');
            sp.dataset.above = above;
            sp.title = '拖动调整' + CAT_LABEL[above] + '一栏高度';
            return sp;
        }

        buildRow(cat) {
            const row = el('div', 'pgw-row');
            row.dataset.row = cat;
            const label = el('div', 'pgw-label');
            const picked = Naming.order.filter(x => x.cat === cat).length;
            const title = el('div', 'pgw-label-title', CAT_LABEL[cat]);
            if (picked) title.appendChild(el('span', 'pgw-label-count', String(picked)));
            label.appendChild(title);

            const tools = el('div', 'pgw-tools');
            const clear = el('button', 'pgw-tool', '×');
            clear.dataset.tool = 'clear';
            clear.dataset.cat = cat;
            clear.title = '清空' + CAT_LABEL[cat];
            tools.appendChild(clear);

            if (cat !== 'other') {
                const top = el('button', 'pgw-tool', '↑');
                top.dataset.tool = 'scroll';
                top.dataset.cat = cat;
                top.title = '回到顶部';
                tools.appendChild(top);
            }
            if (cat === 'works') {
                const lock = el('button', 'pgw-tool pgw-tool-text', this.ui.lockMode ? '锁' : '解');
                lock.dataset.tool = 'lock';
                lock.dataset.cat = cat;
                lock.title = '锁定：点标签即换页并选中；解锁：点标签只换页、点圆圈才选中';
                lock.classList.toggle('on', !!this.ui.lockMode);
                tools.appendChild(lock);
            }
            label.appendChild(tools);
            row.appendChild(label);

            const content = el('div', 'pgw-content');
            content.setAttribute('data-role', 'content-' + cat);
            if (cat === 'characters') {
                const scope = this.search ? '搜索结果 · 全部角色（跨作品）'
                    : (!Naming.activeWork || Naming.activeWork === UNCAT)
                        ? '未分类 · 无归属角色'
                        : '当前作品 · ' + Naming.activeWork;
                const line = el('div', 'pgw-scope', scope);
                content.appendChild(line);
            }
            this.fillChips(cat, content);
            row.appendChild(content);
            return row;
        }

        // 固定在标签最前端的新增入口：点 + 展开输入框，回车加入、Esc 收起
        buildAddControl(cat) {
            const box = el('span', 'pgw-add-box');
            const plus = el('button', 'pgw-tool pgw-add-btn', '+');
            plus.dataset.tool = 'add';
            plus.dataset.cat = cat;
            plus.title = '在「' + CAT_LABEL[cat] + '」增加一个标签（写入母本）';
            plus.classList.toggle('on', this.addCat === cat);
            box.appendChild(plus);
            if (this.addCat === cat) {
                const input = el('input', 'pgw-add-input');
                input.type = 'text';
                input.value = this.addDraft;
                input.placeholder = '标签名，回车加入';
                input.setAttribute('data-role', 'add-input');
                input.addEventListener('input', () => { this.addDraft = input.value; });
                input.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter') { e.preventDefault(); this.commitAdd(cat, input.value); }
                    else if (e.key === 'Escape') { e.preventDefault(); this.cancelAdd(); }
                });
                box.appendChild(input);
            }
            return box;
        }

        fillChips(cat, content) {
            const master = Store.master;
            if (!master) {
                content.appendChild(el('div', 'pgw-empty', '母本未加载：检查网关'));
                return;
            }
            content.appendChild(this.buildAddControl(cat));
            const options = ((master[cat] || {}).options) || {};
            let tags = Object.keys(options);

            // 搜索时跨作品：直接对全部规范名匹配，不受当前作品视图/未分类过滤限制。
            if (this.search) {
                tags = tags.filter(t => t.toLowerCase().includes(this.search));
            } else if (cat === 'characters') {
                const membership = master.membership || {};
                if (Naming.activeWork && Naming.activeWork !== UNCAT) {
                    // 具体作品下只列该作品成员；无归属角色统一收进「未分类」，不在这里掺和
                    const allowed = new Set(membership[Naming.activeWork] || []);
                    tags = tags.filter(t => allowed.has(t));
                } else {
                    // 未分类：只列没有「有效归属作品」的角色（作品已删的不算归属）
                    const known = this.knownCharacters(master);
                    tags = tags.filter(t => !known.has(t));
                }
            }
            // 本地新增（不在母本白名单、提交会被复核拒绝）的标签也显示成 chip，可点掉
            Naming.order.forEach(x => {
                if (x.cat === cat && !Object.prototype.hasOwnProperty.call(options, x.tag) && !tags.includes(x.tag)) {
                    tags.push(x.tag);
                }
            });
            const seq = new Map(tags.map((t, i) => [t, i]));
            tags.sort((a, b) => (Store.countOf(cat, b) - Store.countOf(cat, a))
                || (seq.get(a) - seq.get(b)));
            if (!tags.length) {
                let hint = '没有匹配项';
                if (cat === 'characters') {
                    hint = (Naming.activeWork && Naming.activeWork !== UNCAT)
                        ? '该作品下没有角色（或已被筛选）'
                        : '未分类下没有角色（或已被筛选）';
                }
                content.appendChild(el('div', 'pgw-empty', hint));
                return;
            }

            if (cat === 'works' && this.hasUncategorized()) {
                content.appendChild(this.buildUncatChip());
            }
            tags.slice(0, CHIP_LIMIT).forEach(tag => {
                content.appendChild(cat === 'works' ? this.buildWorkChip(tag) : this.buildChip(cat, tag));
            });
            if (tags.length > CHIP_LIMIT) {
                content.appendChild(el('div', 'pgw-empty', `仅显示前 ${CHIP_LIMIT} 个，输入关键字继续筛`));
            }
        }

        buildChip(cat, tag) {
            const chip = el('button', 'pgw-chip');
            chip.dataset.cat = cat;
            chip.dataset.tag = tag;
            chip.appendChild(el('span', 'pgw-chip-name', tag));
            chip.appendChild(el('span', 'pgw-num', String(Store.countOf(cat, tag))));
            chip.classList.toggle('on', Naming.has(cat, tag));
            return chip;
        }

        // 已删作品（works.options 里没了）的 membership 仍留在母本里，但那不算「已归属」：
        // 其角色应落到未分类。计数只认仍在 works.options 里的作品。
        knownCharacters(master) {
            const works = ((master.works || {}).options) || {};
            const membership = master.membership || {};
            const known = new Set();
            Object.keys(membership).forEach(w => {
                if (!Object.prototype.hasOwnProperty.call(works, w)) return;
                (membership[w] || []).forEach(c => known.add(c));
            });
            return known;
        }

        uncategorizedCharacters() {
            const master = Store.master;
            if (!master) return [];
            const known = this.knownCharacters(master);
            return Object.keys(((master.characters || {}).options) || {}).filter(t => !known.has(t));
        }

        hasUncategorized() {
            return this.uncategorizedCharacters().length > 0;
        }

        buildUncatChip() {
            const chip = el('button', 'pgw-tab pgw-tab-uncat');
            chip.dataset.act = 'work';
            chip.dataset.work = UNCAT;
            chip.classList.toggle('active-page', Naming.activeWork === UNCAT);
            chip.appendChild(el('span', 'pgw-tab-name', '未分类'));
            chip.title = '没有所属作品的角色（仅切换查看，不会进文件名）';
            return chip;
        }

        // 作品条目：点名字=换页（锁定时同时选中），点圆圈=选中
        buildWorkChip(tag) {
            const chip = el('button', 'pgw-tab');
            chip.dataset.act = 'work';
            chip.dataset.work = tag;
            chip.dataset.cat = 'works';
            chip.dataset.tag = tag;
            chip.classList.toggle('on', Naming.has('works', tag));
            chip.classList.toggle('active-page', Naming.activeWork === tag);
            chip.appendChild(el('span', 'pgw-tab-name', tag));
            const circle = el('span', 'pgw-circle', String(Store.countOf('works', tag)));
            circle.classList.toggle('on', Naming.has('works', tag));
            circle.title = '选中该作品';
            chip.appendChild(circle);
            return chip;
        }

        buildPreviewRow() {
            const row = el('div', 'pgw-row');
            row.dataset.row = 'preview';
            const label = el('div', 'pgw-label');
            label.appendChild(el('div', 'pgw-label-title', '预览'));
            const tools = el('div', 'pgw-tools');
            const copy = el('button', 'pgw-tool pgw-tool-label', '复制');
            copy.dataset.act = 'copy';
            copy.title = '复制文件名';
            tools.appendChild(copy);
            const clearAll = el('button', 'pgw-tool pgw-tool-label', '全部清空');
            clearAll.dataset.act = 'clear-all';
            clearAll.title = '清空全部选中';
            tools.appendChild(clearAll);
            const rematch = el('button', 'pgw-tool pgw-tool-label', '重新匹配');
            rematch.dataset.act = 'rematch';
            rematch.title = '按当前作品标签重新匹配并选中';
            tools.appendChild(rematch);
            const bindBtn = el('button', 'pgw-tool pgw-tool-label pgw-bind-btn', '绑定');
            bindBtn.dataset.act = 'bind';
            bindBtn.title = '网页标签绑定：开启后点面板规范名定目标，再点网页标签即可绑定（Esc 退出）';
            tools.appendChild(bindBtn);
            label.appendChild(tools);
            row.appendChild(label);

            const content = el('div', 'pgw-content pgw-preview');
            const name = el('div', 'pgw-name-box', Naming.filename(this.meta) || '');
            name.setAttribute('data-role', 'name');
            if (!Naming.filename(this.meta)) name.classList.add('pgw-name-empty');
            content.appendChild(name);
            content.appendChild(this.buildDragRow());
            row.appendChild(content);
            return row;
        }

        buildDragRow() {
            const box = el('div', 'pgw-drag');
            box.setAttribute('data-role', 'drag');
            const tags = Naming.orderedTags();
            if (!tags.length) {
                box.appendChild(el('div', 'pgw-empty', '选中标签后可拖动调整顺序'));
                return box;
            }
            tags.forEach((tag, idx) => {
                const meta = Naming.order.find(x => x.tag === tag) || { cat: 'other', tag };
                const item = { cat: meta.cat, tag };
                const chip = el('div', 'pgw-drag-item', item.tag);
                chip.dataset.key = Naming.key(item.cat, item.tag);
                chip.dataset.cat = item.cat;
                chip.dataset.tag = item.tag;
                chip.dataset.band = String(bandOf(item.cat, item.tag));
                chip.draggable = true;
                chip.title = '拖动调整顺序，点击移除';
                const dot = el('span', 'pgw-drag-x', '×');
                dot.addEventListener('click', (e) => {
                    e.stopPropagation();
                    Naming.toggle(item.cat, item.tag);
                    this.render();
                });
                chip.appendChild(dot);
                box.appendChild(chip);
                if (idx < tags.length - 1) box.appendChild(el('span', 'pgw-sep', SEP));
            });
            return box;
        }

        // 页码区：默认折叠；页码与文件名一致，从 0 开始。空选/满选都按全量下发。
        renderPages() {
            const box = $('[data-role=pages]', this.root);
            if (!box) return;
            box.hidden = !this.pageOpen;
            const toggle = $('[data-act=pages]', this.root);
            if (toggle) {
                toggle.textContent = this.pageOpen ? '页码 ▴' : '页码 ▾';
                toggle.title = this.pageOpen ? '收起页码选择' : '展开页码选择';
                toggle.classList.toggle('on', this.pageOpen);
            }
            const list = $('[data-role=pages-list]', this.root);
            if (!list) return;
            list.textContent = '';
            const total = this.pageCount();
            if (!total) {
                list.appendChild(el('span', 'pgw-empty', '还没有作品信息'));
                return;
            }
            for (let p = 0; p < total; p++) {
                const b = el('button', 'pgw-page', (this.donePages.has(p) ? '✓' : '') + p);
                b.dataset.act = 'page';
                b.dataset.page = String(p);
                b.classList.toggle('on', this.selectedPages.has(p));
                b.classList.toggle('done', this.donePages.has(p));
                b.title = this.donePages.has(p)
                    ? '页码 ' + p + '：已成功下载，可再次点击选中'
                    : '选中页码 ' + p + '（不选或全选都按全量）';
                list.appendChild(b);
            }
            const hint = $('[data-role=pages-hint]', this.root);
            if (hint) {
                hint.textContent = this.selectedPages.size
                    ? `已选 ${this.selectedPages.size}/${total}`
                    : `未选 = 全部（${total} 页）`;
            }
        }

        // 任务终态：成功页打 ✓（动图固定 p0 也照此显示）；失败页保持原样。
        markDonePages(job) {
            const okStates = new Set(['complete', 'renamed', 'skipped_exists', 'skipped_downloaded']);
            const pages = new Set();
            (job.plan || []).forEach(p => {
                if (okStates.has(p.state)) pages.add(Number(p.page));
            });
            if (job.state === 'done' && !pages.size) {
                const total = this.pageCount();
                for (let p = 0; p < total; p++) pages.add(p);
            }
            pages.forEach(p => {
                if (Number.isInteger(p) && p >= 0) this.donePages.add(p);
            });
            this.renderPages();
        }

        renderCheck() {
            const box = $('[data-role=check]', this.root);
            if (!box) return;
            box.textContent = '';
            const check = this.check;
            if (!check) return;
            (check.errors || []).forEach(err => box.appendChild(el('div', 'pgw-err', err.message)));
            if (check.suggested) {
                const row = el('div', 'pgw-suggest');
                row.appendChild(el('span', '', '建议名：' + check.suggested));
                const btn = el('button', '', '用建议名发送');
                btn.dataset.act = 'usuggest';
                btn.dataset.name = check.suggested;
                row.appendChild(btn);
                box.appendChild(row);
            }
        }

        setStatus(text, tone) {
            const box = $('[data-role=status]', this.root);
            if (!box) return;
            box.textContent = text || '';
            box.className = 'pgw-status' + (tone ? ' ' + tone : '');
        }

        renderJob() {
            const job = this.job;
            if (!job) return;
            const stateLabel = { queued: '排队', running: '下载中', done: '完成', partial: '部分完成', failed: '失败' };
            // 页码进度改在页码区用 ✓ 表示，status 行只留终态与错误，不再拼 p0/p1…
            let text = stateLabel[job.state] || job.state;
            if (job.error) text += '  ' + job.error;
            const tone = job.state === 'failed' ? 'bad'
                : job.state === 'done' ? 'ok'
                : job.state === 'partial' ? 'warn' : '';
            this.setStatus(text, tone);
        }

        setDot(tone, title) {
            this.root.querySelectorAll('[data-role=dot], [data-role=dot-min]').forEach(dot => {
                dot.className = 'pgw-dot ' + (tone || '');
                dot.title = title || '';
            });
        }
    }

    // ===================== 已下载角标 =====================
    let badgeObserver = null;
    let badgeTimer = null;
    let badgeHost = null;

    function scanBadges() {
        document.querySelectorAll('a[href*="/artworks/"]').forEach(a => {
            const id = (a.getAttribute('href') || '').match(/\/artworks\/(\d+)/);
            if (id && !Store.pagesOf(id[1]).length) {
                // 新快照里已无该作品的已下页：撤掉旧快照画的角标，避免留下错误提示
                const old = a.querySelector('.pgw-badge');
                if (old) old.remove();
                return;
            }
            markLink(a);
        });
    }

    function markLink(a) {
        const id = (a.getAttribute('href') || '').match(/\/artworks\/(\d+)/);
        if (!id) return;
        const pages = Store.pagesOf(id[1]);
        if (!pages.length) return;
        const old = a.querySelector('.pgw-badge');
        if (old) {
            // 快照刷新后同步过期样式：原来只在创建时写 stale，缓存先画黄、在线拉到新快照后永不褪色
            old.classList.toggle('stale', Store.storageStale);
            return;
        }
        // 自己写入角标也是一次 childList mutation。先摘观察器再写，写完恢复，
        // 否则观察器会把自己的写入当成页面变化，400ms 后再触发一轮全文档扫描（自激）。
        if (badgeObserver) badgeObserver.disconnect();
        try {
            a.style.position = 'relative';
            const badge = el('span', 'pgw-badge', '已下');
            // 快照过期用黄底提示可能过时（不写 title，用户要求）
            if (Store.storageStale) badge.classList.add('stale');
            a.appendChild(badge);
        } finally {
            if (badgeObserver) badgeObserver.observe(badgeHost, { childList: true, subtree: true });
        }
    }

    function markDownloaded(force) {
        Store.loadStorage(force).then(() => {
            scanBadges();
            if (!badgeObserver) {
                badgeObserver = new MutationObserver(() => {
                    if (badgeTimer) return;
                    badgeTimer = setTimeout(() => {
                        badgeTimer = null;
                        scanBadges();
                    }, 800);
                });
                // 只盯作品链接所在的容器，不盯整个 body。逐个验证候选里确实有作品链接，
                // 避免选到不含链接的 <main> 导致角标永不更新；都不含则退到 body。
                badgeHost = ['#root', 'main', 'article', 'body'].map(s => document.querySelector(s))
                    .find(n => n && n.querySelector('a[href*="/artworks/"]')) || document.body;
                badgeObserver.observe(badgeHost, { childList: true, subtree: true });
            }
        });
    }

    // ===================== 启动 =====================
    const panel = new Panel();

    function artworkId() {
        if (window.__pgwForceWork) return window.__pgwForceWork;
        const m = location.pathname.match(/\/artworks\/(\d+)/);
        return m ? m[1] : null;
    }

    async function bootstrap() {
        // 防御：万一幂等标志被绕过，先清掉旧定时器再建，保证全局只有一个
        if (window.__pgwTicker) clearInterval(window.__pgwTicker);
        panel.mount();
        // 缓存只用于把面板画出来，不代表网关在线。绿灯必须由确认的服务响应点亮：
        // 一开始一律给「待连接」黄灯，确认可达转绿，失败/超时转红——这样关掉服务刷新，
        // 即便 GM_xmlhttpRequest 在移动端既不 onerror 也不 ontimeout，兜底 timer 也会置红。
        const syncing = Store.loadMaster(true, STARTUP_MASTER_TIMEOUT);
        const hadMaster = !!Store.master;
        panel.setDot('warn', hadMaster ? '使用母本缓存，正在验证网关…' : '正在连接网关…');
        panel.render();
        // 用本地母本先把已映射标签的常驻绿圈画出来，不必等网关确认
        panel.refreshMappedPageTags();

        let settled = false;
        const settle = (ok) => {
            if (settled) return;
            settled = true;
            panel.setDot(ok ? 'ok' : 'bad',
                ok ? '网关已连接'
                    : (Store.master ? '网关未连接（使用母本缓存）' : (Store.masterError || '网关未连接')));
            // 启动时连缓存都没有：之前没法自动匹配，等母本到了补一次
            if (!hadMaster && ok && panel.meta) panel.autoMatch();
            // 母本刷新后重画常驻绿圈（映射可能在服务端被别人改过）
            panel.refreshMappedPageTags();
            // 只在确认网关可达后才拉新库存快照；离线时保留缓存角标，不空请求
            if (ok) markDownloaded(true);
            // 重连成功后冲刷离线队列（master 编辑先于 job）
            if (ok) Queue.flush().then(n => {
                if (n) {
                    panel.setStatus('待发送 ' + n + ' 条已提交', 'ok');
                    panel.render();
                }
            });
            panel.render();
        };
        // 兜底：GM 回调不来时也要落定状态灯（比请求超时再多给一点余量）。
        setTimeout(() => settle(false), STARTUP_MASTER_TIMEOUT + 1500);
        Promise.resolve(syncing).then(settle, () => settle(false));

        const id = artworkId();
        if (id) panel.openArtwork(id);
        // 先用 GM 缓存把角标画出来（不请求），新快照等网关确认可达再拉
        Store.restoreStorage();
        scanBadges();
        panel.setStatus('选中标签后「发送到网关」，下载与动图转码都在 PC 上完成', '');

        let lastHref = location.href;
        let lastId = id;
        window.__pgwTicker = setInterval(() => {
            if (location.href === lastHref) return;
            lastHref = location.href;
            const now = artworkId();
            if (now && now !== lastId) {
                lastId = now;
                setTimeout(() => panel.openArtwork(now), 600);
            }
        }, 1000);
    }

    const CSS = `
    .pgw{position:fixed;z-index:2147483000;background:rgba(30,30,30,.96);color:#eee;
        border:1px solid rgba(255,255,255,.16);border-radius:8px;
        font:12px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;
        box-shadow:0 10px 30px rgba(0,0,0,.5);display:flex;flex-direction:column;overflow:hidden}
    .pgw,.pgw *{box-sizing:border-box}
    .pgw-resize{position:absolute;z-index:5}
    .pgw-resize-r{top:26px;right:0;bottom:8px;width:6px;cursor:ew-resize}
    .pgw-resize-b{left:0;right:8px;bottom:0;height:6px;cursor:ns-resize}
    .pgw-resize-br{right:0;bottom:0;width:12px;height:12px;cursor:nwse-resize;
        background:linear-gradient(135deg,transparent 50%,rgba(255,255,255,.25) 50%)}
    .pgw-head{padding:5px 7px;background:rgba(255,255,255,.05);
        border-bottom:1px solid rgba(255,255,255,.1);cursor:move}
    .pgw-head-full,.pgw-head-min{display:flex;align-items:center;gap:5px;width:100%;min-width:0}
    .pgw-head-min{display:none}
    .pgw.collapsed .pgw-head-full{display:none}
    .pgw.collapsed .pgw-head-min{display:flex}
    .pgw-title{font-weight:600;font-size:12px;color:#eee;white-space:nowrap}
    .pgw-dot{width:7px;height:7px;border-radius:50%;background:#777;flex:0 0 auto}
    .pgw-dot.ok{background:#4caf50}.pgw-dot.bad{background:#e05252}
    .pgw-dot.warn{background:#e0a92e}
    .pgw-workid{color:#8ab4dc;font-size:11px}
    .pgw-sync{color:#8a8a8a;font-size:10px;white-space:nowrap;overflow:hidden;
        text-overflow:ellipsis;max-width:132px}
    .pgw-min-name{flex:1 1 auto;min-width:0;overflow-x:auto;white-space:nowrap;
        color:#cfd8e3;font-size:11px;scrollbar-width:none}
    .pgw-min-name::-webkit-scrollbar{display:none}
    .pgw-min-send{flex:0 0 auto}
    .pgw-min-sync{flex:0 0 auto;color:#8a8a8a;font-size:10px;white-space:nowrap}
    .pgw-spacer{flex:1}
    .pgw-hbtn{background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.14);color:#bbb;
        border-radius:4px;font-size:11px;padding:2px 5px;cursor:pointer;line-height:1.4;white-space:nowrap}
    .pgw-hbtn:hover{color:#fff;border-color:rgba(255,255,255,.3)}
    .pgw-hbtn.on{background:rgba(74,158,255,.3);border-color:rgba(74,158,255,.6);color:#dceeff}
    .pgw-body{display:flex;flex-direction:column;gap:5px;padding:6px;overflow-y:auto;overflow-x:hidden;
        max-height:calc(100vh - 40px)}
    .pgw.collapsed .pgw-body{display:none}
    .pgw-meta{color:#9a9a9a;font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;padding:0 2px}
    .pgw-search-box{display:flex;align-items:center;gap:3px}
    .pgw-search{flex:1;min-width:0;background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.12);
        border-radius:4px;color:#eee;padding:3px 6px;font-size:11px;outline:none}
    .pgw-search:focus{border-color:rgba(74,158,255,.6)}
    .pgw-search-clear{flex:none;width:20px;height:20px;padding:0;line-height:18px;text-align:center;
        background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.12);border-radius:4px;
        color:#bbb;font-size:14px;cursor:pointer}
    .pgw-search-clear:hover{color:#fff;border-color:rgba(255,255,255,.3)}
    .pgw-rows{border:1px solid rgba(255,255,255,.12);border-radius:6px;overflow:hidden}
    .pgw-row{display:flex;border-top:1px solid rgba(255,255,255,.1);min-height:0}
    .pgw-row:first-child{border-top:0}
    .pgw-splitter{position:relative;height:6px;background:rgba(0,0,0,.12);
        border-top:1px solid rgba(255,255,255,.1);border-bottom:1px solid rgba(255,255,255,.1);
        cursor:ns-resize;flex:0 0 auto}
    .pgw-splitter::after{content:'';position:absolute;left:50%;top:2px;width:26px;height:2px;
        margin-left:-13px;border-radius:1px;background:rgba(255,255,255,.18)}
    .pgw-splitter:hover{background:rgba(74,158,255,.22)}
    .pgw-splitter:hover::after{background:rgba(140,200,255,.9)}
    .pgw-label{width:56px;flex:0 0 56px;padding:5px 3px;display:flex;flex-direction:column;align-items:center;gap:4px;
        background:rgba(0,0,0,.18);border-right:1px solid rgba(255,255,255,.1)}
    .pgw-label-title{font-size:11px;color:#ccc;font-weight:600;letter-spacing:.5px;white-space:nowrap}
    .pgw-label-count{margin-left:3px;color:#7ed37e;font-weight:400}
    .pgw-tools{display:flex;flex-direction:column;gap:4px}
    .pgw-tool{width:21px;height:21px;border-radius:50%;border:1px solid rgba(74,158,255,.55);
        background:rgba(74,158,255,.14);color:#9fcdf5;font-size:11px;line-height:1;cursor:pointer;padding:0}
    .pgw-tool:hover{background:rgba(74,158,255,.3)}
    .pgw-tool.on{background:rgba(230,170,50,.28);border-color:rgba(230,170,50,.65);color:#ffd48a}
    .pgw-tool-wide{width:40px;height:20px;border-radius:4px;font-size:10px}
    .pgw-tool-label{width:48px;height:20px;border-radius:4px;font-size:10px;padding:0 1px;white-space:nowrap}
    .pgw-bind-btn.on{background:rgba(120,200,255,.32);border-color:rgba(140,210,255,.85);color:#eaf6ff}
    .pgw-chip.mapping-target,.pgw-tab.mapping-target{outline:2px solid #e0a92e;outline-offset:1px}
    /* Pixiv 自己的 a 规则可能带 outline:none!important；提高权重并用 box-shadow 兜底 */
    html body a.pgw-tag-mappable{outline:2px dashed rgba(120,200,255,.95)!important;outline-offset:2px;
        box-shadow:0 0 0 1px rgba(120,200,255,.55)!important;cursor:crosshair!important}
    html body a.pgw-tag-mapped{outline:2px solid rgba(126,211,126,.95)!important;outline-offset:2px;
        box-shadow:0 0 0 1px rgba(126,211,126,.6)!important}
    .pgw-tool-text{font-size:10px;font-weight:600}
    .pgw-add-box{display:inline-flex;align-items:center;gap:3px}
    .pgw-add-btn{font-size:13px;line-height:1;padding:0}
    .pgw-add-input{width:104px;height:23px;padding:0 5px;border-radius:4px;
        border:1px solid rgba(74,158,255,.55);background:rgba(0,0,0,.3);color:#eee;font-size:11px;outline:none}
    .pgw-add-input:focus{border-color:rgba(140,200,255,.9)}
    .pgw-content{flex:1;padding:5px;display:flex;flex-wrap:wrap;gap:4px;align-content:flex-start;
        min-width:0;min-height:0;overflow-y:auto;overflow-x:hidden}
    .pgw-chip,.pgw-tab{display:inline-flex;align-items:center;gap:4px;height:23px;padding:0 5px 0 7px;
        border-radius:4px;border:1px solid rgba(255,255,255,.14);background:rgba(255,255,255,.07);
        color:#ddd;font-size:11px;cursor:pointer;max-width:100%;white-space:nowrap;overflow:hidden}
    .pgw-chip:hover,.pgw-tab:hover{border-color:rgba(255,255,255,.3);background:rgba(255,255,255,.11)}
    .pgw-chip-name,.pgw-tab-name{overflow:hidden;text-overflow:ellipsis;flex:1;min-width:0;text-align:left}
    .pgw-chip.on,.pgw-tab.on{background:rgba(45,125,45,.55);border-color:rgba(120,220,120,.55);color:#f0fff0}
    .pgw-num{flex:0 0 auto;min-width:15px;height:15px;line-height:15px;text-align:center;border-radius:8px;
        background:rgba(255,255,255,.12);color:#c8c8c8;font-size:10px;padding:0 3px}
    .pgw-chip.on .pgw-num{background:rgba(255,255,255,.2);color:#fff}
    .pgw-tab{padding-right:3px}
    .pgw-circle{flex:0 0 auto;min-width:17px;height:17px;line-height:15px;text-align:center;
        border-radius:9px;border:1px solid rgba(255,255,255,.35);background:rgba(0,0,0,.25);
        color:#cfcfcf;font-size:10px;cursor:pointer;margin-left:2px;padding:0 4px}
    .pgw-circle:hover{border-color:#9cd2ff;color:#fff}
    .pgw-circle.on{background:rgba(45,125,45,.9);border-color:rgba(160,240,160,.8);color:#fff}
    .pgw-tab.active-page{box-shadow:inset 0 0 0 1px rgba(74,158,255,.75)}
    .pgw-tab-uncat{border-style:dashed;color:#c8c8c8}
    .pgw-tagmenu{position:fixed;z-index:2147483640;min-width:132px;
        background:rgba(35,35,38,.98);border:1px solid rgba(255,255,255,.22);border-radius:6px;
        box-shadow:0 8px 24px rgba(0,0,0,.55);padding:5px;display:flex;flex-direction:column;gap:4px}
    .pgw-tagmenu-title{color:#9fcdf5;font-size:11px;padding:0 3px 3px;
        border-bottom:1px solid rgba(255,255,255,.1);max-width:240px;
        overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .pgw-tagmenu-btn{background:rgba(255,255,255,.08);border:1px solid rgba(255,255,255,.16);
        color:#ddd;border-radius:4px;padding:4px 8px;cursor:pointer;font-size:11px;text-align:left}
    .pgw-tagmenu-btn:hover{border-color:rgba(255,255,255,.38);background:rgba(255,255,255,.14)}
    .pgw-tagmenu-btn.danger{color:#ffb2b2;border-color:rgba(255,120,120,.32)}
    .pgw-tagmenu-btn.danger:hover{background:rgba(255,80,80,.2)}
    .pgw-tagmenu-input{width:100%;height:23px;padding:0 5px;border-radius:4px;
        border:1px solid rgba(74,158,255,.55);background:rgba(0,0,0,.3);color:#eee;font-size:11px;outline:none}
    .pgw-tagmenu-hint{color:#9a9a9a;font-size:10px;padding:0 3px}
    .pgw-empty{color:#777;font-size:11px;padding:2px}
    .pgw-scope{flex:0 0 100%;color:#7f9db8;font-size:10px;padding:0 1px 1px}
    .pgw-preview{flex-direction:column;flex-wrap:nowrap;align-items:stretch;gap:4px;overflow-y:auto;overflow-x:hidden}
    .pgw-name-box{flex:0 0 auto;width:100%;max-height:58px;overflow-y:auto;overflow-x:hidden;
        background:rgba(0,0,0,.25);border:1px solid rgba(255,255,255,.12);border-radius:4px;
        color:#9fe0a0;font-family:ui-monospace,Consolas,monospace;font-size:11px;padding:3px 5px;min-height:22px;
        white-space:pre-wrap;word-break:keep-all;overflow-wrap:anywhere;user-select:text;cursor:text}
    .pgw-name-empty{color:#777}
    .pgw-drag{flex:0 0 auto;display:flex;flex-wrap:wrap;gap:2px;align-items:center;min-height:20px}
    .pgw-drag-item{display:inline-flex;align-items:center;gap:2px;height:21px;padding:0 2px 0 6px;
        border-radius:4px;border:1px solid rgba(120,200,255,.35);background:rgba(74,158,255,.14);
        color:#cfe6ff;font-size:11px;cursor:grab;user-select:none;max-width:100%;
        overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .pgw-drag-item.dragging{opacity:.4}
    .pgw-drag-x{cursor:pointer;color:#8fb6d8;padding:0 1px;font-size:11px}
    .pgw-drag-x:hover{color:#fff}
    .pgw-sep{color:#666}
    .pgw-actions{display:flex;gap:5px}
    .pgw-actions button{flex:1 1 0;min-width:0;height:28px;background:rgba(255,255,255,.08);
        border:1px solid rgba(255,255,255,.16);color:#ddd;border-radius:5px;padding:0 4px;
        cursor:pointer;font-size:12px;white-space:nowrap}
    .pgw-actions button:hover{border-color:rgba(255,255,255,.32)}
    .pgw-actions button.on{background:rgba(74,158,255,.3);border-color:rgba(74,158,255,.6);color:#dceeff}
    .pgw-actions .pgw-primary{background:rgba(74,158,255,.28);
        border-color:rgba(74,158,255,.55);color:#e6f2ff}
    .pgw-pages[hidden]{display:none}
    .pgw-pages{border:1px solid rgba(255,255,255,.12);border-radius:5px;padding:5px;
        display:flex;flex-direction:column;gap:5px;background:rgba(0,0,0,.16)}
    .pgw-pages-bar{display:flex;align-items:center;gap:5px}
    .pgw-pages-bar button{flex:0 0 auto;height:22px;min-width:48px;padding:0 6px;border-radius:4px;
        border:1px solid rgba(255,255,255,.18);background:rgba(255,255,255,.07);color:#ddd;
        cursor:pointer;font-size:11px}
    .pgw-pages-bar button:hover{border-color:rgba(255,255,255,.34)}
    .pgw-pages-hint{flex:1;text-align:right;color:#888;font-size:10px;white-space:nowrap}
    .pgw-pages-list{display:flex;flex-wrap:wrap;gap:4px}
    .pgw-page{width:30px;height:22px;padding:0 2px;border-radius:4px;
        border:1px solid rgba(255,255,255,.18);background:rgba(255,255,255,.07);color:#ddd;
        cursor:pointer;font-size:11px;text-align:center}
    .pgw-page:hover{border-color:rgba(255,255,255,.36)}
    .pgw-page.on{background:rgba(230,170,50,.28);border-color:rgba(230,170,50,.7);color:#ffd48a}
    .pgw-page.done{background:rgba(45,125,45,.6);border-color:rgba(120,220,120,.7);color:#f0fff0}
    .pgw-page.done.on{box-shadow:inset 0 0 0 1px rgba(255,212,138,.85)}
    .pgw-status{font-size:11px;color:#bbb;min-height:16px;padding:0 2px}
    .pgw-status.ok{color:#7ed37e}.pgw-status.bad{color:#ff8080}.pgw-status.warn{color:#ffd48a}
    .pgw-err{color:#ff9a9a;font-size:11px}
    .pgw-suggest{display:flex;gap:6px;align-items:center;flex-wrap:wrap;font-size:11px;color:#ddd}
    .pgw-suggest button{background:rgba(74,158,255,.25);border:1px solid rgba(74,158,255,.5);color:#cfe6ff;
        border-radius:4px;padding:2px 6px;cursor:pointer;font-size:11px}
    .pgw-settings[hidden]{display:none}
    .pgw-settings{border-top:1px solid rgba(255,255,255,.1);padding-top:5px;display:flex;flex-direction:column;gap:4px}
    .pgw-settings label{display:flex;gap:6px;align-items:center;font-size:11px;color:#aaa}
    .pgw-checkline{justify-content:flex-start;gap:4px!important}
    .pgw-checkline input{flex:0 0 auto!important;width:12px;height:12px}
    .pgw-settings input,.pgw-settings select{flex:1;background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.12);
        border-radius:4px;color:#eee;padding:3px 5px;font-size:11px;outline:none}
    .pgw-settings button{align-self:flex-end;background:rgba(74,158,255,.22);border:1px solid rgba(74,158,255,.5);
        color:#cfe6ff;border-radius:4px;padding:3px 10px;cursor:pointer;font-size:11px}
    .pgw-badge{position:absolute;top:2px;left:2px;background:rgba(45,125,45,.92);color:#fff;font-size:10px;
        padding:0 4px;border-radius:3px;pointer-events:none;line-height:15px}
    .pgw-badge.stale{background:rgba(176,124,24,.94)}
    .pgw-content::-webkit-scrollbar,.pgw-preview::-webkit-scrollbar,.pgw-body::-webkit-scrollbar,
    .pgw-name-box::-webkit-scrollbar{width:8px;height:0}
    .pgw-content::-webkit-scrollbar-track,.pgw-preview::-webkit-scrollbar-track,
    .pgw-body::-webkit-scrollbar-track,.pgw-name-box::-webkit-scrollbar-track{background:transparent}
    .pgw-content::-webkit-scrollbar-thumb,.pgw-preview::-webkit-scrollbar-thumb,
    .pgw-body::-webkit-scrollbar-thumb,.pgw-name-box::-webkit-scrollbar-thumb{background:rgba(255,255,255,.16);border-radius:4px}
    .pgw-content::-webkit-scrollbar-thumb:hover,.pgw-preview::-webkit-scrollbar-thumb:hover,
    .pgw-body::-webkit-scrollbar-thumb:hover{background:rgba(255,255,255,.28)}
    `;

    // 控制台调试用：__pgw.Store.master / __pgw.Naming.filename(m) / __pgw.API.cfg
    window.__pgw = { API, Store, Naming, panel, fetchMeta };

    if (document.body) bootstrap();
    else window.addEventListener('DOMContentLoaded', bootstrap, { once: true });
})();
