// ==UserScript==
// @name         Pixiv Gateway 面板（命名 + 发送下载）
// @namespace    pixiv-gateway
// @version      0.1.0
// @description  合并旧的两个脚本：面板里选规范 tag 生成文件名，下载交给本机 PixivGateway（aria2 + ffmpeg），脚本自己不再下载
// @author       Karas
// @match        https://www.pixiv.net/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addStyle
// @connect      127.0.0.1
// @connect      localhost
// ==/UserScript==

/**
 * 与旧脚本的差别
 *   1. 白名单数据（DEFAULT_DATA）不再内嵌，启动时从 GET /api/master 取，版本变了自动重取；
 *   2. 下载按钮不再 GM_download / 浏览器保存，改成 POST /api/jobs，由网关用 aria2 下、ffmpeg 转动图；
 *   3. 作者/标签/页数/类型直接读作品页的 ajax（同源带 cookie），不再从 DOM 里猜。
 *
 * 局域网访问：把下面的 API.base 改成 PC 的局域网地址，并在 @connect 里加一行该 IP。
 */

(function () {
    'use strict';

    // ===================== 配置 =====================
    const API_DEFAULTS = {
        base: 'http://127.0.0.1:8644',
        token: '',
        library: '',          // 空 = 用网关的 default_library
        ugoiraFormat: 'apng', // apng | gif（网关只接受这两种）
    };
    const UI_DEFAULTS = {
        left: 20,
        top: 80,
        width: 400,
        height: 460,
        collapsed: false,
    };
    const TIER_LIMIT = 150;       // 每个分类最多渲染多少个 chip
    const POLL_INTERVAL = 1500;
    const STORAGE_TTL = 10 * 60 * 1000;

    const SEP = ',';
    const ILLEGAL = /[\\/:*?"<>|]/g;

    // ===================== 小工具 =====================
    const $ = (sel, root = document) => root.querySelector(sel);
    const el = (tag, cls, text) => {
        const n = document.createElement(tag);
        if (cls) n.className = cls;
        if (text !== undefined) n.textContent = text;
        return n;
    };
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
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

    // ===================== 网关客户端 =====================
    const API = {
        cfg: Object.assign({}, API_DEFAULTS, loadJson('pgw_api', {})),

        save(patch) {
            Object.assign(this.cfg, patch || {});
            saveJson('pgw_api', this.cfg);
        },

        request(method, path, body) {
            const url = this.cfg.base.replace(/\/+$/, '') + path;
            return new Promise((resolve) => {
                GM_xmlhttpRequest({
                    method,
                    url,
                    headers: Object.assign(
                        { 'Content-Type': 'application/json' },
                        this.cfg.token ? { 'X-Token': this.cfg.token } : {}
                    ),
                    data: body === undefined ? undefined : JSON.stringify(body),
                    timeout: 20000,
                    onload: (r) => {
                        let data = null;
                        try { data = JSON.parse(r.responseText || 'null'); } catch (e) { data = null; }
                        resolve({
                            ok: r.status >= 200 && r.status < 300,
                            status: r.status,
                            data,
                            version: header(r.responseHeaders, 'x-master-version'),
                            pending: header(r.responseHeaders, 'x-inbox-pending'),
                        });
                    },
                    onerror: () => resolve({ ok: false, status: 0, data: null, error: '连接网关失败' }),
                    ontimeout: () => resolve({ ok: false, status: 0, data: null, error: '网关超时' }),
                });
            });
        },

        get(path) { return this.request('GET', path); },
        post(path, body) { return this.request('POST', path, body); },
    };

    function header(raw, name) {
        if (!raw) return '';
        const m = String(raw).match(new RegExp('^' + name + ':\\s*(.+)$', 'mi'));
        return m ? m[1].trim() : '';
    }

    // ===================== 母本 / 已下载清单缓存 =====================
    const Store = {
        master: null,       // {other,works,characters,membership,tagMap,appends}
        masterVersion: '',
        masterError: '',
        pendingInbox: 0,
        storage: null,      // {asOf, works:{id:[pages]}}
        storageAt: 0,

        async loadMaster(force) {
            const cached = loadJson('pgw_master', null);
            if (!force && cached && cached.data) {
                this.master = cached.data;
                this.masterVersion = cached.version || '';
            }
            const res = await API.get('/api/master');
            if (!res.ok || !res.data) {
                this.masterError = res.error || ('HTTP ' + res.status);
                return false;
            }
            this.master = res.data;
            this.masterVersion = res.version || '';
            this.pendingInbox = Number(res.pending || 0);
            this.masterError = '';
            saveJson('pgw_master', { at: Date.now(), data: res.data, version: this.masterVersion });
            return true;
        },

        async loadStorage(force) {
            if (!force && this.storage && Date.now() - this.storageAt < STORAGE_TTL) return this.storage;
            const res = await API.get('/api/storage');
            if (res.ok && res.data) {
                this.storage = res.data;
                this.storageAt = Date.now();
            }
            return this.storage;
        },

        pagesOf(workId) {
            return (this.storage && this.storage.works && this.storage.works[workId]) || [];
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
            } catch (e) { /* 拿不到就按 jpg，网关会按实际扩展名落盘同名 */ }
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

    // ===================== 命名 =====================
    const Naming = {
        selections: { works: new Set(), characters: new Set(), other: new Set() },

        reset() {
            this.selections = { works: new Set(), characters: new Set(), other: new Set() };
        },

        toggle(cat, tag) {
            const set = this.selections[cat];
            if (!set) return;
            set.has(tag) ? set.delete(tag) : set.add(tag);
        },

        // 选中项按母本 options 的顺序排列（作品→角色→其他），再补 appends 联动
        orderedTags() {
            const master = Store.master;
            if (!master) return [];
            const out = [];
            ['works', 'characters', 'other'].forEach(cat => {
                const options = ((master[cat] || {}).options) || {};
                Object.keys(options).forEach(tag => {
                    if (this.selections[cat].has(tag)) out.push(tag);
                });
            });
            return this.applyAppends(out, master);
        },

        applyAppends(tags, master) {
            const appends = master.appends || {};
            let out = tags.slice();
            Object.keys(appends).forEach(key => {
                const vals = (appends[key] || []).filter(Boolean);
                if (!out.includes(key)) return;
                const block = vals.filter(v => v !== key);
                if (block.every(v => out.includes(v)) && block.every(v => out.indexOf(v) < out.indexOf(key))) return;
                const group = new Set(block.concat([key]));
                const keep = out.filter(t => !group.has(t));
                const first = out.findIndex(t => group.has(t));
                const pos = keep.length === 0 ? 0
                    : Math.max(0, out.slice(0, first).filter(t => !group.has(t)).length);
                out = keep.slice(0, pos).concat(block, [key], keep.slice(pos));
            });
            return out;
        },

        filename(meta, extOverride) {
            if (!meta) return '';
            const tags = this.orderedTags();
            const ext = extOverride || (meta.type === 'ugoira'
                ? (API.cfg.ugoiraFormat === 'gif' ? 'gif' : 'png')
                : meta.ext);
            const tail = meta.type === 'ugoira'
                ? `${meta.workId}_ugoira.${ext}`
                : `${meta.workId}_p0.${ext}`;
            // 作者名缺失时连作者ID一起省掉：只留 authorId 会被按位置解析当成作者名
            const authorName = sanitizeSegment(meta.authorName);
            const authorPart = authorName ? [meta.authorId, authorName] : [];
            const parts = tags.concat(authorPart, [tail]).filter(p => p !== '');
            return parts.join(SEP);
        },

        // 网页标签 → tagMap → 白名单里的规范名
        autoSelect(meta) {
            const master = Store.master;
            if (!master) return [];
            const map = master.tagMap || {};
            const hits = [];
            const candidates = new Set();
            meta.tags.forEach(tag => {
                candidates.add(tag);
                const cleaned = cleanTag(tag);
                if (cleaned && cleaned !== tag) candidates.add(cleaned);
            });
            candidates.forEach(tag => {
                ['works', 'characters', 'other'].forEach(cat => {
                    const target = (map[cat] || {})[tag];
                    if (!target) return;
                    const options = (master[cat] || {}).options || {};
                    if (Object.prototype.hasOwnProperty.call(options, target)
                        && !this.selections[cat].has(target)) {
                        this.selections[cat].add(target);
                        hits.push(cat + ':' + target);
                    }
                });
            });
            this.ensureAppends();
            return hits;
        },

        // 选中的 tag 若带 appends 联动，把缺的补进选择，避免提交时才被拒
        ensureAppends() {
            const master = Store.master;
            if (!master) return;
            const appends = master.appends || {};
            const has = (tag) => ['works', 'characters', 'other']
                .some(cat => this.selections[cat].has(tag));
            Object.keys(appends).forEach(key => {
                if (!has(key)) return;
                (appends[key] || []).forEach(value => {
                    if (!value || value === key) return;
                    ['works', 'characters', 'other'].forEach(cat => {
                        const options = (master[cat] || {}).options || {};
                        if (Object.prototype.hasOwnProperty.call(options, value)) {
                            this.selections[cat].add(value);
                        }
                    });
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
            this.tab = 'works';
            this.search = '';
            this.status = '';
            this.check = null;     // 422 回执
            this.busy = false;
            this.ui = Object.assign({}, UI_DEFAULTS, loadJson('pgw_ui', {}));
            this.appends = [];
        }

        mount() {
            if ($('#pgw-panel')) return;
            GM_addStyle(CSS);
            this.root = el('div', 'pgw');
            this.root.id = 'pgw-panel';
            this.root.innerHTML = `
                <div class="pgw-head">
                    <span class="pgw-title">Pixiv Gateway</span>
                    <span class="pgw-dot" data-role="dot" title="网关状态"></span>
                    <span class="pgw-work" data-role="work"></span>
                    <span class="pgw-spacer"></span>
                    <button class="pgw-ico" data-act="settings" title="设置">⚙</button>
                    <button class="pgw-ico" data-act="collapse" title="收起">─</button>
                    <button class="pgw-ico" data-act="close" title="关闭">×</button>
                </div>
                <div class="pgw-body">
                    <div class="pgw-meta" data-role="meta">等待作品信息…</div>
                    <div class="pgw-tabs">
                        <button data-tab="works" class="on">作品</button>
                        <button data-tab="characters">角色</button>
                        <button data-tab="other">其他</button>
                        <span class="pgw-count" data-role="count"></span>
                    </div>
                    <input class="pgw-search" data-role="search" placeholder="筛选 tag…" />
                    <div class="pgw-chips" data-role="chips"></div>
                    <div class="pgw-preview">
                        <div class="pgw-name" data-role="name"></div>
                        <div class="pgw-tagline" data-role="tagline"></div>
                    </div>
                    <div class="pgw-status" data-role="status"></div>
                    <div class="pgw-check" data-role="check"></div>
                    <div class="pgw-actions">
                        <button class="pgw-primary" data-act="send">发送到网关</button>
                        <button data-act="copy">复制文件名</button>
                        <button data-act="clear">清空</button>
                    </div>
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
                        <button data-act="save">保存</button>
                    </div>
                </div>`;
            document.body.appendChild(this.root);
            this.applyLayout();
            this.bind();
            this.syncSettings();
        }

        applyLayout() {
            const ui = this.ui;
            this.root.style.left = ui.left + 'px';
            this.root.style.top = ui.top + 'px';
            this.root.style.width = clamp(ui.width, 320, 720) + 'px';
            this.root.classList.toggle('collapsed', !!ui.collapsed);
            const body = $('.pgw-body', this.root);
            if (body) body.style.maxHeight = ui.collapsed ? '0px' : clamp(ui.height, 300, 900) + 'px';
        }

        bind() {
            this.root.addEventListener('click', (e) => {
                const btn = e.target.closest('[data-act]');
                if (btn) return this.action(btn.dataset.act);
                const tab = e.target.closest('[data-tab]');
                if (tab) {
                    this.tab = tab.dataset.tab;
                    this.root.querySelectorAll('.pgw-tabs button').forEach(b => {
                        b.classList.toggle('on', b.dataset.tab === this.tab);
                    });
                    this.renderChips();
                }
            });

            const search = $('[data-role=search]', this.root);
            search.addEventListener('input', () => {
                this.search = search.value.trim().toLowerCase();
                this.renderChips();
            });

            const chips = $('[data-role=chips]', this.root);
            chips.addEventListener('click', (e) => {
                const chip = e.target.closest('.pgw-chip');
                if (!chip) return;
                Naming.toggle(chip.dataset.cat, chip.dataset.tag);
                this.render();
            });

            $('[data-role=check]', this.root).addEventListener('click', (e) => {
                const b = e.target.closest('[data-act]');
                if (b && b.dataset.act === 'usuggest') {
                    this.send(b.dataset.name);
                }
            });

            this.makeDraggable();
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
                this.ui.left = clamp(drag.left + e.clientX - drag.x, 0, window.innerWidth - 120);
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

        // ---------- 数据入口 ----------
        async openArtwork(workId) {
            this.meta = null;
            this.job = null;
            this.jobId = null;
            this.check = null;
            this.stopPoll();
            Naming.reset();
            this.render();

            const ok = await Store.loadMaster();
            this.setDot(ok ? 'ok' : 'bad', ok ? '网关已连接' : (Store.masterError || '网关未连接'));

            try {
                this.meta = await fetchMeta(workId);
            } catch (e) {
                this.meta = null;
                this.setStatus('读取作品信息失败：' + e.message, 'bad');
                this.render();
                return;
            }

            const hits = Naming.autoSelect(this.meta);
            if (hits.length) this.setStatus('按映射预选 ' + hits.length + ' 项', 'ok');
            this.render();
            markDownloaded();
        }

        // ---------- 渲染 ----------
        render() {
            if (!this.root) return;
            const meta = this.meta;
            const master = Store.master;

            $('[data-role=work]', this.root).textContent = meta ? '#' + meta.workId : '';
            const metaBox = $('[data-role=meta]', this.root);
            if (!meta) {
                metaBox.textContent = '不在作品页';
            } else {
                const pages = Store.pagesOf(meta.workId);
                const kind = meta.type === 'ugoira' ? '动图' : `${meta.pageCount} 页`;
                metaBox.textContent = `${meta.authorName}（${meta.authorId}）· ${kind}`
                    + (pages.length ? ` · 已下载 ${pages.length}p` : '');
            }

            if (!master) {
                metaBox.textContent += Store.masterError ? ` · 网关：${Store.masterError}` : ' · 等待母本…';
            }

            const name = meta ? Naming.filename(meta) : '';
            $('[data-role=name]', this.root).textContent = name || '（未选 tag，将只用作者+作品ID）';

            const tagline = ['works', 'characters', 'other']
                .map(cat => `${CAT_LABEL[cat]} ${Naming.selections[cat].size}`)
                .join(' · ');
            $('[data-role=tagline]', this.root).textContent = tagline;

            this.renderChips();
            this.renderCheck();
        }

        renderChips() {
            const box = $('[data-role=chips]', this.root);
            if (!box) return;
            const master = Store.master;
            box.textContent = '';
            if (!master) {
                box.appendChild(el('div', 'pgw-empty', '母本未加载：检查网关是否启动'));
                return;
            }
            const options = (master[this.tab] || {}).options || {};
            let keys = Object.keys(options);

            if (this.tab === 'characters') {
                const works = [...Naming.selections.works];
                if (works.length) {
                    const byWork = new Set();
                    const membership = master.membership || {};
                    works.forEach(w => (membership[w] || []).forEach(c => byWork.add(c)));
                    const known = new Set();
                    Object.values(membership).forEach(list => (list || []).forEach(c => known.add(c)));
                    keys = keys.filter(c => byWork.has(c) || !known.has(c));
                }
            }

            if (this.search) {
                keys = keys.filter(k => k.toLowerCase().includes(this.search));
            }

            $('[data-role=count]', this.root).textContent = `${keys.length} / ${Object.keys(options).length}`;
            if (!keys.length) {
                box.appendChild(el('div', 'pgw-empty', '没有匹配项'));
                return;
            }

            keys.slice(0, TIER_LIMIT).forEach(tag => {
                const chip = el('button', 'pgw-chip', tag);
                chip.dataset.cat = this.tab;
                chip.dataset.tag = tag;
                if (Naming.selections[this.tab].has(tag)) chip.classList.add('on');
                box.appendChild(chip);
            });
            if (keys.length > TIER_LIMIT) {
                box.appendChild(el('div', 'pgw-empty', `仅显示前 ${TIER_LIMIT} 个，输入关键字继续筛`));
            }
        }

        renderCheck() {
            const box = $('[data-role=check]', this.root);
            box.textContent = '';
            const check = this.check;
            if (!check) return;
            if (check.errors && check.errors.length) {
                check.errors.forEach(err => box.appendChild(el('div', 'pgw-err', err.message)));
            }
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

        setDot(tone, title) {
            const dot = $('[data-role=dot]', this.root);
            if (!dot) return;
            dot.className = 'pgw-dot ' + (tone || '');
            dot.title = title || '';
        }

        // ---------- 动作 ----------
        action(act) {
            switch (act) {
                case 'close':
                    this.root.style.display = 'none';
                    return;
                case 'collapse':
                    this.ui.collapsed = !this.ui.collapsed;
                    saveJson('pgw_ui', this.ui);
                    this.applyLayout();
                    return;
                case 'settings': {
                    const box = $('[data-role=settings]', this.root);
                    box.hidden = !box.hidden;
                    return;
                }
                case 'save': {
                    const patch = {};
                    this.root.querySelectorAll('[data-set]').forEach(input => {
                        patch[input.dataset.set] = input.value.trim();
                    });
                    API.save(patch);
                    this.syncSettings();
                    Store.loadMaster(true).then(ok => {
                        this.setDot(ok ? 'ok' : 'bad', ok ? '网关已连接' : Store.masterError);
                        this.render();
                    });
                    this.setStatus('设置已保存', 'ok');
                    return;
                }
                case 'clear':
                    Naming.reset();
                    this.check = null;
                    this.render();
                    return;
                case 'copy':
                    this.copyName();
                    return;
                case 'send':
                    this.send();
                    return;
                default:
                    return;
            }
        }

        syncSettings() {
            const map = { base: API.cfg.base, token: API.cfg.token, library: API.cfg.library, ugoiraFormat: API.cfg.ugoiraFormat };
            this.root.querySelectorAll('[data-set]').forEach(input => {
                input.value = map[input.dataset.set] || '';
            });
        }

        copyName() {
            const name = Naming.filename(this.meta);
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

        async send(overrideName) {
            if (this.busy) return;
            if (!this.meta) {
                this.setStatus('还没有作品信息，先打开一个作品页', 'bad');
                return;
            }
            const filename = overrideName || Naming.filename(this.meta);
            const payload = {
                workId: this.meta.workId,
                filename,
                pages: 'all',
            };
            if (API.cfg.library) payload.library = API.cfg.library;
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
            if (res.status === 422 && res.data && res.data.error) {
                this.check = res.data.error.check || { errors: [{ message: res.data.error.message }] };
                this.setStatus('文件名未通过复核，未下载', 'bad');
                this.renderCheck();
                return;
            }
            this.setStatus('提交失败：' + ((res.data && res.data.error && res.data.error.message) || res.error || ('HTTP ' + res.status)), 'bad');
        }

        startPoll() {
            this.stopPoll();
            const tick = async () => {
                if (!this.jobId) return;
                const res = await API.get('/api/jobs/' + this.jobId);
                if (res.ok && res.data && res.data.job) {
                    this.job = res.data.job;
                    this.renderJob();
                    if (['done', 'partial', 'failed'].includes(this.job.state)) {
                        this.stopPoll();
                        Store.loadStorage(true).then(() => markDownloaded(true));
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

        renderJob() {
            const job = this.job;
            if (!job) return;
            const stateLabel = { queued: '排队', running: '下载中', done: '完成', partial: '部分完成', failed: '失败' };
            const parts = (job.plan || []).map(p => {
                const tag = { pending: '·', downloading: '↓', complete: '✓', converting: '转', skipped_exists: '已存在', skipped_downloaded: '已下载', error: '×', timeout: '⌛' };
                return `${tag[p.state] || p.state} p${p.page}`;
            });
            let text = (stateLabel[job.state] || job.state) + (parts.length ? '  ' + parts.join(' ') : '');
            if (job.error) text += '  ' + job.error;
            this.setStatus(text, job.state === 'failed' ? 'bad' : (job.state === 'done' ? 'ok' : ''));
        }
    }

    const CAT_LABEL = { works: '作品', characters: '角色', other: '其他' };

    // ===================== 已下载角标 =====================
    let badgeObserver = null;

    function markLink(a) {
        const id = (a.getAttribute('href') || '').match(/\/artworks\/(\d+)/);
        if (!id) return;
        const pages = Store.pagesOf(id[1]);
        if (!pages.length) return;
        if (a.querySelector('.pgw-badge')) return;
        const badge = el('span', 'pgw-badge', '已下');
        a.style.position = 'relative';
        a.appendChild(badge);
    }

    let badgeTimer = null;
    function markDownloaded(force) {
        Store.loadStorage(force).then(() => {
            document.querySelectorAll('a[href*="/artworks/"]').forEach(markLink);
            if (!badgeObserver) {
                badgeObserver = new MutationObserver(() => {
                    if (badgeTimer) return;
                    badgeTimer = setTimeout(() => {
                        badgeTimer = null;
                        document.querySelectorAll('a[href*="/artworks/"]').forEach(markLink);
                    }, 400);
                });
                badgeObserver.observe(document.body, { childList: true, subtree: true });
            }
        });
    }

    // ===================== 启动 =====================
    const panel = new Panel();

    function artworkId() {
        const m = location.pathname.match(/\/artworks\/(\d+)/);
        return m ? m[1] : null;
    }

    async function bootstrap() {
        panel.mount();
        await Store.loadMaster(true);
        panel.setDot(Store.master ? 'ok' : 'bad', Store.master ? '网关已连接' : (Store.masterError || '网关未连接'));
        panel.render();

        const id = artworkId();
        if (id) panel.openArtwork(id);
        markDownloaded();

        let lastHref = location.href;
        let lastId = id;
        setInterval(() => {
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
    .pgw{position:fixed;z-index:2147483000;background:rgba(28,28,30,.94);color:#eee;border:1px solid rgba(255,255,255,.14);
        border-radius:10px;font:12px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;box-shadow:0 8px 28px rgba(0,0,0,.45);
        display:flex;flex-direction:column;overflow:hidden;min-width:320px}
    .pgw-head{display:flex;align-items:center;gap:6px;padding:6px 8px;cursor:move;background:rgba(255,255,255,.06)}
    .pgw-title{font-weight:600;font-size:12px;color:#9cd2ff}
    .pgw-dot{width:7px;height:7px;border-radius:50%;background:#777}
    .pgw-dot.ok{background:#4caf50}.pgw-dot.bad{background:#e05252}
    .pgw-work{color:#aaa;font-size:11px}
    .pgw-spacer{flex:1}
    .pgw-ico{background:none;border:0;color:#bbb;font-size:13px;cursor:pointer;padding:0 3px;line-height:1}
    .pgw-ico:hover{color:#fff}
    .pgw-body{padding:8px;display:flex;flex-direction:column;gap:6px;overflow:auto;transition:max-height .18s ease}
    .pgw.collapsed .pgw-body{max-height:0!important;padding-top:0;padding-bottom:0}
    .pgw-meta{color:#9a9a9a;font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .pgw-tabs{display:flex;gap:4px;align-items:center}
    .pgw-tabs button{background:rgba(255,255,255,.07);border:1px solid transparent;color:#bbb;border-radius:6px;
        padding:2px 8px;font-size:11px;cursor:pointer}
    .pgw-tabs button.on{background:rgba(74,158,255,.22);border-color:rgba(74,158,255,.5);color:#cfe6ff}
    .pgw-count{margin-left:auto;color:#777;font-size:11px}
    .pgw-search{background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.12);border-radius:6px;
        color:#eee;padding:4px 6px;font-size:12px;outline:none}
    .pgw-search:focus{border-color:rgba(74,158,255,.6)}
    .pgw-chips{display:flex;flex-wrap:wrap;gap:4px;max-height:150px;overflow:auto;align-content:flex-start;min-height:44px}
    .pgw-chip{background:rgba(255,255,255,.08);border:1px solid rgba(255,255,255,.12);color:#ddd;border-radius:5px;
        padding:2px 6px;font-size:11px;cursor:pointer;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .pgw-chip:hover{border-color:rgba(255,255,255,.3)}
    .pgw-chip.on{background:rgba(45,125,45,.55);border-color:rgba(120,220,120,.5);color:#eaffea}
    .pgw-empty{color:#777;font-size:11px;padding:2px}
    .pgw-preview{border-top:1px solid rgba(255,255,255,.1);padding-top:6px}
    .pgw-name{font-family:ui-monospace,Consolas,monospace;font-size:11px;color:#9fe0a0;word-break:break-all;line-height:1.45}
    .pgw-tagline{color:#777;font-size:11px;margin-top:2px}
    .pgw-status{font-size:11px;color:#bbb;min-height:16px}
    .pgw-status.ok{color:#7ed37e}.pgw-status.bad{color:#ff8080}
    .pgw-err{color:#ff9a9a;font-size:11px}
    .pgw-suggest{display:flex;gap:6px;align-items:center;flex-wrap:wrap;font-size:11px;color:#ddd}
    .pgw-suggest button{background:rgba(74,158,255,.25);border:1px solid rgba(74,158,255,.5);color:#cfe6ff;
        border-radius:5px;padding:2px 6px;cursor:pointer;font-size:11px}
    .pgw-actions{display:flex;gap:6px}
    .pgw-actions button{flex:1;background:rgba(255,255,255,.08);border:1px solid rgba(255,255,255,.14);color:#ddd;
        border-radius:6px;padding:5px 6px;cursor:pointer;font-size:12px}
    .pgw-actions button:hover{border-color:rgba(255,255,255,.32)}
    .pgw-actions .pgw-primary{background:rgba(74,158,255,.28);border-color:rgba(74,158,255,.55);color:#e6f2ff}
    .pgw-settings[hidden]{display:none}
    .pgw-settings{border-top:1px solid rgba(255,255,255,.1);padding-top:6px;display:flex;flex-direction:column;gap:4px}
    .pgw-settings label{display:flex;gap:6px;align-items:center;font-size:11px;color:#aaa}
    .pgw-settings input,.pgw-settings select{flex:1;background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.12);
        border-radius:5px;color:#eee;padding:3px 5px;font-size:11px;outline:none}
    .pgw-settings button{align-self:flex-end;background:rgba(74,158,255,.22);border:1px solid rgba(74,158,255,.5);
        color:#cfe6ff;border-radius:5px;padding:3px 10px;cursor:pointer;font-size:11px}
    .pgw-badge{position:absolute;top:2px;left:2px;background:rgba(45,125,45,.9);color:#fff;font-size:10px;
        padding:0 4px;border-radius:3px;pointer-events:none;line-height:15px}
    `;

    // 控制台调试用：__pgw.Store.master / __pgw.Naming.filename(m) / __pgw.API.cfg
    window.__pgw = { API, Store, Naming, panel, fetchMeta };

    if (document.body) bootstrap();
    else window.addEventListener('DOMContentLoaded', bootstrap, { once: true });
})();
