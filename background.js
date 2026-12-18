chrome.action.onClicked.addListener(() => {
    chrome.windows.getCurrent(w => {
        if (w) {
            chrome.sidePanel.open({windowId: w.id});
        } else {
            console.error("无法获取当前窗口");
        }
    });
});

let globalCostData = null;

// 批量计算暂停/停止状态
let isBatchPaused = false;
let isBatchStopped = false;

// 高价值检测扫描状态
let isHighValueScanStopped = false;

// ========== 「计算当前页」每日次数限制（服务端计数） ==========
// 真正的计数由 cbg-quota-server 负责；本地 chrome.storage.local 只缓存服务端返回的 quota，用于显示。
const PAGE_QUOTA_KEY = 'batchPageCalcQuota';
const QUOTA_FETCH_TIMEOUT_MS = 8000;

function readCachedQuota() {
    return new Promise((resolve) => {
        chrome.storage.local.get([PAGE_QUOTA_KEY], (data) => {
            const quota = data && data[PAGE_QUOTA_KEY];
            resolve(quota && typeof quota === 'object' ? quota : null);
        });
    });
}

function writeCachedQuota(quota) {
    return new Promise((resolve) => {
        chrome.storage.local.set({
            [PAGE_QUOTA_KEY]: {
                date: quota.date,
                used: quota.used,
                limit: quota.limit,
                remaining: quota.remaining
            }
        }, () => resolve());
    });
}

function quotaServerUrl(path) {
    return QUOTA_SERVER_URL.replace(/\/+$/, '') + '/' + path.replace(/^\/+/, '');
}

function fetchWithTimeout(url, options, timeoutMs) {
    return new Promise((resolve, reject) => {
        const controller = new AbortController();
        const timer = setTimeout(() => {
            try { controller.abort(); } catch (e) { /* 忽略 */ }
        }, timeoutMs || QUOTA_FETCH_TIMEOUT_MS);
        fetch(url, Object.assign({}, options || {}, {signal: controller.signal}))
            .then((res) => res.text().then((text) => {
                clearTimeout(timer);
                let data = null;
                try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
                resolve({status: res.status, ok: res.ok, data: data});
            }))
            .catch((err) => {
                clearTimeout(timer);
                reject(err);
            });
    });
}

// 从服务端读取今日次数，并更新本地缓存
async function fetchServerQuota() {
    const clientId = await getOrCreateClientId();
    const url = quotaServerUrl('api/quota') + '?client_id=' + encodeURIComponent(clientId);
    const resp = await fetchWithTimeout(url, {method: 'GET'}, QUOTA_FETCH_TIMEOUT_MS);
    if (!resp.ok || !resp.data || !resp.data.quota) {
        throw new Error('次数服务返回异常（HTTP ' + resp.status + '）');
    }
    const quota = resp.data.quota;
    await writeCachedQuota(quota);
    return quota;
}

// 向服务端扣一次次数，并更新本地缓存。返回 {ok, quota} / {ok:false, exhausted:true, quota}
async function consumeServerQuota() {
    const clientId = await getOrCreateClientId();
    const url = quotaServerUrl('api/quota/consume');
    const resp = await fetchWithTimeout(url, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({client_id: clientId})
    }, QUOTA_FETCH_TIMEOUT_MS);
    if (resp.status === 429 && resp.data && resp.data.quota) {
        await writeCachedQuota(resp.data.quota);
        return {ok: false, exhausted: true, quota: resp.data.quota};
    }
    if (!resp.ok || !resp.data || !resp.data.ok || !resp.data.quota) {
        const msg = (resp.data && (resp.data.message || resp.data.error)) || ('HTTP ' + resp.status);
        throw new Error(msg);
    }
    const quota = resp.data.quota;
    await writeCachedQuota(quota);
    return {ok: true, quota: quota};
}

// ========== 客户端标识（服务端计数用） ==========
// 首次使用时生成一个 UUID，并同时保存到：
//   1) chrome.storage.local.cbgClientId（本地副本）
//   2) 服务端地址下的 Cookie cbg_client_id（Cookie 不随扩展卸载删除，用于卸载重装后恢复）
// 浏览器重启、扩展重载都不会变；卸载重装后从 Cookie 恢复同一个 UUID，次数不会重置。
// 注意：QUOTA_SERVER_URL 要和 manifest.json 的 host_permissions 保持一致；
//       当前指向已部署的计数服务（120.26.30.91:8787），换地址时这两处一起改。
const CLIENT_ID_KEY = 'cbgClientId';
const CLIENT_ID_RE = /^[A-Za-z0-9_.:@\-]{1,128}$/;
const QUOTA_SERVER_URL = 'http://120.26.30.91:8787/';
const CLIENT_ID_COOKIE = 'cbg_client_id';
let clientIdPromise = null;

function generateClientId() {
    try {
        if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
            return crypto.randomUUID();
        }
        if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
            const bytes = new Uint8Array(16);
            crypto.getRandomValues(bytes);
            return Array.from(bytes, function (b) { return b.toString(16).padStart(2, '0'); }).join('');
        }
    } catch (e) {
        // 忽略，走最后的兜底
    }
    return 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 12);
}

function isValidClientId(value) {
    return typeof value === 'string' && CLIENT_ID_RE.test(value);
}

function readStoredClientId() {
    return new Promise((resolve) => {
        chrome.storage.local.get([CLIENT_ID_KEY], (data) => {
            resolve(data && data[CLIENT_ID_KEY]);
        });
    });
}

function writeStoredClientId(id) {
    return new Promise((resolve) => {
        chrome.storage.local.set({[CLIENT_ID_KEY]: id}, () => resolve());
    });
}

function readClientIdCookie() {
    return new Promise((resolve) => {
        if (typeof chrome === 'undefined' || !chrome.cookies || !chrome.cookies.get) {
            resolve(null);
            return;
        }
        try {
            chrome.cookies.get({url: QUOTA_SERVER_URL, name: CLIENT_ID_COOKIE}, (cookie) => {
                if (chrome.runtime.lastError) {
                    resolve(null);
                    return;
                }
                resolve(cookie && typeof cookie.value === 'string' ? cookie.value : null);
            });
        } catch (e) {
            resolve(null);
        }
    });
}

function writeClientIdCookie(id) {
    return new Promise((resolve) => {
        if (typeof chrome === 'undefined' || !chrome.cookies || !chrome.cookies.set) {
            resolve();
            return;
        }
        try {
            chrome.cookies.set({
                url: QUOTA_SERVER_URL,
                name: CLIENT_ID_COOKIE,
                value: id,
                path: '/',
                httpOnly: true,
                secure: /^https:/i.test(QUOTA_SERVER_URL),
                sameSite: 'lax',
                expirationDate: Math.floor(Date.now() / 1000) + 2 * 365 * 24 * 60 * 60
            }, () => {
                void chrome.runtime.lastError;
                resolve();
            });
        } catch (e) {
            resolve();
        }
    });
}

// 保证 Cookie 存在且与 storage 中的值一致（Cookie 被清掉/被改动时用 storage 补回）
function ensureClientIdCookie(id) {
    return new Promise((resolve) => {
        if (typeof chrome === 'undefined' || !chrome.cookies || !chrome.cookies.get) {
            resolve();
            return;
        }
        try {
            chrome.cookies.get({url: QUOTA_SERVER_URL, name: CLIENT_ID_COOKIE}, (cookie) => {
                if (chrome.runtime.lastError) {
                    resolve();
                    return;
                }
                if (cookie && cookie.value === id) {
                    resolve();
                    return;
                }
                writeClientIdCookie(id).then(resolve);
            });
        } catch (e) {
            resolve();
        }
    });
}

// 读取已有 client_id；顺序：storage -> Cookie -> 新生成（生成后双写）。
// 并发调用共享同一个进行中的 Promise；完成后释放缓存，保证 storage 被清空后能重新生成/恢复。
function getOrCreateClientId() {
    if (!clientIdPromise) {
        const p = (async () => {
            const stored = await readStoredClientId();
            if (isValidClientId(stored)) {
                await ensureClientIdCookie(stored);
                return stored;
            }
            const cookieValue = await readClientIdCookie();
            if (isValidClientId(cookieValue)) {
                await writeStoredClientId(cookieValue);
                return cookieValue;
            }
            const id = generateClientId();
            await Promise.all([writeStoredClientId(id), writeClientIdCookie(id)]);
            return id;
        })();
        clientIdPromise = p;
        p.finally(() => {
            if (clientIdPromise === p) clientIdPromise = null;
        }).catch(() => {});
    }
    return clientIdPromise;
}

// 检查是否暂停的辅助函数
async function checkPauseState() {
    while (isBatchPaused && !isBatchStopped) {
        await new Promise(r => setTimeout(r, 200));
    }
    return !isBatchStopped;
}

// ========== PC 详情页数据提取（新版藏宝阁） ==========
// 该函数会被注入到角色详情页中执行，必须自包含（不能引用 background.js 里的其他变量）
// 新版详情页路由：/web/equip/<serverid>/<eid>
// 页面改成 Vue 渲染、class 带哈希，所以这里按「文本标签 + 页签」解析，不依赖具体 class。
async function pcExtractDetailData() {
    const delay = ms => new Promise(r => setTimeout(r, ms));
    const textOf = el => (el ? (el.innerText || el.textContent || '') : '');
    const clickEl = (el) => {
        if (!el) return;
        try {
            ['mousedown', 'mouseup', 'click'].forEach(type => {
                el.dispatchEvent(new MouseEvent(type, {bubbles: true, cancelable: true, view: window}));
            });
        } catch (e) {
            try { el.click(); } catch (ignore) { /* 忽略 */ }
        }
    };
    // 新版页签是普通元素，文本就是页签名（人物/修炼、技能、道具/法宝、召唤兽/孩子……）
    const findTab = (label) => {
        const all = Array.from(document.querySelectorAll('div,span,li,a,button'));
        return all.find(el => el.children.length === 0 && (el.textContent || '').trim() === label) || null;
    };
    const num = v => {
        const n = parseInt(v, 10);
        return isNaN(n) ? 0 : n;
    };

    try {
        if (!document.getElementById('role_info_box')) {
            return {__error: '当前标签页不是角色详情页，请切换到角色详情标签页后再读取'};
        }

        const data = {};

        // 1）先切到「人物/修炼」页签，读取价格、等级、门派、乾元丹、机缘、修炼
        const xiuTab = findTab('人物/修炼');
        if (xiuTab) clickEl(xiuTab);
        for (let i = 0; i < 40; i++) {
            if (/攻击修炼|新版乾元丹数量/.test(document.body.innerText || '')) break;
            await delay(150);
        }

        const bodyText = document.body.innerText || '';

        // 价格：页面文本形如「价格:\n\n¥2288.00」
        let m = bodyText.match(/价格[：:]\s*[¥￥]?\s*([\d,]+(?:\.\d+)?)/);
        if (m) data.price = m[1].replace(/,/g, '');
        if (!data.price) {
            const priceEl = document.querySelector('[class*="price_"]');
            const pm = textOf(priceEl).match(/[¥￥]\s*([\d,]+(?:\.\d+)?)/);
            if (pm) data.price = pm[1].replace(/,/g, '');
        }

        // 门派（注意别匹配到「历史门派」）
        m = bodyText.match(/(?:^|\n)\s*门派[：:]\s*([\u4e00-\u9fa5]+)/);
        if (m) data.school = m[1];
        if (!data.school) {
            const schoolEl = document.querySelector('[class*="equipName"]');
            const sm = textOf(schoolEl).match(/([\u4e00-\u9fa5]+)\s*\|/);
            if (sm) data.school = sm[1];
        }

        // 角色等级（用于按等级折算修炼有效上限）
        m = bodyText.match(/级别[：:]\s*(\d+)/);
        if (m) data.level = num(m[1]);
        if (!data.level) {
            const nameEl = document.querySelector('[class*="equipName"]');
            const lm = textOf(nameEl).match(/(\d+)\s*级/);
            if (lm) data.level = num(lm[1]);
        }

        // 乾元丹 / 机缘
        m = bodyText.match(/新版乾元丹数量[：:]\s*(\d+)/);
        if (m) data.qyd = num(m[1]);
        m = bodyText.match(/月饼粽子机缘[：:]\s*(\d+)\s*\/\s*(\d+)/);
        if (m) {
            data.jyCur = num(m[1]);
            data.jyMax = num(m[2]);
        }

        // 人物修炼：攻击/防御/法术/抗法
        const xiuDefs = [
            ['gjxl', '攻击修炼'], ['fyxl', '防御修炼'],
            ['fsxl', '法术修炼'], ['kfxl', '抗法修炼']
        ];
        for (const [key, label] of xiuDefs) {
            const mm = bodyText.match(new RegExp(label + '[：:]\\s*(\\d+)(?:\\s*\\/\\s*(\\d+))?'));
            if (mm) {
                data[key] = num(mm[1]);
                data[key + 'Upper'] = num(mm[2]);
            }
        }

        // 召唤兽控制修炼：攻击/防御/法术/抗法控制力
        const petDefs = [
            ['gjkzl', '攻击控制力'], ['fykzl', '防御控制力'],
            ['fskzl', '法术控制力'], ['kfkzl', '抗法控制力']
        ];
        for (const [key, label] of petDefs) {
            const mm = bodyText.match(new RegExp(label + '[：:]\\s*(\\d+)'));
            if (mm) data[key] = num(mm[1]);
        }

        // 2）切到「技能」页签，读师门技能 / 生活技能
        const skillTab = findTab('技能');
        if (skillTab) {
            clickEl(skillTab);
            for (let i = 0; i < 40; i++) {
                const t = textOf(document.getElementById('role_info_box'));
                if (/师门技能|生活技能/.test(t)) break;
                await delay(150);
            }
            await delay(200);
        }
        const boxText = textOf(document.getElementById('role_info_box'));

        // 师门技能：新版文本形如「师门技能\n\n79\n\n乾坤袖\n\n79\n\n修仙术…」，
        // 等级在技能名前，取该区间内的数字即可；超过 7 个时页面会提示信息有误、不渲染列表。
        let schoolLevels = [];
        const schoolSection = boxText.match(/师门技能([\s\S]*?)生活技能/);
        if (schoolSection) {
            schoolLevels = (schoolSection[1].match(/\d+/g) || []).map(v => parseInt(v, 10)).filter(v => !isNaN(v));
        }
        for (let i = 0; i < 7; i++) {
            data['skill_' + i] = i < schoolLevels.length ? Math.min(schoolLevels[i], 180) : 0;
        }

        // 生活技能：文本形如「120\n强身术」「84\n冥想」……
        const lifeMap = {
            '强身术': 'qs', '冥想': 'mx', '暗器技巧': 'cWeapon', '烹饪技巧': 'cook',
            '中药医理': 'zy', '养生之道': 'ys', '健身术': 'js', '巧匠之术': 'qj',
            '强壮': 'strong', '神速': 'speed'
        };
        const lifeSection = boxText.match(/生活技能([\s\S]*?)剧情技能/);
        if (lifeSection) {
            const re = /(\d+)\s*\n+\s*([\u4e00-\u9fa5]+)/g;
            let lm;
            while ((lm = re.exec(lifeSection[1])) !== null) {
                const name = lm[2].trim();
                if (lifeMap[name]) data[lifeMap[name]] = num(lm[1]);
            }
        }

        // 3）切回「人物/修炼」，避免用户看到技能页
        if (xiuTab) clickEl(xiuTab);

        return data;
    } catch (e) {
        return {__error: '读取详情页失败: ' + (e && e.message ? e.message : String(e))};
    }
}

// ========== PC 详情页：检测高价值道具/召唤兽（新版） ==========
// 该函数会被注入到角色详情页中执行，必须自包含（不能引用 background.js 里的其他变量）
// 规则：
//   - “道具/法宝”页签中的装备/道具（含已装备、行囊、拆卖道具，不含法宝/灵宝/神器）超过 5 件
//   - 或“召唤兽/孩子”页签中历史灵性值 > 10 的召唤兽超过 1 只
// 满足任意一条即视为可能携带高价值装备/召唤兽。
async function pcDetectHighValue() {
    const delay = ms => new Promise(r => setTimeout(r, ms));
    const fireClick = (el) => {
        if (!el) return;
        try {
            ['mousedown', 'mouseup', 'click'].forEach(type => {
                el.dispatchEvent(new MouseEvent(type, {bubbles: true, cancelable: true, view: window}));
            });
        } catch (e) {
            try { el.click(); } catch (ignore) { /* 忽略 */ }
        }
    };
    const findTab = (label) => {
        const all = Array.from(document.querySelectorAll('div,span,li,a,button'));
        return all.find(el => el.children.length === 0 && (el.textContent || '').trim() === label) || null;
    };
    const out = {
        hvDone: false,
        hvHigh: false,
        hvItemCount: 0,
        hvItemBreakdown: {using: 0, store: 0, split: 0},
        hvAdvancedPetCount: 0,
        hvPetChecked: false,
        hvPetCount: 0,
        hvLxValues: [],
        hvReasons: [],
        hvError: ''
    };

    try {
        if (!document.getElementById('role_info_box')) {
            out.hvError = '当前标签页不是角色详情页';
            return out;
        }

        // 1）切到“道具/法宝”页签（新版内容是懒加载的，不点击不会渲染），
        //    统计已装备 / 行囊 / 拆卖道具（新版仍沿用这三个 id）
        const itemTab = findTab('道具/法宝') || findTab('道具');
        if (itemTab) {
            fireClick(itemTab);
            for (let i = 0; i < 40; i++) {
                // #RoleUsingEquips 本身可能为空表，等 #RoleStoreEquips/道具图标出现再统计
                if (document.getElementById('RoleStoreEquips') || document.querySelector('img[data_equip_name]')) break;
                await delay(200);
            }
            await delay(300);
        }
        const countItems = (id) => {
            const el = document.getElementById(id);
            if (!el) return 0;
            const imgs = el.querySelectorAll('img[data_equip_name]');
            if (imgs.length > 0) return imgs.length;
            return el.querySelectorAll('[data_equip_name]').length;
        };
        out.hvItemBreakdown = {
            using: countItems('RoleUsingEquips'),
            store: countItems('RoleStoreEquips'),
            split: countItems('RoleSplitEquips')
        };
        out.hvItemCount = out.hvItemBreakdown.using + out.hvItemBreakdown.store + out.hvItemBreakdown.split;

        // 2）切到“召唤兽/孩子”页签，逐只查看历史灵性值
        const petsTab = findTab('召唤兽/孩子') || findTab('召唤兽');
        if (petsTab) {
            fireClick(petsTab);
            const boxText = () => {
                const box = document.getElementById('role_info_box');
                return box ? (box.innerText || box.textContent || '') : '';
            };
            const extractLx = (text) => {
                const vals = [];
                const re = /历史灵性值[^0-9]{0,12}(\d{1,3})/g;
                let m;
                while ((m = re.exec(text)) !== null) {
                    const n = parseInt(m[1], 10);
                    if (!isNaN(n)) vals.push(n);
                }
                return vals;
            };
            for (let i = 0; i < 40; i++) {
                if (extractLx(boxText()).length > 0) break;
                await delay(250);
            }

            const petValues = [];
            const seenPanels = new Set();
            const collectPanel = () => {
                const t = boxText();
                if (!t) return;
                const vals = extractLx(t);
                if (!vals.length) return;
                // 用“面板文本长度 + 灵性值”做去重，避免同一只召唤兽被重复统计
                const key = t.length + '|' + vals.join(',');
                if (seenPanels.has(key)) return;
                seenPanels.add(key);
                vals.forEach(v => petValues.push(v));
            };
            collectPanel();

            // 新版每次只渲染当前召唤兽的“详细信息”，需要点每只召唤兽头像切换
            const petImgs = Array.from(document.querySelectorAll(
                'img[src*="/images/pets/"], img[src*="/images/child_icon/"]'
            )).filter(el => !el.closest('.petSkill, .pet-skill, #pet_skill_primary_panel, .pet-split-img-wrap'));
            out.hvPetCount = petImgs.length;

            const maxClick = Math.min(petImgs.length, 20);
            for (let i = 0; i < maxClick; i++) {
                if (petValues.filter(v => v > 10).length >= 2) break;
                fireClick(petImgs[i]);
                await delay(450);
                collectPanel();
            }

            out.hvPetChecked = petValues.length > 0;
            out.hvLxValues = petValues.slice();
            out.hvAdvancedPetCount = petValues.filter(v => v > 10).length;

            // 切回“人物/修炼”，避免检测结束后停留在召唤兽页
            const backTab = findTab('人物/修炼');
            if (backTab) fireClick(backTab);
        }

        out.hvDone = true;
        if (out.hvItemCount > 5) {
            const b = out.hvItemBreakdown;
            out.hvReasons.push('道具 ' + out.hvItemCount + ' 件（已装备 ' + b.using + ' / 行囊 ' + b.store
                + ' / 拆卖 ' + b.split + '，>5）');
        }
        if (out.hvAdvancedPetCount > 1) {
            const advVals = out.hvLxValues.filter(v => v > 10).slice(0, 6).join('、');
            out.hvReasons.push('进阶召唤兽 ' + out.hvAdvancedPetCount + ' 只'
                + (advVals ? '（历史灵性值 ' + advVals + '）' : '') + '，>1');
        }
        out.hvHigh = out.hvItemCount > 5 || out.hvAdvancedPetCount > 1;
        if (!out.hvPetChecked && !out.hvError) {
            out.hvError = '未能读取召唤兽属性';
        }
    } catch (e) {
        out.hvError = '检测失败: ' + (e && e.message ? e.message : String(e));
    }
    return out;
}

// ========== PC 列表页数据提取（新版藏宝阁） ==========
// 新版列表页（/web/advance/search-result?search_type=overall_search_role）是 Vue 渲染的表格，
// 数据在 Pinia store(productList).$state.items 里；每条的 other_info 被混淆，
// 页面自带的 window.decode_desc() 能解回旧版 other_info 同款 JSON（含 all_skills / iExptSki*）。
// 该函数需以 world: "MAIN" 注入（要访问页面全局与 Vue 实例），并且必须自包含。
function pcExtractListData() {
    // 只有这 10 个生活技能在 data/data.json 里有价目表，映射来自官方配置
    // game_auto_config.js → life_skill（201 强身术、202 冥想、203 暗器技巧、
    // 206 中药医理、208 烹饪技巧、211 养生之道、212 健身术、216 巧匠之术、
    // 230 强壮、237 神速）。
    const LIFE_SKILL_IDS = new Set(["201", "202", "203", "206", "208", "211", "212", "216", "230", "237"]);
    const LIFE_SKILL_MAP = {
        "201": "qs", "202": "mx", "203": "cWeapon", "206": "zy",
        "208": "cook", "211": "ys", "212": "js", "216": "qj",
        "230": "strong", "237": "speed"
    };
    // 师门技能 ID 同样来自官方配置 game_auto_config.js → school_skill（共 147 个）。
    // 详情页是按这份配置渲染的，必须按 ID 精确匹配，不能再用“等级最高的 7 个”去猜。
    const SCHOOL_SKILL_ID_RANGES = [[1, 2], [4, 20], [23, 25], [29, 146], [4001, 4007]];
    const SCHOOL_SKILL_IDS = new Set();
    SCHOOL_SKILL_ID_RANGES.forEach(function (range) {
        for (let i = range[0]; i <= range[1]; i++) SCHOOL_SKILL_IDS.add(String(i));
    });
    const SCHOOL_NAMES = {
        1: "大唐官府", 2: "化生寺", 3: "方寸山", 4: "狮驼岭", 5: "魔王寨",
        6: "女儿村", 7: "普陀山", 8: "盘丝洞", 9: "地府", 10: "龙宫",
        11: "天宫", 12: "五庄观", 13: "凌波城", 14: "无底洞", 15: "女魃墓",
        16: "花果山", 17: "东海渊", 18: "鬼市", 19: "天机城", 20: "神木林"
    };
    function upperLimit(val) {
        if (!val) return 0;
        const v = parseInt(val, 10);
        return v > 180 ? 180 : v;
    }
    function numOf(val) {
        const n = parseInt(val, 10);
        return isNaN(n) ? 0 : n;
    }
    function getStore() {
        try {
            const el = document.querySelector('#app') || document.querySelector('[data-v-app]');
            const app = el && el.__vue_app__;
            const gp = app && app.config && app.config.globalProperties;
            const pinia = gp && gp.$pinia;
            return (pinia && pinia._s && pinia._s.get('productList')) || null;
        } catch (e) {
            return null;
        }
    }
    // 兜底：直接从未解码的 large_equip_desc（伪 JSON）里抠需要的数字字段。
    // 正常情况用不到，只有 decode_desc 不存在或解码失败时才走这里（此时拿不到生活技能明细）。
    function parseLargeDesc(desc) {
        const out = {all_skills: {}};
        if (!desc) return out;
        const readNum = function (key) {
            const m = desc.match(new RegExp('"' + key + '":(-?\\d+)'));
            return m ? parseInt(m[1], 10) : undefined;
        };
        ['iGrade', 'iSchool', 'iExptSki1', 'iExptSki2', 'iExptSki3', 'iExptSki4',
            'iMaxExpt1', 'iMaxExpt2', 'iMaxExpt3', 'iMaxExpt4',
            'iBeastSki1', 'iBeastSki2', 'iBeastSki3', 'iBeastSki4', 'iNutsNum'].forEach(function (k) {
            const v = readNum(k);
            if (v !== undefined) out[k] = v;
        });
        const am = desc.match(/"all_skills":\(\[([^\]]*)\]\)/);
        if (am) {
            const re = /"(\d+)":(\d+)/g;
            let m;
            while ((m = re.exec(am[1])) !== null) out.all_skills[m[1]] = parseInt(m[2], 10);
        }
        return out;
    }

    const store = getStore();
    if (!store) {
        return {__error: '未找到新版列表数据。请先打开「全服搜索」结果页（网址含 /web/advance/search-result）'};
    }
    const state = store.$state || {};
    const items = Array.isArray(state.items) ? state.items : [];
    const pager = state.pager || {};
    const results = [];

    items.forEach(function (it) {
        try {
            let info = null;
            if (typeof window.decode_desc === 'function' && it.other_info) {
                try {
                    info = JSON.parse(window.decode_desc(it.other_info));
                } catch (e) {
                    info = null;
                }
            }
            if (!info || typeof info !== 'object') {
                info = parseLargeDesc(it.large_equip_desc || '');
            }

            // 价格：新版接口里 price 单位是「分」，price_desc 是元；优先用 price_desc
            let price = parseFloat(it.price_desc);
            if (isNaN(price)) {
                const raw = parseFloat(it.price);
                price = isNaN(raw) ? 0 : raw / 100;
            }

            const eid = it.eid || '';
            const serverid = it.serverid || it.equip_server_sn || '';
            const detailUrl = eid
                ? location.origin + '/web/equip/' + serverid + '/' + eid
                : '';

            const allSkills = info.all_skills || {};
            const lifeSkills = {};
            const schoolSkillLevels = [];
            Object.keys(allSkills).forEach(function (id) {
                const level = allSkills[id];
                if (LIFE_SKILL_IDS.has(id)) {
                    lifeSkills[LIFE_SKILL_MAP[id]] = level;
                } else if (SCHOOL_SKILL_IDS.has(id)) {
                    schoolSkillLevels.push(level);
                }
            });
            // 详情页在师门技能超过 7 个时只显示“师门技能信息有误”、不渲染列表，
            // 单算窗口此时读不到师门技能（按 0 计），这里保持一致。
            const schoolSkills = schoolSkillLevels.length > 7
                ? []
                : schoolSkillLevels.map(upperLimit);
            while (schoolSkills.length < 7) schoolSkills.push(0);

            const gjxl = numOf(info.iExptSki1 !== undefined ? info.iExptSki1 : it.expt_gongji);
            const fyxl = numOf(info.iExptSki2 !== undefined ? info.iExptSki2 : it.expt_fangyu);
            const fsxl = numOf(info.iExptSki3 !== undefined ? info.iExptSki3 : it.expt_fashu);
            const kfxl = numOf(info.iExptSki4 !== undefined ? info.iExptSki4 : it.expt_kangfa);
            const gjxlUpper = numOf(info.iMaxExpt1 !== undefined ? info.iMaxExpt1 : it.max_expt_gongji);
            const fyxlUpper = numOf(info.iMaxExpt2 !== undefined ? info.iMaxExpt2 : it.max_expt_fangyu);
            const fsxlUpper = numOf(info.iMaxExpt3 !== undefined ? info.iMaxExpt3 : it.max_expt_fashu);
            const kfxlUpper = numOf(info.iMaxExpt4 !== undefined ? info.iMaxExpt4 : it.max_expt_kangfa);
            const gjkzl = numOf(info.iBeastSki1 !== undefined ? info.iBeastSki1 : it.bb_expt_gongji);
            const fykzl = numOf(info.iBeastSki2 !== undefined ? info.iBeastSki2 : it.bb_expt_fangyu);
            const fskzl = numOf(info.iBeastSki3 !== undefined ? info.iBeastSki3 : it.bb_expt_fashu);
            const kfkzl = numOf(info.iBeastSki4 !== undefined ? info.iBeastSki4 : it.bb_expt_kangfa);

            results.push({
                ordersn: it.game_ordersn || eid,
                name: info.cName || it.equip_name || '',
                level: numOf(info.iGrade !== undefined ? info.iGrade : it.level),
                school: it.equip_type_name || SCHOOL_NAMES[info.iSchool] || '',
                schoolCode: numOf(info.iSchool),
                server: it.server_name || '',
                area: it.area_name || '',
                price: price,
                detailUrl: detailUrl,
                // 列表页读不到乾元丹/机缘，固定为 0（点开详情页后再补），与旧版一致
                qyd: 0,
                gjxl, gjxlUpper, fsxl, fsxlUpper, fyxl, fyxlUpper, kfxl, kfxlUpper,
                gjkzl, fskzl, fykzl, kfkzl,
                skill_0: schoolSkills[0], skill_1: schoolSkills[1],
                skill_2: schoolSkills[2], skill_3: schoolSkills[3],
                skill_4: schoolSkills[4], skill_5: schoolSkills[5],
                skill_6: schoolSkills[6],
                qs: numOf(lifeSkills.qs), mx: numOf(lifeSkills.mx),
                cWeapon: numOf(lifeSkills.cWeapon), cook: numOf(lifeSkills.cook),
                zy: numOf(lifeSkills.zy), ys: numOf(lifeSkills.ys),
                js: numOf(lifeSkills.js), qj: numOf(lifeSkills.qj),
                strong: numOf(lifeSkills.strong), speed: numOf(lifeSkills.speed)
            });
        } catch (e) {
            console.warn('解析角色数据失败:', e);
        }
    });

    return {
        results: results,
        pager: {
            curPage: numOf(pager.cur_page) || 1,
            totalPage: numOf(pager.total_pages) || 1
        }
    };
}

// 读取新版列表页分页信息（MAIN world）
function pcGetPageInfo() {
    try {
        const el = document.querySelector('#app') || document.querySelector('[data-v-app]');
        const app = el && el.__vue_app__;
        const gp = app && app.config && app.config.globalProperties;
        const pinia = gp && gp.$pinia;
        const store = pinia && pinia._s && pinia._s.get('productList');
        if (!store) return {curPage: 1, totalPage: 1, error: '未找到列表数据'};
        const p = store.$state.pager || {};
        return {
            curPage: parseInt(p.cur_page, 10) || 1,
            totalPage: parseInt(p.total_pages, 10) || 1
        };
    } catch (e) {
        return {curPage: 1, totalPage: 1, error: String(e && e.message ? e.message : e)};
    }
}

// 跳转到指定页（MAIN world）：调用列表 store 自带的分页方法，比模拟点击分页按钮稳定
function pcGotoPage(page) {
    try {
        const el = document.querySelector('#app') || document.querySelector('[data-v-app]');
        const app = el && el.__vue_app__;
        const gp = app && app.config && app.config.globalProperties;
        const pinia = gp && gp.$pinia;
        const store = pinia && pinia._s && pinia._s.get('productList');
        if (!store || typeof store.onPageChange !== 'function') {
            return {success: false, error: '未找到新版分页方法'};
        }
        const before = parseInt((store.$state.pager || {}).cur_page, 10) || 0;
        store.onPageChange(page);
        return {success: true, page: page, beforePage: before};
    } catch (e) {
        return {success: false, error: String(e && e.message ? e.message : e)};
    }
}

// 把上面的检测函数注入指定标签页（返回 Promise）
function injectHighValueDetect(tabId) {
    return new Promise((resolve) => {
        chrome.scripting.executeScript({
            target: {tabId: tabId},
            function: pcDetectHighValue
        }, (results) => {
            if (chrome.runtime.lastError) {
                resolve({
                    hvDone: false,
                    hvHigh: false,
                    hvError: chrome.runtime.lastError.message || '脚本注入失败'
                });
                return;
            }
            const data = results && results[0] ? results[0].result : null;
            resolve(data || {hvDone: false, hvHigh: false, hvError: '页面未返回检测结果'});
        });
    });
}

// 等待标签页加载完成（超时返回 false）
function waitForTabComplete(tabId, timeoutMs) {
    return new Promise((resolve) => {
        let settled = false;
        const finish = (ok) => {
            if (settled) return;
            settled = true;
            try { chrome.tabs.onUpdated.removeListener(onUpdated); } catch (e) { /* 忽略 */ }
            clearTimeout(timer);
            resolve(ok);
        };
        const onUpdated = (id, info) => {
            if (id === tabId && info.status === 'complete') finish(true);
        };
        chrome.tabs.onUpdated.addListener(onUpdated);
        const timer = setTimeout(() => finish(false), timeoutMs);
        chrome.tabs.get(tabId, (tab) => {
            if (chrome.runtime.lastError) return;
            if (tab && tab.status === 'complete') finish(true);
        });
    });
}

// 批量为当前结果逐页检测高价值道具/召唤兽（后台标签页，逐个进行）
async function runHighValueScan(items) {
    isHighValueScanStopped = false;
    const total = items.length;
    for (let i = 0; i < total; i++) {
        if (isHighValueScanStopped) break;
        const item = items[i] || {};
        chrome.runtime.sendMessage({
            action: 'highValueScanProgress',
            status: 'scanning',
            index: i + 1,
            total: total,
            ordersn: item.ordersn || ''
        });

        let tabId = null;
        try {
            const tab = await new Promise((resolve, reject) => {
                chrome.tabs.create({url: item.detailUrl, active: false}, (t) => {
                    if (chrome.runtime.lastError || !t) {
                        reject(new Error(chrome.runtime.lastError ? chrome.runtime.lastError.message : '打开详情页失败'));
                    } else {
                        resolve(t);
                    }
                });
            });
            tabId = tab.id;
            // 给页面一点启动时间，再等加载完成（检测函数内部还会等待懒加载的召唤兽页签）
            await new Promise(r => setTimeout(r, 1200));
            await waitForTabComplete(tabId, 20000);
            if (isHighValueScanStopped) break;

            const hv = await injectHighValueDetect(tabId);
            chrome.runtime.sendMessage(Object.assign({
                action: 'highValueFetched',
                ordersn: item.ordersn || '',
                detailUrl: item.detailUrl || ''
            }, hv));
        } catch (e) {
            chrome.runtime.sendMessage({
                action: 'highValueFetched',
                ordersn: item.ordersn || '',
                detailUrl: item.detailUrl || '',
                hvDone: false,
                hvHigh: false,
                hvError: '检测失败: ' + (e && e.message ? e.message : String(e))
            });
        } finally {
            if (tabId !== null) {
                try { chrome.tabs.remove(tabId); } catch (e) { /* 忽略关闭失败 */ }
            }
        }
    }

    chrome.runtime.sendMessage({
        action: 'highValueScanProgress',
        status: 'done',
        stopped: isHighValueScanStopped
    });
    isHighValueScanStopped = false;
}

// ========== 口袋版详情页数据提取 ==========
// 同样会被注入到页面执行，必须自包含
async function pocketExtractDetailData() {
    const delay = ms => new Promise(r => setTimeout(r, ms));

    try {
        // 等待详情页关键元素出现（最多 3 秒，避免刚打开页面时读取失败）
        for (let i = 0; i < 30; i++) {
            if (document.querySelector('.hair-tab') || document.querySelector('.price_OskaR')) break;
            await delay(100);
        }
        if (!document.querySelector('.hair-tab')) {
            return {__error: '当前标签页不是口袋版角色详情页，请先打开角色详情页'};
        }

        const data = {
            price: 0, qyd: 0, jyCur: 0, jyMax: 0, school: '', level: 0,
            gjxl: 0, gjxlUpper: 0, fsxl: 0, fsxlUpper: 0,
            fyxl: 0, fyxlUpper: 0, kfxl: 0, kfxlUpper: 0,
            gjkzl: 0, fskzl: 0, fykzl: 0, kfkzl: 0,
            skill_0: 0, skill_1: 0, skill_2: 0, skill_3: 0,
            skill_4: 0, skill_5: 0, skill_6: 0,
            qs: 0, mx: 0, cWeapon: 0, cook: 0,
            zy: 0, ys: 0, js: 0, qj: 0, strong: 0, speed: 0
        };

        // 价格
        const priceEl = document.querySelector('.price_OskaR');
        if (priceEl) {
            data.price = parseFloat(priceEl.textContent.replace(/[^\d.]/g, '')) || 0;
        }

        // 门派
        const roleInfo = document.querySelector('.roleInfo_u6xHT, .title_q5uZ9');
        if (roleInfo) {
            const schoolEl = roleInfo.querySelector('.txt');
            if (schoolEl) data.school = schoolEl.textContent.trim();
        }

        // 角色等级（用于按等级折算修炼有效上限）
        const levelEl = document.querySelector('.pi-info .level');
        if (levelEl) data.level = parseInt(levelEl.textContent.replace(/[^\d]/g, '')) || 0;
        if (!data.level) {
            const lvMatch = document.body.innerText.match(/等级[：:]\s*(\d+)/);
            if (lvMatch) data.level = parseInt(lvMatch[1]) || 0;
        }

        // 找到页签
        const tabItems = document.querySelectorAll('.hair-tab .tabs .item');
        let xiulianTab = null;
        let skillTab = null;
        tabItems.forEach(tab => {
            const text = tab.textContent.trim();
            if (text.includes('人物') || text.includes('修炼')) xiulianTab = tab;
            if (text === '技能') skillTab = tab;
        });

        // "人物/修炼"页签：修炼 + 乾元丹 + 机缘
        if (xiulianTab) {
            xiulianTab.click();
            for (let i = 0; i < 30; i++) {
                await delay(100);
                const currentText = document.body.innerText;
                if (currentText.includes('攻击修炼') || currentText.includes('防御修炼')) break;
            }
            await delay(500);

            const xiulianText = document.body.innerText;

            const qydMatch = xiulianText.match(/新版乾元丹数量[：:]\s*(\d+)/);
            if (qydMatch) data.qyd = parseInt(qydMatch[1]) || 0;

            const jyMatch = xiulianText.match(/月饼粽子机缘[：:]\s*(\d+)\s*\/\s*(\d+)/);
            if (jyMatch) {
                data.jyCur = parseInt(jyMatch[1]) || 0;
                data.jyMax = parseInt(jyMatch[2]) || 0;
            }

            const gjxlMatch = xiulianText.match(/攻击修炼[：:]\s*(\d+)(?:\/(\d+))?/);
            if (gjxlMatch) { data.gjxl = parseInt(gjxlMatch[1]) || 0; data.gjxlUpper = parseInt(gjxlMatch[2]) || 0; }
            const fyxlMatch = xiulianText.match(/防御修炼[：:]\s*(\d+)(?:\/(\d+))?/);
            if (fyxlMatch) { data.fyxl = parseInt(fyxlMatch[1]) || 0; data.fyxlUpper = parseInt(fyxlMatch[2]) || 0; }
            const fsxlMatch = xiulianText.match(/法术修炼[：:]\s*(\d+)(?:\/(\d+))?/);
            if (fsxlMatch) { data.fsxl = parseInt(fsxlMatch[1]) || 0; data.fsxlUpper = parseInt(fsxlMatch[2]) || 0; }
            const kfxlMatch = xiulianText.match(/抗法修炼[：:]\s*(\d+)(?:\/(\d+))?/);
            if (kfxlMatch) { data.kfxl = parseInt(kfxlMatch[1]) || 0; data.kfxlUpper = parseInt(kfxlMatch[2]) || 0; }

            const gjkzlMatch = xiulianText.match(/攻击控制力[：:]\s*(\d+)/);
            if (gjkzlMatch) data.gjkzl = parseInt(gjkzlMatch[1]) || 0;
            const fykzlMatch = xiulianText.match(/防御控制力[：:]\s*(\d+)/);
            if (fykzlMatch) data.fykzl = parseInt(fykzlMatch[1]) || 0;
            const fskzlMatch = xiulianText.match(/法术控制力[：:]\s*(\d+)/);
            if (fskzlMatch) data.fskzl = parseInt(fskzlMatch[1]) || 0;
            const kfkzlMatch = xiulianText.match(/抗法控制力[：:]\s*(\d+)/);
            if (kfkzlMatch) data.kfkzl = parseInt(kfkzlMatch[1]) || 0;
        }

        // "技能"页签：师门技能 + 生活技能
        if (skillTab) {
            skillTab.click();
            for (let i = 0; i < 30; i++) {
                await delay(100);
                const currentText = document.body.innerText;
                if (currentText.includes('师门技能') || currentText.includes('强身术') || currentText.includes('冥想')) break;
            }
            await delay(500);

            const skillText = document.body.innerText;

            const skillPattern = /师门技能[^\d]*(\d+)[^\d]*(\d+)[^\d]*(\d+)[^\d]*(\d+)[^\d]*(\d+)[^\d]*(\d+)[^\d]*(\d+)/;
            const skillMatch = skillText.match(skillPattern);
            if (skillMatch) {
                for (let i = 0; i < 7; i++) {
                    data['skill_' + i] = Math.min(parseInt(skillMatch[i + 1]) || 0, 180);
                }
            }

            const lifeSkillPatterns = {
                qs: /强身(?:术)?[：:\s]\s*(\d+)/,
                mx: /冥想[：:\s]\s*(\d+)/,
                cWeapon: /暗器(?:技巧)?[：:\s]\s*(\d+)/,
                cook: /烹饪(?:技巧)?[：:\s]\s*(\d+)/,
                zy: /中药(?:医理)?[：:\s]\s*(\d+)/,
                ys: /养生(?:之道)?[：:\s]\s*(\d+)/,
                js: /健身(?:术)?[：:\s]\s*(\d+)/,
                qj: /巧匠(?:之术)?[：:\s]\s*(\d+)/,
                strong: /强壮[：:\s]\s*(\d+)/,
                speed: /神速[：:\s]\s*(\d+)/
            };
            for (const [key, pattern] of Object.entries(lifeSkillPatterns)) {
                const match = skillText.match(pattern);
                if (match) data[key] = parseInt(match[1]) || 0;
            }
        }

        return data;
    } catch (e) {
        return {__error: '读取口袋版详情页失败: ' + (e && e.message ? e.message : String(e))};
    }
}

// 判断是否为角色详情页 URL（批量操作需要挑列表页标签）
function isDetailUrl(url, isPocket) {
    try {
        const u = new URL(url || '');
        if (isPocket) return u.pathname.indexOf('/cgi/mweb/equip/') !== -1;
        // 新版详情页：/web/equip/<serverid>/<eid>；旧版：/equip?s=..&eid=..
        return u.pathname.indexOf('/web/equip/') === 0
            || u.pathname === '/equip'
            || u.pathname.indexOf('/equip/') === 0;
    } catch (e) {
        return false;
    }
}

// 批量操作优先选择列表页标签：先看当前激活标签，再看最近访问的列表页标签
function pickBatchTab(tabs, isPocket) {
    if (!tabs || tabs.length === 0) return null;
    const active = tabs.find(t => t.active);
    if (active && !isDetailUrl(active.url, isPocket)) return active;
    const listTabs = tabs.filter(t => !isDetailUrl(t.url, isPocket));
    listTabs.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
    return listTabs[0] || active || tabs[0];
}

// 解析目标标签页：优先使用消息里指定的 tabId，否则取当前窗口激活标签页
function getTargetTab(request, callback) {
    if (request && request.tabId) {
        chrome.tabs.get(request.tabId, (tab) => {
            if (chrome.runtime.lastError || !tab) {
                callback(null, '目标标签页不存在或已关闭，请刷新标签页列表');
            } else {
                callback(tab);
            }
        });
        return;
    }
    chrome.tabs.query({active: true, currentWindow: true}, (tabs) => {
        if (!tabs || tabs.length === 0) {
            callback(null, '未找到当前标签页');
        } else {
            callback(tabs[0]);
        }
    });
}

// 确保侧边栏可用
chrome.runtime.onInstalled.addListener(() => {
    chrome.sidePanel.setOptions({
        enabled: true
    });
    // 预生成客户端标识，供服务端计数使用
    getOrCreateClientId().catch(() => {});
});


chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === "switchPage") {
        chrome.sidePanel.setOptions({ path: request.page });
        return;
    }

    // 查询「计算当前页」今日剩余次数（向服务端获取；失败时返回本地缓存）
    if (request.action === "getPageQuota") {
        fetchServerQuota().then((quota) => {
            sendResponse({ok: true, quota: quota, source: 'server'});
        }).catch((e) => {
            readCachedQuota().then((quota) => {
                sendResponse({
                    ok: false,
                    error: String(e && e.message ? e.message : e),
                    quota: quota,
                    source: 'cache'
                });
            });
        });
        return true;
    }

    // 查询/生成用于服务端计数的客户端标识
    if (request.action === "getClientId") {
        getOrCreateClientId().then((clientId) => {
            sendResponse({ok: true, clientId: clientId});
        }).catch((e) => {
            sendResponse({ok: false, error: String(e && e.message ? e.message : e)});
        });
        return true;
    }

    // 暂停批量计算
    if (request.action === "pauseBatchCalc") {
        isBatchPaused = true;
        return;
    }

    // 继续批量计算
    if (request.action === "resumeBatchCalc") {
        isBatchPaused = false;
        return;
    }

    // 停止批量计算
    if (request.action === "stopBatchCalc") {
        isBatchPaused = false;
        isBatchStopped = true;
        return;
    }


    // ========== 单个计算：PC 角色详情页 ==========
    if (request.action === "fetchData") {
        getTargetTab(request, (tab, error) => {
            if (!tab) {
                sendResponse({ok: false, error: error || '未找到目标标签页'});
                return;
            }
            chrome.scripting.executeScript({
                target: {tabId: tab.id},
                function: pcExtractDetailData
            }, (results) => {
                if (chrome.runtime.lastError) {
                    sendResponse({ok: false, error: '脚本注入失败: ' + chrome.runtime.lastError.message});
                    return;
                }
                const data = results && results[0] ? results[0].result : null;
                if (!data) {
                    sendResponse({ok: false, error: '页面未返回数据'});
                } else if (data.__error) {
                    sendResponse({ok: false, error: data.__error, url: tab.url});
                } else {
                    sendResponse({ok: true, data: data, url: tab.url});
                }
            });
        });
        return true;
    }

    // 跳转到首页（新版：调用列表页 store 的分页方法）
    if (request.action === "goToFirstPage") {
        chrome.tabs.query({url: "*://xyq.cbg.163.com/*"}, (tabs) => {
            if (!tabs || tabs.length === 0) {
                sendResponse({success: false, error: "未找到藏宝阁页面，请先打开藏宝阁"});
                return;
            }
            const tab = pickBatchTab(tabs, false);
            chrome.scripting.executeScript({
                target: {tabId: tab.id},
                world: "MAIN",
                function: pcGotoPage,
                args: [1]
            }, (results) => {
                if (chrome.runtime.lastError) {
                    sendResponse({success: false, error: "脚本注入失败: " + chrome.runtime.lastError.message});
                    return;
                }
                if (!results || !results[0]) {
                    sendResponse({success: false, error: "脚本未返回结果"});
                    return;
                }
                const r = results[0].result || {};
                sendResponse(r.success ? {success: true, page: 1} : {success: false, error: r.error || "翻页失败"});
            });
        });
        return true;
    }

    // 跳转到下一页（新版：调用列表页 store 的分页方法）
    if (request.action === "goToNextPage") {
        chrome.tabs.query({url: "*://xyq.cbg.163.com/*"}, (tabs) => {
            if (!tabs || tabs.length === 0) {
                sendResponse({success: false, error: "未找到藏宝阁页面，请先打开藏宝阁"});
                return;
            }
            const tab = pickBatchTab(tabs, false);
            chrome.scripting.executeScript({
                target: {tabId: tab.id},
                world: "MAIN",
                function: pcGetPageInfo
            }, (infoResults) => {
                if (chrome.runtime.lastError) {
                    sendResponse({success: false, error: "脚本注入失败: " + chrome.runtime.lastError.message});
                    return;
                }
                const info = (infoResults && infoResults[0] && infoResults[0].result) || {};
                const next = (info.curPage || 1) + 1;
                chrome.scripting.executeScript({
                    target: {tabId: tab.id},
                    world: "MAIN",
                    function: pcGotoPage,
                    args: [next]
                }, (results) => {
                    if (chrome.runtime.lastError) {
                        sendResponse({success: false, error: "脚本注入失败: " + chrome.runtime.lastError.message});
                        return;
                    }
                    if (!results || !results[0]) {
                        sendResponse({success: false, error: "脚本未返回结果"});
                        return;
                    }
                    const r = results[0].result || {};
                    sendResponse(r.success ? {success: true, page: next} : {success: false, error: r.error || "翻页失败"});
                });
            });
        });
        return true;
    }

    // 自动翻页批量计算（新版：读取 Pinia store 里的列表数据 + 调用 store 分页）
    if (request.action === "autoBatchFetch") {
        const totalPages = request.totalPages || 10;

        // 将 executeScript 包装为 Promise
        function execScript(tabId, opts) {
            return new Promise((resolve, reject) => {
                chrome.scripting.executeScript(Object.assign({target: {tabId}}, opts), (results) => {
                    if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
                    if (!results || !results[0]) return reject(new Error("脚本未返回结果"));
                    resolve(results[0].result);
                });
            });
        }

        function delay(ms) { return new Promise(r => setTimeout(r, ms)); }

        chrome.tabs.query({url: "*://xyq.cbg.163.com/*"}, async (tabs) => {
            if (!tabs || tabs.length === 0) {
                chrome.runtime.sendMessage({
                    action: "autoBatchProgress",
                    error: "未找到藏宝阁页面，请先打开藏宝阁列表页"
                });
                return;
            }
            const tab = pickBatchTab(tabs, false);
            const tabId = tab.id;

            try {
                // 获取当前页码和总页数（新版 pager 在列表 store 里）
                const pageInfo = await execScript(tabId, {world: "MAIN", function: pcGetPageInfo});
                const curPage = pageInfo.curPage || 1;
                const totalPage = pageInfo.totalPage || 1;
                // 实际计算页数 = 用户设置的页数 和 剩余页数 取较小值
                const remainingPages = totalPage - curPage + 1;
                const actualTotal = (remainingPages > 0) ? Math.min(totalPages, remainingPages) : totalPages;

                // 通知前端实际计算页数
                chrome.runtime.sendMessage({
                    action: "autoBatchProgress",
                    currentPage: 0,
                    totalPages: actualTotal,
                    status: "start"
                });

                // 重置状态
                isBatchPaused = false;
                isBatchStopped = false;

                for (let i = 0; i < actualTotal; i++) {
                    // 检查是否暂停或停止
                    const shouldContinue = await checkPauseState();
                    if (!shouldContinue) {
                        chrome.runtime.sendMessage({
                            action: "autoBatchProgress",
                            currentPage: i,
                            totalPages: actualTotal,
                            status: "end",
                            reason: "用户停止"
                        });
                        return;
                    }

                    // 通知前端当前进度
                    chrome.runtime.sendMessage({
                        action: "autoBatchProgress",
                        currentPage: i + 1,
                        totalPages: actualTotal,
                        status: "extracting"
                    });

                    // 提取当前页数据（新版数据在 Vue store 中，无需滚动/等待 DOM 渲染）
                    let pageData = await execScript(tabId, {world: "MAIN", function: pcExtractListData});
                    if (!pageData || pageData.__error || !pageData.results || pageData.results.length === 0) {
                        // 页面刚翻页时 store 可能还在请求，稍等重试一次
                        await delay(1500);
                        pageData = await execScript(tabId, {world: "MAIN", function: pcExtractListData});
                    }
                    if (!pageData || pageData.__error) {
                        chrome.runtime.sendMessage({
                            action: "autoBatchProgress",
                            currentPage: i + 1,
                            totalPages: actualTotal,
                            status: "end",
                            reason: (pageData && pageData.__error) || "未读取到列表数据"
                        });
                        return;
                    }

                    // 发回当前页数据
                    chrome.runtime.sendMessage({
                        action: "autoBatchProgress",
                        currentPage: i + 1,
                        totalPages: actualTotal,
                        results: pageData.results || [],
                        status: "pageDone"
                    });

                    // 如果不是最后一页，翻到下一页
                    if (i < actualTotal - 1) {
                        const current = (pageData.pager && pageData.pager.curPage) || curPage + i;
                        const target = current + 1;

                        const navResult = await execScript(tabId, {
                            world: "MAIN",
                            function: pcGotoPage,
                            args: [target]
                        });
                        if (!navResult || !navResult.success) {
                            chrome.runtime.sendMessage({
                                action: "autoBatchProgress",
                                currentPage: i + 1,
                                totalPages: actualTotal,
                                status: "end",
                                reason: (navResult && navResult.error) || "翻页失败"
                            });
                            break;
                        }

                        // 轮询等待页码变化（最多等 15 秒）
                        let pageChanged = false;
                        for (let retry = 0; retry < 30; retry++) {
                            await delay(500);
                            try {
                                const info = await execScript(tabId, {world: "MAIN", function: pcGetPageInfo});
                                if (info.curPage === target) {
                                    pageChanged = true;
                                    break;
                                }
                            } catch (e) {
                                // 页面正在加载，继续等待
                            }
                        }
                        if (!pageChanged) {
                            chrome.runtime.sendMessage({
                                action: "autoBatchProgress",
                                currentPage: i + 1,
                                totalPages: actualTotal,
                                status: "end",
                                reason: "翻页超时"
                            });
                            break;
                        }
                    }
                }

                // 全部完成
                chrome.runtime.sendMessage({
                    action: "autoBatchProgress",
                    currentPage: actualTotal,
                    totalPages: actualTotal,
                    status: "done"
                });
            } catch (e) {
                chrome.runtime.sendMessage({
                    action: "autoBatchProgress",
                    error: "自动计算失败: " + (e && e.message ? e.message : String(e))
                });
            }
        });
    }

    // 批量计算：提取当前列表页（新版：读取 Pinia store）
    if (request.action === "batchFetchData") {
        // 将 executeScript 包装为 Promise
        function execScript(tabId, opts) {
            return new Promise((resolve, reject) => {
                chrome.scripting.executeScript(Object.assign({target: {tabId}}, opts), (results) => {
                    if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
                    if (!results || !results[0]) return reject(new Error("脚本未返回结果"));
                    resolve(results[0].result);
                });
            });
        }

        function delay(ms) { return new Promise(r => setTimeout(r, ms)); }

        chrome.tabs.query({url: "*://xyq.cbg.163.com/*"}, async (tabs) => {
            if (!tabs || tabs.length === 0) {
                chrome.runtime.sendMessage({
                    action: "batchUpdateData",
                    error: "未找到藏宝阁页面，请先打开藏宝阁列表页"
                });
                return;
            }
            const tab = pickBatchTab(tabs, false);
            const tabId = tab.id;

            // 每日次数限制：先向服务端扣次数再提取，提取失败也计一次（避免被绕过）
            let gate;
            try {
                gate = await consumeServerQuota();
            } catch (e) {
                const cached = await readCachedQuota();
                chrome.runtime.sendMessage({
                    action: "batchUpdateData",
                    error: "无法连接次数服务，请稍后重试：" + (e && e.message ? e.message : String(e)),
                    quota: cached
                });
                return;
            }
            if (!gate.ok) {
                chrome.runtime.sendMessage({
                    action: "batchUpdateData",
                    error: '今日「计算当前页」次数已用完（' + gate.quota.limit + '/' + gate.quota.limit + '），请明天再试',
                    quota: gate.quota
                });
                return;
            }

            try {
                let pageData = await execScript(tabId, {world: "MAIN", function: pcExtractListData});
                if (!pageData || pageData.__error || !pageData.results || pageData.results.length === 0) {
                    await delay(1500);
                    pageData = await execScript(tabId, {world: "MAIN", function: pcExtractListData});
                }

                if (!pageData || pageData.__error) {
                    chrome.runtime.sendMessage({
                        action: "batchUpdateData",
                        error: (pageData && pageData.__error) || "提取失败",
                        quota: gate.quota
                    });
                } else if (!pageData.results || pageData.results.length === 0) {
                    chrome.runtime.sendMessage({
                        action: "batchUpdateData",
                        error: "未找到角色数据",
                        quota: gate.quota
                    });
                } else {
                    chrome.runtime.sendMessage({
                        action: "batchUpdateData",
                        results: pageData.results,
                        quota: gate.quota
                    });
                }
            } catch (e) {
                chrome.runtime.sendMessage({
                    action: "batchUpdateData",
                    error: "提取失败: " + (e && e.message ? e.message : String(e)),
                    quota: gate.quota
                });
            }
        });
    }

    // 批量计算：从已打开的角色详情页读取乾元丹/机缘。
    // 高价值检测只在用户点击「检测高价值」时执行，展开详情不会自动触发。
    if (request.action === "fetchQydFromDetail" && request.detailUrl) {
        const detailUrl = request.detailUrl;
        const ordersn = request.ordersn || '';
        const targetUrl = detailUrl.split('#')[0];

        // 列表页能拿到的数据（修炼、师门、生活技能）已经和详情页一致，
        // 这里只补列表页没有的乾元丹/机缘。刚打开的新标签页可能还没渲染完，失败时重试。
        function readFullDetail(tabId, attempt) {
            chrome.scripting.executeScript({
                target: {tabId: tabId},
                function: pcExtractDetailData
            }, (results) => {
                const data = (!chrome.runtime.lastError && results && results[0])
                    ? results[0].result : null;
                if (data && !data.__error) {
                    chrome.runtime.sendMessage({
                        action: "qydFetched",
                        detailUrl: detailUrl,
                        ordersn: ordersn,
                        qyd: data.qyd !== undefined ? data.qyd : null,
                        jyCur: data.jyCur !== undefined ? data.jyCur : null,
                        jyMax: data.jyMax !== undefined ? data.jyMax : null
                    });
                } else if (attempt < 3) {
                    setTimeout(() => readFullDetail(tabId, attempt + 1), 2000);
                }
            });
        }

        // 新版详情页是 SPA，刚打开时需要更多时间渲染；按 URL 前缀找标签页更稳
        function findDetailTab(cb) {
            chrome.tabs.query({url: "*://xyq.cbg.163.com/*"}, (tabs) => {
                const list = tabs || [];
                const hit = list.find(t => (t.url || '').split('#')[0] === targetUrl)
                    || list.find(t => targetUrl && (t.url || '').indexOf(targetUrl) === 0)
                    || list.find(t => (t.url || '').indexOf('/web/equip/') === 0
                        && ordersn && (t.url || '').indexOf(ordersn) !== -1);
                cb(hit || null);
            });
        }

        // 等待详情页加载完成
        setTimeout(() => {
            findDetailTab((tab) => {
                if (!tab) return;
                readFullDetail(tab.id, 0);
            });
        }, 4000);
    }

    // 批量检测高价值道具/召唤兽（逐条打开详情页，在后台标签页中进行）
    if (request.action === "batchHighValueScan" && Array.isArray(request.items) && request.items.length > 0) {
        runHighValueScan(request.items);
    }

    // 停止高价值检测
    if (request.action === "stopHighValueScan") {
        isHighValueScanStopped = true;
    }

    // ========== 单个计算：口袋版角色详情页 ==========
    if (request.action === "fetchPocketData") {
        getTargetTab(request, (tab, error) => {
            if (!tab) {
                sendResponse({ok: false, error: error || '未找到目标标签页'});
                return;
            }
            chrome.scripting.executeScript({
                target: {tabId: tab.id},
                function: pocketExtractDetailData
            }, (results) => {
                if (chrome.runtime.lastError) {
                    sendResponse({ok: false, error: '脚本注入失败: ' + chrome.runtime.lastError.message});
                    return;
                }
                const data = results && results[0] ? results[0].result : null;
                if (!data) {
                    sendResponse({ok: false, error: '页面未返回数据'});
                } else if (data.__error) {
                    sendResponse({ok: false, error: data.__error, url: tab.url});
                } else {
                    sendResponse({ok: true, data: data, url: tab.url});
                }
            });
        });
        return true;
    }

    // ========== 口袋版：批量计算数据抓取（当前页） ==========
    if (request.action === "batchFetchPocketData") {
        function execScript(tabId, opts) {
            return new Promise((resolve, reject) => {
                chrome.scripting.executeScript(Object.assign({target: {tabId}}, opts), (results) => {
                    if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
                    if (!results || !results[0]) return reject(new Error("脚本未返回结果"));
                    resolve(results[0].result);
                });
            });
        }

        function delay(ms) { return new Promise(r => setTimeout(r, ms)); }

        // 口袋版批量数据抓取：点击每个列表项进入详情页提取数据
        async function extractPocketBatchWithDetail(tabId) {
            // 1. 先获取列表中所有角色的基本信息（排除推荐角色）
            const listItems = await execScript(tabId, {function: () => {
                const items = document.querySelectorAll('.list-item-link.product-item.js_product_item');
                const result = [];
                items.forEach((item, domIndex) => {
                    // 排除推荐区域（root_j7DZQ）中的角色
                    if (item.closest('.root_j7DZQ')) return;
                    const name = item.querySelector('.name')?.textContent?.trim() || '';
                    const levelText = item.querySelector('.level')?.textContent?.trim() || '';
                    const priceText = item.querySelector('.price')?.textContent?.trim() || '';
                    const server = item.querySelector('.server')?.textContent?.trim() || '';
                    const attr = item.querySelector('.attr')?.textContent?.trim() || '';
                    result.push({ domIndex, name, levelText, priceText, server, attr });
                });
                return result;
            }});

            if (!listItems || listItems.length === 0) {
                return [];
            }

            const results = [];

            // 2. 逐个点击进入详情页提取数据
            for (let i = 0; i < listItems.length; i++) {
                const item = listItems[i];

                // 发送进度更新
                chrome.runtime.sendMessage({
                    action: "autoBatchProgress",
                    currentPage: i + 1,
                    totalPages: listItems.length,
                    status: "extracting"
                });

                // 点击列表项进入详情页（使用domIndex定位到原始DOM位置）
                const clickResult = await execScript(tabId, {function: (idx) => {
                    const items = document.querySelectorAll('.list-item-link.product-item.js_product_item');
                    if (!items || items.length === 0) return false;
                    const item = items[idx];
                    if (!item) return false;
                    item.click();
                    return true;
                }, args: [item.domIndex]});

                if (!clickResult) continue;

                // 等待详情页加载
                await delay(2000);

                // 检测详情页是否加载完成
                const detailLoaded = await execScript(tabId, {function: () => {
                    // 检测详情页特征元素
                    return document.querySelector('.page-role-detail') !== null
                        || document.querySelector('.product-content') !== null
                        || document.body.innerText.includes('攻击修炼');
                }});

                if (!detailLoaded) {
                    // 再等一会儿
                    await delay(1500);
                }

                // 从详情页提取数据和URL
                const detailData = await execScript(tabId, {function: async () => {
                    const data = {
                        price: 0,
                        qyd: 0, jyCur: 0, jyMax: 0,
                        gjxl: 0, gjxlUpper: 0, fsxl: 0, fsxlUpper: 0,
                        fyxl: 0, fyxlUpper: 0, kfxl: 0, kfxlUpper: 0,
                        gjkzl: 0, fskzl: 0, fykzl: 0, kfkzl: 0,
                        skill_0: 0, skill_1: 0, skill_2: 0, skill_3: 0,
                        skill_4: 0, skill_5: 0, skill_6: 0,
                        qs: 0, mx: 0, cWeapon: 0, cook: 0,
                        zy: 0, ys: 0, js: 0, qj: 0, strong: 0, speed: 0,
                        detailUrl: window.location.href
                    };

                    const delay = ms => new Promise(r => setTimeout(r, ms));

                    // 从详情页提取价格
                    const priceEl = document.querySelector('.price');
                    if (priceEl) {
                        data.price = parseFloat(priceEl.textContent.replace(/[^\d.]/g, '')) || 0;
                    }

                    // 从当前页面提取基础数据
                    const bodyText = document.body.innerText;

                    // 找到所有tab
                    const tabItems = document.querySelectorAll('.hair-tab .tabs .item');
                    let xiulianTab = null;
                    let skillTab = null;
                    tabItems.forEach(tab => {
                        const text = tab.textContent.trim();
                        if (text.includes('人物') || text.includes('修炼')) xiulianTab = tab;
                        if (text === '技能') skillTab = tab;
                    });

                    // 点击"人物/修炼"tab并读取修炼数据和乾元丹、机缘
                    if (xiulianTab) {
                        xiulianTab.click();
                        // 等待tab切换和内容加载（最多等待3秒）
                        for (let i = 0; i < 30; i++) {
                            await delay(100);
                            const currentText = document.body.innerText;
                            if (currentText.includes('攻击修炼') || currentText.includes('防御修炼')) {
                                break;
                            }
                        }
                        await delay(500);

                        const xiulianText = document.body.innerText;

                        // 乾元丹数量（在"人物/修炼"tab中）
                        const qydMatch = xiulianText.match(/新版乾元丹数量[：:]\s*(\d+)/);
                        if (qydMatch) data.qyd = parseInt(qydMatch[1]) || 0;

                        // 月饼粽子机缘（在"人物/修炼"tab中）
                        const jyMatch = xiulianText.match(/月饼粽子机缘[：:]\s*(\d+)\s*\/\s*(\d+)/);
                        if (jyMatch) {
                            data.jyCur = parseInt(jyMatch[1]) || 0;
                            data.jyMax = parseInt(jyMatch[2]) || 0;
                        }

                        // 人物修炼
                        const gjxlMatch = xiulianText.match(/攻击修炼[：:]\s*(\d+)(?:\/(\d+))?/);
                        if (gjxlMatch) { data.gjxl = parseInt(gjxlMatch[1]) || 0; data.gjxlUpper = parseInt(gjxlMatch[2]) || 0; }
                        const fyxlMatch = xiulianText.match(/防御修炼[：:]\s*(\d+)(?:\/(\d+))?/);
                        if (fyxlMatch) { data.fyxl = parseInt(fyxlMatch[1]) || 0; data.fyxlUpper = parseInt(fyxlMatch[2]) || 0; }
                        const fsxlMatch = xiulianText.match(/法术修炼[：:]\s*(\d+)(?:\/(\d+))?/);
                        if (fsxlMatch) { data.fsxl = parseInt(fsxlMatch[1]) || 0; data.fsxlUpper = parseInt(fsxlMatch[2]) || 0; }
                        const kfxlMatch = xiulianText.match(/抗法修炼[：:]\s*(\d+)(?:\/(\d+))?/);
                        if (kfxlMatch) { data.kfxl = parseInt(kfxlMatch[1]) || 0; data.kfxlUpper = parseInt(kfxlMatch[2]) || 0; }
                        // 宠物修炼
                        const gjkzlMatch = xiulianText.match(/攻击控制力[：:]\s*(\d+)/);
                        if (gjkzlMatch) data.gjkzl = parseInt(gjkzlMatch[1]) || 0;
                        const fykzlMatch = xiulianText.match(/防御控制力[：:]\s*(\d+)/);
                        if (fykzlMatch) data.fykzl = parseInt(fykzlMatch[1]) || 0;
                        const fskzlMatch = xiulianText.match(/法术控制力[：:]\s*(\d+)/);
                        if (fskzlMatch) data.fskzl = parseInt(fskzlMatch[1]) || 0;
                        const kfkzlMatch = xiulianText.match(/抗法控制力[：:]\s*(\d+)/);
                        if (kfkzlMatch) data.kfkzl = parseInt(kfkzlMatch[1]) || 0;
                    }

                    // 点击"技能"tab并读取师门技能和生活技能
                    if (skillTab) {
                        skillTab.click();
                        // 等待tab切换和内容加载（最多等待3秒）
                        for (let i = 0; i < 30; i++) {
                            await delay(100);
                            const currentText = document.body.innerText;
                            if (currentText.includes('师门技能') || currentText.includes('强身术') || currentText.includes('冥想')) {
                                break;
                            }
                        }
                        await delay(500);

                        const skillText = document.body.innerText;
                        // 师门技能
                        const skillPattern = /师门技能[^\d]*(\d+)[^\d]*(\d+)[^\d]*(\d+)[^\d]*(\d+)[^\d]*(\d+)[^\d]*(\d+)[^\d]*(\d+)/;
                        const skillMatch = skillText.match(skillPattern);
                        if (skillMatch) {
                            for (let j = 0; j < 7; j++) data['skill_' + j] = Math.min(parseInt(skillMatch[j + 1]) || 0, 180);
                        }
                        // 生活技能（支持多种分隔符格式）
                        const lifeSkillMap = {
                            qs: /强身(?:术)?[：:\s]\s*(\d+)/, mx: /冥想[：:\s]\s*(\d+)/,
                            cWeapon: /暗器(?:技巧)?[：:\s]\s*(\d+)/, cook: /烹饪(?:技巧)?[：:\s]\s*(\d+)/,
                            zy: /中药(?:医理)?[：:\s]\s*(\d+)/, ys: /养生(?:之道)?[：:\s]\s*(\d+)/,
                            js: /健身(?:术)?[：:\s]\s*(\d+)/, qj: /巧匠(?:之术)?[：:\s]\s*(\d+)/,
                            strong: /强壮[：:\s]\s*(\d+)/, speed: /神速[：:\s]\s*(\d+)/
                        };
                        for (const [key, pattern] of Object.entries(lifeSkillMap)) {
                            const match = skillText.match(pattern);
                            if (match) data[key] = parseInt(match[1]) || 0;
                        }
                    }

                    return data;
                }});

                // 返回列表页
                await execScript(tabId, {function: () => {
                    // 尝试点击返回按钮
                    const backBtn = document.querySelector('.iff-icon-back, .back, [class*="back"]');
                    if (backBtn) {
                        backBtn.click();
                    } else {
                        history.back();
                    }
                }});

                // 等待列表页加载
                await delay(2000);

                // 检测列表页是否加载完成
                const listLoaded = await execScript(tabId, {function: () => {
                    return document.querySelectorAll('.list-item-link.product-item.js_product_item').length > 0;
                }});

                if (!listLoaded) {
                    await delay(1500);
                }

                // 返回列表页后，滚动到当前处理的角色位置
                await execScript(tabId, {function: (idx) => {
                    const items = document.querySelectorAll('.list-item-link.product-item.js_product_item');
                    if (!items || items.length === 0) return;
                    const item = items[idx];
                    if (!item) return;
                    item.scrollIntoView({block: 'center', behavior: 'smooth'});
                }, args: [item.domIndex]});

                // 组合数据
                const levelMatch = item.levelText.match(/(\d+)/);
                const level = levelMatch ? parseInt(levelMatch[1]) : 0;
                const listPrice = parseFloat(item.priceText.replace(/[^\d.]/g, '')) || 0;

                // 门派从 .name 元素读取（如"神木林"）
                const school = item.name || '';

                // 优先使用详情页价格，如果为0则使用列表页价格
                const price = (detailData && detailData.price > 0) ? detailData.price : listPrice;

                const charData = {
                    ordersn: `pocket_${i}_${Date.now()}`,
                    name: item.name,
                    level,
                    school,
                    schoolCode: 0,
                    server: item.server,
                    price,
                    detailUrl: (detailData && detailData.detailUrl) || '',
                    ...(detailData || {})
                };

                results.push(charData);

                // 每处理完一个角色就发送结果，实现实时显示
                chrome.runtime.sendMessage({
                    action: "autoBatchProgress",
                    currentPage: i + 1,
                    totalPages: listItems.length,
                    results: [charData],
                    status: "pageDone"
                });
            }

            // 全部完成
            chrome.runtime.sendMessage({
                action: "autoBatchProgress",
                currentPage: listItems.length,
                totalPages: listItems.length,
                status: "done"
            });
        }

        chrome.tabs.query({url: "*://xyq-m.cbg.163.com/*", currentWindow: true}, async (tabs) => {
            if (!tabs || tabs.length === 0) {
                chrome.runtime.sendMessage({
                    action: "autoBatchProgress",
                    error: "未找到口袋版页面"
                });
                return;
            }
            const tab = pickBatchTab(tabs, true);
            const tabId = tab.id;

            try {
                await extractPocketBatchWithDetail(tabId);
            } catch (e) {
                chrome.runtime.sendMessage({
                    action: "autoBatchProgress",
                    error: "提取失败: " + e.message
                });
            }
        });
    }

    // ========== 口袋版：自动翻页批量计算 ==========
    if (request.action === "autoBatchPocketFetch") {
        const totalItems = request.totalItems || request.totalPages || 20; // 口袋版用数量而非页数

        function execScript(tabId, opts) {
            return new Promise((resolve, reject) => {
                chrome.scripting.executeScript(Object.assign({target: {tabId}}, opts), (results) => {
                    if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
                    if (!results || !results[0]) return reject(new Error("脚本未返回结果"));
                    resolve(results[0].result);
                });
            });
        }

        function delay(ms) { return new Promise(r => setTimeout(r, ms)); }

        // 从详情页提取数据的通用函数
        async function extractDetailDataFromPage() {
            const data = {
                price: 0,
                qyd: 0, jyCur: 0, jyMax: 0,
                gjxl: 0, gjxlUpper: 0, fsxl: 0, fsxlUpper: 0,
                fyxl: 0, fyxlUpper: 0, kfxl: 0, kfxlUpper: 0,
                gjkzl: 0, fskzl: 0, fykzl: 0, kfkzl: 0,
                skill_0: 0, skill_1: 0, skill_2: 0, skill_3: 0,
                skill_4: 0, skill_5: 0, skill_6: 0,
                qs: 0, mx: 0, cWeapon: 0, cook: 0,
                zy: 0, ys: 0, js: 0, qj: 0, strong: 0, speed: 0,
                detailUrl: window.location.href
            };

            const delay = ms => new Promise(r => setTimeout(r, ms));

            // 从详情页提取价格
            const priceEl = document.querySelector('.price_OskaR');
            if (priceEl) {
                data.price = parseFloat(priceEl.textContent.replace(/[^\d.]/g, '')) || 0;
            }

            // 找到所有tab
            const tabItems = document.querySelectorAll('.hair-tab .tabs .item');
            let xiulianTab = null;
            let skillTab = null;
            tabItems.forEach(tab => {
                const text = tab.textContent.trim();
                if (text.includes('人物') || text.includes('修炼')) xiulianTab = tab;
                if (text === '技能') skillTab = tab;
            });

            // 点击"人物/修炼"tab并读取修炼数据和乾元丹、机缘
            if (xiulianTab) {
                xiulianTab.click();
                // 等待tab切换和内容加载（最多等待3秒）
                for (let i = 0; i < 30; i++) {
                    await delay(100);
                    const currentText = document.body.innerText;
                    if (currentText.includes('攻击修炼') || currentText.includes('防御修炼')) {
                        break;
                    }
                }
                await delay(500);

                const xiulianText = document.body.innerText;

                // 乾元丹数量（在"人物/修炼"tab中）
                const qydMatch = xiulianText.match(/新版乾元丹数量[：:]\s*(\d+)/);
                if (qydMatch) data.qyd = parseInt(qydMatch[1]) || 0;

                // 月饼粽子机缘（在"人物/修炼"tab中）
                const jyMatch = xiulianText.match(/月饼粽子机缘[：:]\s*(\d+)\s*\/\s*(\d+)/);
                if (jyMatch) {
                    data.jyCur = parseInt(jyMatch[1]) || 0;
                    data.jyMax = parseInt(jyMatch[2]) || 0;
                }
                // 人物修炼
                const gjxlMatch = xiulianText.match(/攻击修炼[：:]\s*(\d+)(?:\/(\d+))?/);
                if (gjxlMatch) { data.gjxl = parseInt(gjxlMatch[1]) || 0; data.gjxlUpper = parseInt(gjxlMatch[2]) || 0; }
                const fyxlMatch = xiulianText.match(/防御修炼[：:]\s*(\d+)(?:\/(\d+))?/);
                if (fyxlMatch) { data.fyxl = parseInt(fyxlMatch[1]) || 0; data.fyxlUpper = parseInt(fyxlMatch[2]) || 0; }
                const fsxlMatch = xiulianText.match(/法术修炼[：:]\s*(\d+)(?:\/(\d+))?/);
                if (fsxlMatch) { data.fsxl = parseInt(fsxlMatch[1]) || 0; data.fsxlUpper = parseInt(fsxlMatch[2]) || 0; }
                const kfxlMatch = xiulianText.match(/抗法修炼[：:]\s*(\d+)(?:\/(\d+))?/);
                if (kfxlMatch) { data.kfxl = parseInt(kfxlMatch[1]) || 0; data.kfxlUpper = parseInt(kfxlMatch[2]) || 0; }
                // 宠物修炼
                const gjkzlMatch = xiulianText.match(/攻击控制力[：:]\s*(\d+)/);
                if (gjkzlMatch) data.gjkzl = parseInt(gjkzlMatch[1]) || 0;
                const fykzlMatch = xiulianText.match(/防御控制力[：:]\s*(\d+)/);
                if (fykzlMatch) data.fykzl = parseInt(fykzlMatch[1]) || 0;
                const fskzlMatch = xiulianText.match(/法术控制力[：:]\s*(\d+)/);
                if (fskzlMatch) data.fskzl = parseInt(fskzlMatch[1]) || 0;
                const kfkzlMatch = xiulianText.match(/抗法控制力[：:]\s*(\d+)/);
                if (kfkzlMatch) data.kfkzl = parseInt(kfkzlMatch[1]) || 0;
            }

            // 点击"技能"tab并读取师门技能和生活技能
            if (skillTab) {
                skillTab.click();
                // 等待tab切换和内容加载（最多等待3秒）
                for (let i = 0; i < 30; i++) {
                    await delay(100);
                    const currentText = document.body.innerText;
                    if (currentText.includes('师门技能') || currentText.includes('强身术') || currentText.includes('冥想')) {
                        break;
                    }
                }
                await delay(500);

                const skillText = document.body.innerText;
                // 师门技能
                const skillPattern = /师门技能[^\d]*(\d+)[^\d]*(\d+)[^\d]*(\d+)[^\d]*(\d+)[^\d]*(\d+)[^\d]*(\d+)[^\d]*(\d+)/;
                const skillMatch = skillText.match(skillPattern);
                if (skillMatch) {
                    for (let j = 0; j < 7; j++) data['skill_' + j] = Math.min(parseInt(skillMatch[j + 1]) || 0, 180);
                }
                // 生活技能（支持多种分隔符格式）
                const lifeSkillMap = {
                    qs: /强身(?:术)?[：:\s]\s*(\d+)/, mx: /冥想[：:\s]\s*(\d+)/,
                    cWeapon: /暗器(?:技巧)?[：:\s]\s*(\d+)/, cook: /烹饪(?:技巧)?[：:\s]\s*(\d+)/,
                    zy: /中药(?:医理)?[：:\s]\s*(\d+)/, ys: /养生(?:之道)?[：:\s]\s*(\d+)/,
                    js: /健身(?:术)?[：:\s]\s*(\d+)/, qj: /巧匠(?:之术)?[：:\s]\s*(\d+)/,
                    strong: /强壮[：:\s]\s*(\d+)/, speed: /神速[：:\s]\s*(\d+)/
                };
                for (const [key, pattern] of Object.entries(lifeSkillMap)) {
                    const match = skillText.match(pattern);
                    if (match) data[key] = parseInt(match[1]) || 0;
                }
            }

            return data;
        }

        chrome.tabs.query({url: "*://xyq-m.cbg.163.com/*", currentWindow: true}, async (tabs) => {
            if (!tabs || tabs.length === 0) {
                chrome.runtime.sendMessage({
                    action: "autoBatchProgress",
                    error: "未找到口袋版页面"
                });
                return;
            }
            const tab = pickBatchTab(tabs, true);
            const tabId = tab.id;

            try {
                // 口袋版使用无限滚动，需要滚动加载更多
                // 先获取当前可见列表项数量
                let processedCount = 0;
                let allResults = [];
                let consecutiveFailures = 0;
                const MAX_FAILURES = 3;

                // 重置状态
                isBatchPaused = false;
                isBatchStopped = false;

                chrome.runtime.sendMessage({
                    action: "autoBatchProgress",
                    currentPage: 0,
                    totalPages: totalItems,
                    status: "start"
                });

                while (processedCount < totalItems && consecutiveFailures < MAX_FAILURES) {
                    // 检查是否暂停或停止
                    const shouldContinue = await checkPauseState();
                    if (!shouldContinue) {
                        chrome.runtime.sendMessage({
                            action: "autoBatchProgress",
                            currentPage: processedCount,
                            totalPages: totalItems,
                            status: "end",
                            reason: "用户停止"
                        });
                        return;
                    }
                    // 获取当前列表项（排除推荐角色）
                    const listItems = await execScript(tabId, {function: () => {
                        const items = document.querySelectorAll('.list-item-link.product-item.js_product_item');
                        const result = [];
                        items.forEach((item, domIndex) => {
                            if (item.closest('.root_j7DZQ')) return;
                            const name = item.querySelector('.name')?.textContent?.trim() || '';
                            const levelText = item.querySelector('.level')?.textContent?.trim() || '';
                            const priceText = item.querySelector('.price')?.textContent?.trim() || '';
                            const server = item.querySelector('.server')?.textContent?.trim() || '';
                            const attr = item.querySelector('.attr')?.textContent?.trim() || '';
                            result.push({ domIndex, name, levelText, priceText, server, attr });
                        });
                        return result;
                    }});

                    if (!listItems || listItems.length === 0) {
                        consecutiveFailures++;
                        // 滚动加载更多
                        await execScript(tabId, {function: () => {
                            window.scrollTo({top: document.body.scrollHeight, behavior: 'smooth'});
                        }});
                        await delay(2000);
                        continue;
                    }

                    // 找到还未处理的项
                    const startIndex = allResults.length;
                    if (startIndex >= listItems.length) {
                        // 需要滚动加载更多
                        await execScript(tabId, {function: () => {
                            window.scrollTo({top: document.body.scrollHeight, behavior: 'smooth'});
                        }});
                        await delay(2000);

                        // 检查是否有新数据加载（排除推荐角色）
                        const newCount = await execScript(tabId, {function: () => {
                            const items = document.querySelectorAll('.list-item-link.product-item.js_product_item');
                            return Array.from(items).filter(item => !item.closest('.root_j7DZQ')).length;
                        }});
                        if (newCount <= listItems.length) {
                            consecutiveFailures++;
                        }
                        continue;
                    }

                    consecutiveFailures = 0;

                    // 处理当前批次（最多处理剩余需要的数量）
                    const batchSize = Math.min(listItems.length - startIndex, totalItems - processedCount);

                    for (let i = 0; i < batchSize; i++) {
                        // 检查是否暂停或停止
                        const shouldContinue = await checkPauseState();
                        if (!shouldContinue) {
                            chrome.runtime.sendMessage({
                                action: "autoBatchProgress",
                                currentPage: processedCount,
                                totalPages: totalItems,
                                status: "end",
                                reason: "用户停止"
                            });
                            return;
                        }

                        const itemIdx = startIndex + i;
                        const item = listItems[itemIdx];

                        chrome.runtime.sendMessage({
                            action: "autoBatchProgress",
                            currentPage: processedCount + 1,
                            totalPages: totalItems,
                            status: "extracting"
                        });

                        // 点击列表项进入详情页（使用domIndex定位到原始DOM位置）
                        const clickResult = await execScript(tabId, {function: (idx) => {
                            const items = document.querySelectorAll('.list-item-link.product-item.js_product_item');
                            if (!items || items.length === 0) return false;
                            const item = items[idx];
                            if (!item) return false;
                            item.click();
                            return true;
                        }, args: [item.domIndex]});

                        if (!clickResult) {
                            processedCount++;
                            continue;
                        }

                        // 等待详情页加载
                        await delay(2000);

                        // 提取详情数据
                        const detailData = await execScript(tabId, {function: extractDetailDataFromPage});

                        // 组合数据
                        const levelMatch = item.levelText.match(/(\d+)/);
                        const level = levelMatch ? parseInt(levelMatch[1]) : 0;
                        const listPrice = parseFloat(item.priceText.replace(/[^\d.]/g, '')) || 0;

                        // 门派从 .name 元素读取（如"神木林"）
                        const school = item.name || '';

                        // 优先使用详情页价格，如果为0则使用列表页价格
                        const price = (detailData && detailData.price > 0) ? detailData.price : listPrice;

                        allResults.push({
                            ordersn: `pocket_${itemIdx}_${Date.now()}`,
                            name: item.name,
                            level,
                            school,
                            schoolCode: 0,
                            server: item.server,
                            price,
                            detailUrl: (detailData && detailData.detailUrl) || '',
                            ...(detailData || {})
                        });

                        processedCount++;

                        // 先发送计算结果到批量结果表格显示
                        chrome.runtime.sendMessage({
                            action: "autoBatchProgress",
                            currentPage: processedCount,
                            totalPages: totalItems,
                            results: [allResults[allResults.length - 1]],
                            status: "pageDone"
                        });

                        // 返回列表页
                        await execScript(tabId, {function: () => {
                            const backBtn = document.querySelector('.iff-icon-back, .back, [class*="back"]');
                            if (backBtn) {
                                backBtn.click();
                            } else {
                                history.back();
                            }
                        }});

                        await delay(2000);

                        // 返回列表页后，滚动到当前处理的角色位置
                        await execScript(tabId, {function: (idx) => {
                            const items = document.querySelectorAll('.list-item-link.product-item.js_product_item');
                            if (!items || items.length === 0) return;
                            const item = items[idx];
                            if (!item) return;
                            item.scrollIntoView({block: 'center', behavior: 'smooth'});
                        }, args: [item.domIndex]});
                    }
                }

                chrome.runtime.sendMessage({
                    action: "autoBatchProgress",
                    currentPage: processedCount,
                    totalPages: totalItems,
                    status: "done"
                });
            } catch (e) {
                chrome.runtime.sendMessage({
                    action: "autoBatchProgress",
                    error: "口袋版自动计算失败: " + e.message
                });
            }
        });
    }
});



