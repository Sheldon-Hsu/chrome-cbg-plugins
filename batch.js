let globalCostData = null;
let currentMode = 'pc'; // 'pc' | 'pocket'，由 index.js 通过 chrome.storage.local 设置

// 解析比例值：空值默认1，允许0
function parseRatio(val) {
    let n = parseFloat(val);
    return isNaN(n) ? 1 : n;
}

// 当前页面上的四项比例
function currentRatios() {
    return {
        xiulian: parseRatio(document.getElementById('xiulian_ratio').value),
        bbxiu: parseRatio(document.getElementById('bbxiu_ratio').value),
        school_skill: parseRatio(document.getElementById('school_skill_ratio').value),
        life_skill: parseRatio(document.getElementById('life_skill_data_ratio').value)
    };
}

async function loadJSON() {
    try {
        const url = chrome.runtime.getURL('data/data.json');
        const response = await fetch(url);
        if (!response.ok) throw new Error('Network response was not ok');
        globalCostData = await response.json();
    } catch (error) {
        console.error('Failed to load JSON:', error);
    }
}

// ========== 高价值提示（道具 > 5 件 或 进阶召唤兽 > 1 只） ==========
function hvEscape(s) {
    return String(s === undefined || s === null ? '' : s).replace(/[&<>"']/g, function (c) {
        return {'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c];
    });
}

function hvReasonText(data) {
    if (!data) return '';
    let text = '';
    if (data.hvReasons && data.hvReasons.length) {
        text = data.hvReasons.join('；');
    } else {
        const parts = [];
        if (typeof data.hvItemCount === 'number') parts.push('道具 ' + data.hvItemCount + ' 件');
        if (typeof data.hvAdvancedPetCount === 'number') parts.push('进阶召唤兽 ' + data.hvAdvancedPetCount + ' 只');
        text = parts.join('；');
    }
    if (data.hvError) text += (text ? '；' : '') + data.hvError;
    return text;
}

function hvBannerHTML(data) {
    if (!data || !data.hvHigh) return '';
    return '<div class="dp-hv-banner"><strong>⚠ 该角色可能携带高价值装备/召唤兽</strong>'
        + '<div>' + hvEscape(hvReasonText(data) || '满足提示条件') + '</div></div>';
}

// 在结果行的门派单元格里加/去“高价值”标记
function applyHighValueToRow(row, data) {
    if (!row || !row.cells) return;
    const firstCell = row.cells[0];
    if (!firstCell) return;
    let badge = firstCell.querySelector('.hv-badge');
    if (data && data.hvHigh) {
        row.classList.add('high-value-row');
        if (!badge) {
            badge = document.createElement('span');
            badge.className = 'hv-badge';
            firstCell.appendChild(badge);
        }
        badge.textContent = '⚠ 高价值';
        badge.title = hvReasonText(data) || '满足高价值提示条件';
    } else {
        if (badge) badge.remove();
        row.classList.remove('high-value-row');
    }
}

// 在已展开的详情面板顶部加/去提示条
function updateDetailPanelHighValue(panel, data) {
    if (!panel) return;
    let banner = panel.querySelector('.dp-hv-banner');
    if (data && data.hvHigh) {
        if (!banner) {
            banner = document.createElement('div');
            banner.className = 'dp-hv-banner';
            const header = panel.querySelector('.dp-header');
            if (header && header.parentNode === panel) {
                panel.insertBefore(banner, header.nextSibling);
            } else {
                panel.insertBefore(banner, panel.firstChild);
            }
        }
        banner.innerHTML = '<strong>⚠ 该角色可能携带高价值装备/召唤兽</strong>'
            + '<div>' + hvEscape(hvReasonText(data) || '满足提示条件') + '</div>';
    } else if (banner) {
        banner.remove();
    }
}

function findBatchRowByOrdersn(ordersn) {
    if (!ordersn) return null;
    const rows = document.querySelectorAll('#batch_tbody tr[data-ordersn]');
    for (let i = 0; i < rows.length; i++) {
        if (rows[i].dataset.ordersn === ordersn) return rows[i];
    }
    return null;
}

function findBatchRowByDetailUrl(url) {
    if (!url) return null;
    const normalized = String(url).split('#')[0];
    const rows = document.querySelectorAll('#batch_tbody tr[data-ordersn]');
    for (let i = 0; i < rows.length; i++) {
        const u = (rows[i].dataset.detailUrl || '').split('#')[0];
        if (u && u === normalized) return rows[i];
    }
    return null;
}

// 重新抓取同一角色时，保留已经检测过的高价值结果
const HV_FIELDS = ['hvDone', 'hvHigh', 'hvItemCount', 'hvItemBreakdown', 'hvAdvancedPetCount',
    'hvPetChecked', 'hvPetCount', 'hvLxValues', 'hvReasons', 'hvError'];
// 列表页 JSON 里没有、只能点开详情页补的字段。
// 其余参与计算的字段（修炼/宠修/师门/生活技能）列表页已经按官方配置精确提取，
// 和单算窗口同一口径，不需要再用详情页回填。
const DETAIL_CALC_FIELDS = ['qyd', 'jyCur', 'jyMax'];

function mergePreservingHighValue(map, r) {
    const prev = map[r.ordersn];
    if (prev) {
        HV_FIELDS.forEach(function (k) {
            if (prev[k] !== undefined) r[k] = prev[k];
        });
        DETAIL_CALC_FIELDS.forEach(function (k) {
            if ((r[k] === undefined || r[k] === 0 || r[k] === '') && prev[k] !== undefined) r[k] = prev[k];
        });
    }
    map[r.ordersn] = r;
}

// 人物修炼的有效上限只有两档：145 级以下 21，145 级及以上 25。
// 修炼上限被“改”到超过该等级的有效值时，超出部分不计价。
function effectiveXiuUpper(charLevel) {
    const lv = parseInt(charLevel);
    if (!lv || lv <= 0) return 25; // 等级未知时不额外限制
    return lv >= 145 ? 25 : 21;
}

// 纯计算函数：从数据对象计算消耗，不操作 DOM
function calculateFromData(charData, costData, yxbPrice, guoziPriceVal, ratios) {
    function lookupCost(type, level, upper) {
        if (!level) level = 0;
        let cost = 0;
        if (type === "bbxiu") {
            let entry = costData[type][level.toString()];
            if (!entry) return null;
            cost = parseFloat(entry["guozi_size"]) * guoziPriceVal;
        } else {
            let entry = costData[type][level.toString()];
            if (!entry) return null;
            cost = entry["totalcost"];
            if (upper !== 0 && upper > 20) {
                let xiu_upper_times = costData["xiulianshangxian"][upper.toString()];
                if (xiu_upper_times) {
                    cost += xiu_upper_times["times"] * (type === "fangxiu" ? 2 : 3);
                }
            }
        }
        return cost;
    }

    let total_origin = 0;
    let total_discount = 0;

    // 修炼（上限按角色等级折算有效值，超出部分不计价）
    let r = ratios.xiulian;
    const xiuCap = effectiveXiuUpper(charData.level);
    let items = [
        {type: "qianyuandan", level: charData.qyd, upper: 0},
        {type: "gongxiu", level: charData.gjxl, upper: Math.min(parseInt(charData.gjxlUpper) || 0, xiuCap)},
        {type: "gongxiu", level: charData.fsxl, upper: Math.min(parseInt(charData.fsxlUpper) || 0, xiuCap)},
        {type: "fangxiu", level: charData.fyxl, upper: Math.min(parseInt(charData.fyxlUpper) || 0, xiuCap)},
        {type: "fangxiu", level: charData.kfxl, upper: Math.min(parseInt(charData.kfxlUpper) || 0, xiuCap)}
    ];
    items.forEach(item => {
        let c = lookupCost(item.type, item.level, item.upper);
        if (c !== null) { total_origin += c; total_discount += c * r; }
    });

    // 宠修
    r = ratios.bbxiu;
    let bbItems = [charData.gjkzl, charData.fskzl, charData.fykzl, charData.kfkzl];
    bbItems.forEach(level => {
        let c = lookupCost("bbxiu", level, 0);
        if (c !== null) { total_origin += c; total_discount += c * r; }
    });

    // 师门技能
    r = ratios.school_skill;
    let skillItems = [charData.skill_0, charData.skill_1, charData.skill_2,
                      charData.skill_3, charData.skill_4, charData.skill_5, charData.skill_6];
    skillItems.forEach(level => {
        let c = lookupCost("school_skill", level, 0);
        if (c !== null) { total_origin += c; total_discount += c * r; }
    });

    // 生活技能
    r = ratios.life_skill;
    let lifeItems = [
        {type: "qiangzhuang", level: charData.speed},
        {type: "qiangzhuang", level: charData.strong},
        {type: "life_skill", level: charData.qs},
        {type: "life_skill", level: charData.mx},
        {type: "life_skill", level: charData.cWeapon},
        {type: "life_skill", level: charData.cook},
        {type: "life_skill", level: charData.zy},
        {type: "life_skill", level: charData.ys},
        {type: "life_skill", level: charData.js},
        {type: "life_skill", level: charData.qj}
    ];
    lifeItems.forEach(item => {
        let c = lookupCost(item.type, item.level, 0);
        if (c !== null) { total_origin += c; total_discount += c * r; }
    });

    let rmbOrigin = (total_origin * yxbPrice).toFixed(0);
    let rmbDiscount = (total_discount * yxbPrice).toFixed(0);

    // 机缘加成：若 (最大-当前) <= 3，加500RMB
    let jyCur = charData.jyCur || 0;
    let jyMax = charData.jyMax || 0;
    if (jyMax > 0 && jyMax - jyCur <= 3) {
        rmbOrigin = (parseFloat(rmbOrigin) + 500).toFixed(0);
        rmbDiscount = (parseFloat(rmbDiscount) + 500).toFixed(0);
    }

    let discount = charData.price > 0 ? (charData.price / rmbDiscount * 10).toFixed(2) : '—';

    return {
        total_origin: total_origin,
        total_discount: total_discount,
        rmbOrigin: rmbOrigin,
        rmbDiscount: rmbDiscount,
        discount: discount
    };
}

function buildDetailPanelHTML(char) {
    function fv(val) { return val || 0; }
    // 带复选框的字段
    function field(label, checkId, inputs) {
        return '<div class="dp-field"><label>' + label + '</label><div class="dp-input-row">'
            + '<input type="checkbox" checked data-check="' + checkId + '">'
            + inputs + '</div></div>';
    }
    // 无复选框的字段
    function fieldNoChk(label, inputs) {
        return '<div class="dp-field"><label>' + label + '</label><div class="dp-input-row">'
            + inputs + '</div></div>';
    }
    function inp(key, val, extra) {
        let v = (val === '' || val === undefined || val === null) ? '' : (val || 0);
        return '<input data-key="' + key + '" value="' + v + '"' + (extra || '') + '>';
    }

    return '<div class="detail-panel">'
        + '<div class="dp-header"><strong>' + char.school + ' Lv.' + char.level + ' — ￥' + char.price + '</strong>'
        + '<button class="dp-close" title="关闭">&times;</button></div>'
        + hvBannerHTML(char)

        + '<div class="dp-section"><div class="dp-section-title">修炼</div><div class="dp-fields">'
        + field('乾元丹', 'qyd', inp('qyd', char.qyd))
        + '<div class="dp-field"><label>机缘</label><div class="dp-input-row">'
            + '<input type="checkbox" checked data-check="jyCur">'
            + inp('jyCur', char.jyCur || 0) + '/' + inp('jyMax', char.jyMax || 0, ' style="width:30px;background:#f0f0f0" readonly')
            + '</div></div>'
        + field('攻修', 'gjxl', inp('gjxl', char.gjxl) + inp('gjxlUpper', char.gjxlUpper, ' placeholder="上限"'))
        + field('法修', 'fsxl', inp('fsxl', char.fsxl) + inp('fsxlUpper', char.fsxlUpper, ' placeholder="上限"'))
        + field('防修', 'fyxl', inp('fyxl', char.fyxl) + inp('fyxlUpper', char.fyxlUpper, ' placeholder="上限"'))
        + field('法抗', 'kfxl', inp('kfxl', char.kfxl) + inp('kfxlUpper', char.kfxlUpper, ' placeholder="上限"'))
        + '</div></div>'

        + '<div class="dp-section"><div class="dp-section-title">宠修</div><div class="dp-fields">'
        + field('BB攻修', 'gjkzl', inp('gjkzl', char.gjkzl))
        + field('BB法修', 'fskzl', inp('fskzl', char.fskzl))
        + field('BB防修', 'fykzl', inp('fykzl', char.fykzl))
        + field('BB法抗', 'kfkzl', inp('kfkzl', char.kfkzl))
        + '</div></div>'

        + '<div class="dp-section"><div class="dp-section-title">师门技能</div><div class="dp-fields">'
        + field('技能1', 'skill_0', inp('skill_0', char.skill_0))
        + field('技能2', 'skill_1', inp('skill_1', char.skill_1))
        + field('技能3', 'skill_2', inp('skill_2', char.skill_2))
        + field('技能4', 'skill_3', inp('skill_3', char.skill_3))
        + field('技能5', 'skill_4', inp('skill_4', char.skill_4))
        + field('技能6', 'skill_5', inp('skill_5', char.skill_5))
        + field('技能7', 'skill_6', inp('skill_6', char.skill_6))
        + '</div></div>'

        + '<div class="dp-section"><div class="dp-section-title">生活技能</div><div class="dp-fields">'
        + field('强身', 'qs', inp('qs', char.qs))
        + field('冥想', 'mx', inp('mx', char.mx))
        + field('暗器', 'cWeapon', inp('cWeapon', char.cWeapon))
        + field('烹饪', 'cook', inp('cook', char.cook))
        + field('中药', 'zy', inp('zy', char.zy))
        + field('养生', 'ys', inp('ys', char.ys))
        + field('健身', 'js', inp('js', char.js))
        + field('巧匠', 'qj', inp('qj', char.qj))
        + field('神速', 'speed', inp('speed', char.speed))
        + field('强壮', 'strong', inp('strong', char.strong))
        + '</div></div>'

        + '<div class="dp-section"><div class="dp-section-title">页面售价</div><div class="dp-fields">'
        + fieldNoChk('价格（元）', inp('price', char.price))
        + '</div></div>'

        + '<div class="dp-actions">'
        + '<button class="btn btn-primary dp-calc-btn"><i class="fas fa-calculator"></i> 重新计算</button>'
        + '<div class="dp-result"><span>计算值: ￥<span class="dp-rmb">—</span></span>'
        + '<span>折扣: <span class="dp-discount">—</span></span></div>'
        + '</div>'

        + '</div>';
}

function bindDetailPanelEvents(panel, char) {
    panel.querySelector('.dp-close').addEventListener('click', function () {
        panel.closest('.detail-row').remove();
    });

    panel.querySelector('.dp-calc-btn').addEventListener('click', function () {
        let yxbPrice = parseFloat(document.getElementById('yxbPrice_value').value);
        let guoziPrice = parseFloat(document.getElementById('guoziPrice_value').value);
        if (!yxbPrice || !guoziPrice) {
            alert("先输入游戏币价格和修炼果价格");
            return;
        }

        const ratios = currentRatios();

        // 构建 checkbox 映射：key -> 是否勾选
        const checked = {};
        panel.querySelectorAll('input[data-check]').forEach(cb => {
            checked[cb.dataset.check] = cb.checked;
        });

        // 读取字段值，未勾选的项置 0
        const edited = {};
        panel.querySelectorAll('input[data-key]').forEach(input => {
            const key = input.dataset.key;
            // 查找对应 checkbox：精确匹配或去掉 Upper 后缀匹配
            const cbKey = checked[key] !== undefined ? key : key.replace(/Upper$/, '');
            const isEnabled = checked[cbKey] !== undefined ? checked[cbKey] : true;
            edited[key] = isEnabled ? (parseFloat(input.value) || 0) : 0;
        });

        // 等级不在可编辑字段里，补上供修炼有效上限使用
        edited.level = char.level;

        const calc = calculateFromData(edited, globalCostData, yxbPrice, guoziPrice, ratios);
        panel.querySelector('.dp-rmb').textContent = '￥' + calc.rmbDiscount;
        const d = parseFloat(calc.discount);
        const discountEl = panel.querySelector('.dp-discount');
        discountEl.textContent = calc.discount === '—' ? '—' : calc.discount + '折';
        discountEl.style.color = (d > 0 && d <= 5) ? '#28a745' : (d > 5 && d <= 6.5) ? '#e67e22' : '#e74c3c';
    });
}

document.addEventListener('DOMContentLoaded', async function () {
    await loadJSON();

    // 从存储中读取模式
    chrome.storage.local.get('calcMode', function (result) {
        currentMode = result.calcMode || 'pc';
        const modeTag = document.getElementById('mode_tag');
        if (modeTag) {
            modeTag.textContent = currentMode === 'pocket' ? '口袋版' : '电脑版';
        }

        // 根据模式显示/隐藏对应的按钮和标签
        const pcButtons = document.getElementById('pc_buttons');
        const pocketButtons = document.getElementById('pocket_buttons');
        const pageCountLabel = document.getElementById('page_count_label');
        const firstPageBtn = document.getElementById('first_page_btn');
        const nextPageBtn = document.getElementById('next_page_btn');

        if (currentMode === 'pocket') {
            // 口袋版模式
            if (pcButtons) pcButtons.style.display = 'none';
            if (pocketButtons) pocketButtons.style.display = 'flex';
            if (pageCountLabel) pageCountLabel.textContent = '自动计算角色数';
            // 隐藏首页和下一页按钮（口袋版不需要）
            if (firstPageBtn) firstPageBtn.style.display = 'none';
            if (nextPageBtn) nextPageBtn.style.display = 'none';
        } else {
            // 电脑版模式
            if (pcButtons) pcButtons.style.display = 'flex';
            if (pocketButtons) pocketButtons.style.display = 'none';
            if (pageCountLabel) pageCountLabel.textContent = '自动翻页数';
            if (firstPageBtn) firstPageBtn.style.display = '';
            if (nextPageBtn) nextPageBtn.style.display = '';
        }
    });

    const batchBtn = document.getElementById('batch_data');
    const backBtn = document.getElementById('back_btn');
    const firstPageBtn = document.getElementById('first_page_btn');
    const autoBatchBtn = document.getElementById('auto_batch_btn');
    const pocketBatchBtn = document.getElementById('pocket_batch_btn');
    const pageCountInput = document.getElementById('page_count');
    const addToCompareCheckbox = document.getElementById('addToCompare');
    const clearCacheBtn = document.getElementById('clearCacheBtn');
    const cacheStatusEl = document.getElementById('cacheStatus');
    const nextPageBtn = document.getElementById('next_page_btn');
    const pauseBtn = document.getElementById('pause_btn');
    const stopBtn = document.getElementById('stop_btn');
    const pauseButtons = document.getElementById('pause_buttons');
    const pageQuotaEl = document.getElementById('page_quota');
    const PAGE_QUOTA_KEY = 'batchPageCalcQuota';
    const PAGE_QUOTA_LIMIT = 50;
    let pageQuota = null;
    let pageQuotaAwaiting = false;
    let pageQuotaTimer = null;

    // ===== 「计算当前页」每日次数显示 =====
    // 计数由服务端负责；background.js 会把服务端返回的 quota 写入 chrome.storage.local 缓存。
    // 这里监听 storage.onChanged 显示缓存，并主动向 background 拉取服务端最新值。
    function quotaDateKey() {
        const d = new Date();
        return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    }

    function normalizePageQuota(raw) {
        // 服务端返回的 quota 结构：{date, used, limit, remaining}，直接使用
        if (raw && typeof raw === 'object' &&
            Number.isFinite(Number(raw.limit)) && Number.isFinite(Number(raw.remaining))) {
            const limit = Math.max(0, Math.floor(Number(raw.limit)));
            const remaining = Math.max(0, Math.floor(Number(raw.remaining)));
            const used = Number.isFinite(Number(raw.used))
                ? Math.max(0, Math.floor(Number(raw.used)))
                : Math.max(0, limit - remaining);
            return {date: raw.date || '', used: used, limit: limit, remaining: remaining};
        }
        // 兼容旧版本地缓存 {date, used}
        const today = quotaDateKey();
        const used = raw && raw.date === today ? Math.max(0, parseInt(raw.used, 10) || 0) : 0;
        return {
            date: today,
            used: used,
            limit: PAGE_QUOTA_LIMIT,
            remaining: Math.max(0, PAGE_QUOTA_LIMIT - used)
        };
    }

    function updateBatchButtonState() {
        if (!batchBtn) return;
        const exhausted = pageQuota && pageQuota.remaining <= 0;
        batchBtn.disabled = !!exhausted || pageQuotaAwaiting;
        batchBtn.title = exhausted ? '今日次数已用完，请明天再试' : '';
    }

    function renderPageQuota(q) {
        pageQuota = q || normalizePageQuota(null);
        if (pageQuotaEl) {
            pageQuotaEl.textContent = '今日剩余 ' + pageQuota.remaining + '/' + pageQuota.limit + ' 次';
            pageQuotaEl.classList.toggle('exhausted', pageQuota.remaining <= 0);
            pageQuotaEl.title = '每天最多 ' + pageQuota.limit + ' 次，按服务端日期 0 点重置';
        }
        updateBatchButtonState();
    }

    function syncPageQuotaFromStorage() {
        return new Promise((resolve) => {
            chrome.storage.local.get([PAGE_QUOTA_KEY], (data) => {
                resolve(normalizePageQuota(data && data[PAGE_QUOTA_KEY]));
            });
        }).then((q) => {
            renderPageQuota(q);
            return q;
        });
    }

    // 向 background 拉取服务端最新次数（失败时 background 会带回本地缓存）
    function refreshPageQuotaFromServer() {
        return new Promise((resolve) => {
            try {
                chrome.runtime.sendMessage({action: 'getPageQuota'}, (resp) => {
                    if (chrome.runtime.lastError) {
                        resolve(null);
                        return;
                    }
                    if (resp && resp.quota) {
                        renderPageQuota(normalizePageQuota(resp.quota));
                    }
                    resolve(resp || null);
                });
            } catch (e) {
                resolve(null);
            }
        });
    }

    // 不需要后台回包的消息：给个空回调吞掉 lastError，避免控制台刷
    // "The message port closed before a response was received"
    function sendBackground(message) {
        try {
            chrome.runtime.sendMessage(message, () => { void chrome.runtime.lastError; });
        } catch (e) {
            // 扩展上下文失效等情况，忽略
        }
    }

    pageQuota = normalizePageQuota(null);
    renderPageQuota(pageQuota);
    syncPageQuotaFromStorage();
    if (chrome.storage && chrome.storage.onChanged) {
        chrome.storage.onChanged.addListener((changes, areaName) => {
            if (areaName === 'local' && changes[PAGE_QUOTA_KEY]) {
                renderPageQuota(normalizePageQuota(changes[PAGE_QUOTA_KEY].newValue));
            }
        });
    }

    // 首次打开批量页时向服务端拉取最新次数（失败则保留本地缓存显示）
    refreshPageQuotaFromServer();

    // 跨天自动刷新：到本地时间 0 点后向服务端重新拉取（服务端按日期重置）
    function scheduleMidnightQuotaRefresh() {
        const now = new Date();
        const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 5);
        const wait = Math.max(1000, nextMidnight.getTime() - now.getTime());
        setTimeout(async () => {
            await refreshPageQuotaFromServer();
            scheduleMidnightQuotaRefresh();
        }, wait);
    }
    scheduleMidnightQuotaRefresh();

    // 侧边栏从后台切回前台时也向服务端同步一次（防止定时器被系统休眠/节流延迟）
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) refreshPageQuotaFromServer();
    });
    window.addEventListener('focus', () => {
        refreshPageQuotaFromServer();
    });

    // 自动计算状态标记
    let isAutoBatching = false;
    let isPaused = false;

    // 高价值检测状态
    let hvScanning = false;

    // 缓存原始数据和计算结果（按 ordersn 去重）
    let cachedRawData = [];
    let cachedCalcResults = [];
    // 存储每行的完整角色数据（供点击展开详情面板使用）
    let charDataMap = {};

    function updateCacheStatus() {
        if (cachedRawData.length > 0) {
            cacheStatusEl.textContent = '已缓存 ' + cachedRawData.length + ' 个角色';
            clearCacheBtn.style.display = 'inline-block';
        } else {
            cacheStatusEl.textContent = '';
            clearCacheBtn.style.display = 'none';
        }
    }

    // 表头排序
    let currentSortCol = 'discount'; // 'discount' | 'diff'
    let discountAsc = true;   // 折扣默认正序
    let diffAsc = false;      // 差值默认倒序

    function sortTableRows() {
        const tbodyEl = document.getElementById('batch_tbody');
        const allDataRows = Array.from(tbodyEl.querySelectorAll('tr:not(.detail-row)'));
        const detailRows = Array.from(tbodyEl.querySelectorAll('.detail-row'));

        const getVal = (row, col) => {
            const cells = row.querySelectorAll('td');
            if (col === 'discount') {
                const text = cells[4] ? cells[4].textContent : '';
                const match = text.match(/([\d.]+)折/);
                return match ? parseFloat(match[1]) : 999;
            } else {
                const text = cells[5] ? cells[5].textContent : '';
                return parseFloat(text) || 0;
            }
        };

        const asc = currentSortCol === 'discount' ? discountAsc : diffAsc;
        allDataRows.sort((a, b) => {
            const va = getVal(a, currentSortCol);
            const vb = getVal(b, currentSortCol);
            return asc ? (va - vb) : (vb - va);
        });

        // 移除所有行，按排序后顺序重新插入
        detailRows.forEach(r => r.remove());
        allDataRows.forEach(row => tbodyEl.appendChild(row));
    }

    // 表头点击事件
    document.getElementById('th_discount').addEventListener('click', function () {
        if (currentSortCol === 'discount') {
            discountAsc = !discountAsc;
        } else {
            currentSortCol = 'discount';
            discountAsc = true;
        }
        this.textContent = '折扣 ' + (discountAsc ? '▼' : '▲');
        document.getElementById('th_diff').textContent = '差值';
        sortTableRows();
    });

    document.getElementById('th_diff').addEventListener('click', function () {
        if (currentSortCol === 'diff') {
            diffAsc = !diffAsc;
        } else {
            currentSortCol = 'diff';
            diffAsc = false;
        }
        this.textContent = '差值 ' + (diffAsc ? '▼' : '▲');
        document.getElementById('th_discount').textContent = '折扣';
        sortTableRows();
    });

    // 点击行：展开详情面板（事件委托，只绑定一次）
    document.getElementById('batch_tbody').addEventListener('click', function (e) {
        const link = e.target.closest('a');
        if (link) e.preventDefault();

        const tbodyEl = this;
        const row = e.target.closest('tr');
        if (!row || row.classList.contains('detail-row') || row.parentElement !== tbodyEl) return;

        const detailUrl = row.dataset.detailUrl || '';

        // 切换详情面板
        const existing = tbodyEl.querySelector('.detail-row');
        if (existing && existing.previousElementSibling === row) {
            if (detailUrl) {
                chrome.tabs.query({url: detailUrl}, function (tabs) {
                    tabs.forEach(t => chrome.tabs.remove(t.id));
                });
            }
            existing.remove();
            return;
        }

        // 展开：新标签页打开角色详情，并从详情页读取乾元丹
        if (detailUrl) {
            window.open(detailUrl, '_blank');
            sendBackground({
                action: "fetchQydFromDetail",
                detailUrl: detailUrl,
                ordersn: row.dataset.ordersn || ''
            });
        }
        if (existing) existing.remove();

        // 从 charDataMap 读取完整角色数据构建详情面板
        const ordersn = row.dataset.ordersn;
        let charData = ordersn ? charDataMap[ordersn] : null;
        if (!charData) {
            const cells = row.querySelectorAll('td');
            charData = {
                school: cells[0] ? cells[0].textContent.trim() : '',
                level: cells[1] ? cells[1].textContent.trim() : '',
                price: cells[2] ? cells[2].textContent.replace('￥', '').trim() : '',
                rmbOrigin: cells[3] ? cells[3].textContent.replace('￥', '').trim() : '',
                discount: cells[4] ? cells[4].textContent.replace('折', '').trim() : '—',
                detailUrl: detailUrl
            };
        }
        const detailTr = document.createElement('tr');
        detailTr.className = 'detail-row';
        const td = document.createElement('td');
        td.colSpan = 6;
        td.innerHTML = buildDetailPanelHTML(charData);
        detailTr.appendChild(td);
        row.after(detailTr);
        bindDetailPanelEvents(detailTr, charData);
    });

    // 用当前比例重新计算所有缓存数据
    function recalculateAll(rawData, yxbPrice, guoziPrice, ratios, ignoreHuanian) {
        let calcResults = [];
        let errorCount = 0;
        let huanianCount = 0;
        rawData.forEach(charData => {
            if (ignoreHuanian && charData.server && charData.server.indexOf('花样年华') !== -1) {
                huanianCount++;
                return;
            }
            try {
                let calc = calculateFromData(charData, globalCostData, yxbPrice, guoziPrice, ratios);
                calcResults.push({...charData, ...calc});
            } catch (e) {
                console.warn('计算失败:', charData.name, e);
                errorCount++;
            }
        });
        calcResults.sort((a, b) => {
            let da = parseFloat(a.discount) || 999;
            let db = parseFloat(b.discount) || 999;
            return da - db;
        });
        return {calcResults, errorCount, huanianCount};
    }

    // 更新已有缓存行的显示值（比例变化时）
    function updateCachedRows(tbodyEl, calcResults) {
        const calcMap = {};
        calcResults.forEach(r => { calcMap[r.ordersn] = r; });
        const rows = tbodyEl.querySelectorAll('tr:not(.detail-row)');
        rows.forEach(row => {
            const ordersn = row.dataset.ordersn;
            if (!ordersn || !calcMap[ordersn]) return;
            const r = calcMap[ordersn];
            // 更新 charDataMap
            charDataMap[ordersn] = r;
            // 更新单元格显示值
            const cells = row.querySelectorAll('td');
            if (cells[3]) cells[3].querySelector('a').textContent = '￥' + r.rmbDiscount;
            let discountText = r.discount === '—' ? '—' : r.discount + '折';
            if (cells[4]) cells[4].querySelector('a').textContent = discountText;
            let diff = parseFloat(r.rmbDiscount) - parseFloat(r.price);
            let diffText = isNaN(diff) ? '—' : (diff > 0 ? '+' + diff : String(diff));
            if (cells[5]) cells[5].querySelector('a').textContent = diffText;
            // 更新行颜色
            let d = parseFloat(r.discount) || 0;
            row.classList.remove('discount-good', 'discount-mid', 'discount-bad');
            if (d > 0 && d <= 5) row.classList.add('discount-good');
            else if (d > 5 && d <= 6.5) row.classList.add('discount-mid');
            else row.classList.add('discount-bad');
            // 保留/刷新高价值标记
            applyHighValueToRow(row, r);
        });
    }

    // 单个角色数据变化后（如从详情页读到乾元丹/机缘），重算并刷新该行
    function refreshRowCalculation(ordersn) {
        const data = charDataMap[ordersn];
        if (!data) return;
        let yxbPrice = parseFloat(document.getElementById('yxbPrice_value').value);
        let guoziPrice = parseFloat(document.getElementById('guoziPrice_value').value);
        if (!yxbPrice || !guoziPrice) return;

        const calc = calculateFromData(data, globalCostData, yxbPrice, guoziPrice, currentRatios());
        const merged = Object.assign({}, data, calc);
        charDataMap[ordersn] = merged;

        // 同步缓存，避免比例变化/重新抓取后丢失详情页数据
        const rawIdx = cachedRawData.findIndex(r => r.ordersn === ordersn);
        if (rawIdx >= 0) {
            DETAIL_CALC_FIELDS.forEach(function (k) {
                if (data[k] !== undefined) cachedRawData[rawIdx][k] = data[k];
            });
        }
        const calcIdx = cachedCalcResults.findIndex(r => r.ordersn === ordersn);
        if (calcIdx >= 0) cachedCalcResults[calcIdx] = merged;

        const row = findBatchRowByOrdersn(ordersn);
        if (!row || !row.cells) return;
        const cells = row.cells;
        if (cells[3]) {
            const a = cells[3].querySelector('a');
            if (a) a.textContent = '￥' + calc.rmbDiscount;
        }
        if (cells[4]) {
            const a = cells[4].querySelector('a');
            if (a) a.textContent = calc.discount === '—' ? '—' : calc.discount + '折';
        }
        if (cells[5]) {
            const a = cells[5].querySelector('a');
            const diff = parseFloat(calc.rmbDiscount) - parseFloat(merged.price);
            if (a) a.textContent = isNaN(diff) ? '—' : (diff > 0 ? '+' + diff : String(diff));
        }
        const d = parseFloat(calc.discount) || 0;
        row.classList.remove('discount-good', 'discount-mid', 'discount-bad');
        if (d > 0 && d <= 5) row.classList.add('discount-good');
        else if (d > 5 && d <= 6.5) row.classList.add('discount-mid');
        else row.classList.add('discount-bad');
        applyHighValueToRow(row, merged);
    }

    // 返回按钮
    backBtn.addEventListener('click', function () {
        sendBackground({action: "switchPage", page: "index.html"});
    });

    // 打开独立单算窗口：批量任务继续在当前侧边栏运行
    // 把当前金价/修炼果价/四项比例带过去，保证两边算出的总值可以对比
    document.getElementById('standalone_btn').addEventListener('click', function () {
        const params = new URLSearchParams({standalone: '1'});
        [
            'yxbPrice_value', 'guoziPrice_value',
            'xiulian_ratio', 'bbxiu_ratio', 'school_skill_ratio', 'life_skill_data_ratio'
        ].forEach(function (id) {
            const el = document.getElementById(id);
            if (el) params.set(id, el.value);
        });
        chrome.windows.create({
            url: chrome.runtime.getURL('sidebar.html') + '?' + params.toString(),
            type: 'popup',
            width: 480,
            height: 900
        });
    });

    // // 首页按钮
    // firstPageBtn.addEventListener('click', function () {
    //     chrome.runtime.sendMessage({action: "goToFirstPage"}, function (response) {
    //         if (chrome.runtime.lastError) {
    //             alert("跳转失败: " + chrome.runtime.lastError.message);
    //             return;
    //         }
    //         if (response && response.success) {
    //             firstPageBtn.textContent = "已回到首页";
    //             setTimeout(() => {
    //                 firstPageBtn.innerHTML = '<i class="fas fa-home"></i> 首页';
    //             }, 1500);
    //         } else {
    //             alert(response ? response.error : "跳转失败，请确保当前页面是藏宝阁列表页");
    //         }
    //     });
    // });
    //
    //
    // // 下一页按钮
    // nextPageBtn.addEventListener('click', function () {
    //     chrome.runtime.sendMessage({action: "goToNextPage"}, function (response) {
    //         if (chrome.runtime.lastError) {
    //             alert("翻页失败: " + chrome.runtime.lastError.message);
    //             return;
    //         }
    //         if (response && response.success) {
    //             nextPageBtn.textContent = "已翻到第" + response.page + "页";
    //             setTimeout(() => {
    //                 nextPageBtn.innerHTML = '<i class="fas fa-arrow-right"></i> 下一页';
    //             }, 1500);
    //         } else {
    //             alert(response ? response.error : "翻页失败，请确保当前页面是藏宝阁列表页");
    //         }
    //     });
    // });

    // 清空缓存按钮
    clearCacheBtn.addEventListener('click', function () {
        cachedRawData = [];
        cachedCalcResults = [];
        charDataMap = {};
        updateCacheStatus();
        document.getElementById('batch_tbody').innerHTML = '';
        document.getElementById('batch_summary').innerHTML = '';
    });

    // 批量检测高价值道具/召唤兽
    const hvScanBtn = document.getElementById('hv_scan_btn');
    if (hvScanBtn) {
        hvScanBtn.addEventListener('click', function () {
            if (hvScanning) {
                sendBackground({action: 'stopHighValueScan'});
                hvScanBtn.disabled = true;
                hvScanBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> 停止中...';
                return;
            }

            const rows = Array.from(document.querySelectorAll('#batch_tbody tr[data-ordersn]'));
            const items = [];
            const seen = new Set();
            rows.forEach(function (row) {
                const ordersn = row.dataset.ordersn;
                const detailUrl = row.dataset.detailUrl;
                if (!ordersn || !detailUrl || seen.has(ordersn)) return;
                seen.add(ordersn);
                // 已检测过的角色跳过，避免重复打开详情页
                const cached = charDataMap[ordersn];
                if (cached && cached.hvDone) return;
                items.push({ordersn: ordersn, detailUrl: detailUrl});
            });

            const progressEl = document.getElementById('batch_progress');
            if (!items.length) {
                if (progressEl) {
                    progressEl.style.display = 'block';
                    progressEl.textContent = '没有需要检测的角色（已全部检测完成）';
                }
                return;
            }

            hvScanning = true;
            hvScanBtn.innerHTML = '<i class="fas fa-stop"></i> 停止检测';
            hvScanBtn.classList.remove('btn-warning');
            hvScanBtn.classList.add('btn-danger');
            if (progressEl) {
                progressEl.style.display = 'block';
                progressEl.textContent = '正在检测高价值道具/召唤兽...';
            }
            sendBackground({action: 'batchHighValueScan', items: items});
        });
    }

    // 批量计算按钮
    batchBtn.addEventListener('click', function () {
        if (pageQuota && pageQuota.remaining <= 0) {
            alert('今日「计算当前页」次数已用完（' + pageQuota.limit + '/' + pageQuota.limit + '），请明天再试');
            return;
        }

        let yxbPrice = parseFloat(document.getElementById('yxbPrice_value').value);
        let guoziPrice = parseFloat(document.getElementById('guoziPrice_value').value);

        if (!yxbPrice || !guoziPrice) {
            alert("先输入游戏币价格和修炼果价格");
            return;
        }

        document.getElementById('batch_results').style.display = 'block';
        document.getElementById('batch_progress').style.display = 'block';
        document.getElementById('batch_progress').textContent = '正在提取数据...';
        // 未勾选比对时清空表格，勾选时保留已有结果
        if (!addToCompareCheckbox.checked) {
            document.getElementById('batch_tbody').innerHTML = '';
            document.getElementById('batch_summary').innerHTML = '';
        }

        if (currentMode === 'pocket') {
            sendBackground({action: "batchFetchPocketData"});
        } else {
            // 防止连点重复扣次数；后台回包（batchUpdateData）或兜底定时器会恢复按钮
            pageQuotaAwaiting = true;
            updateBatchButtonState();
            clearTimeout(pageQuotaTimer);
            pageQuotaTimer = setTimeout(() => {
                // 后台异常/页面被中断时，避免按钮永久禁用
                pageQuotaAwaiting = false;
                syncPageQuotaFromStorage();
            }, 15000);
            sendBackground({action: "batchFetchData"});
        }
    });

    // 自动翻页批量计算按钮
    // autoBatchBtn.addEventListener('click', function () {
    //     let yxbPrice = parseFloat(document.getElementById('yxbPrice_value').value);
    //     let guoziPrice = parseFloat(document.getElementById('guoziPrice_value').value);
    //
    //     if (!yxbPrice || !guoziPrice) {
    //         alert("先输入游戏币价格和修炼果价格");
    //         return;
    //     }
    //
    //     let totalPages = parseInt(pageCountInput.value) || 10;
    //     if (totalPages < 1) totalPages = 1;
    //
    //     isAutoBatching = true;
    //     isPaused = false;
    //     autoBatchBtn.disabled = true;
    //     autoBatchBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> 计算中...';
    //     autoBatchBtn.classList.remove('pulse');
    //
    //     // 显示暂停/停止按钮
    //     if (pauseButtons) pauseButtons.style.display = 'flex';
    //     pauseBtn.innerHTML = '<i class="fas fa-pause"></i> 暂停';
    //     pauseBtn.classList.remove('btn-warning');
    //     pauseBtn.classList.add('btn-secondary');
    //
    //     document.getElementById('batch_results').style.display = 'block';
    //     document.getElementById('batch_progress').style.display = 'block';
    //     document.getElementById('batch_progress').textContent = '正在准备自动翻页计算...';
    //
    //     // 未勾选比对时清空表格
    //     if (!addToCompareCheckbox.checked) {
    //         document.getElementById('batch_tbody').innerHTML = '';
    //         document.getElementById('batch_summary').innerHTML = '';
    //         cachedRawData = [];
    //         cachedCalcResults = [];
    //         charDataMap = {};
    //         updateCacheStatus();
    //     }
    //
    //     if (currentMode === 'pocket') {
    //         chrome.runtime.sendMessage({action: "autoBatchPocketFetch", totalPages: totalPages});
    //     } else {
    //         chrome.runtime.sendMessage({action: "autoBatchFetch", totalPages: totalPages});
    //     }
    // });

    // 口袋版：计算多个角色按钮
    pocketBatchBtn.addEventListener('click', function () {
        let yxbPrice = parseFloat(document.getElementById('yxbPrice_value').value);
        let guoziPrice = parseFloat(document.getElementById('guoziPrice_value').value);

        if (!yxbPrice || !guoziPrice) {
            alert("先输入游戏币价格和修炼果价格");
            return;
        }

        let totalItems = parseInt(pageCountInput.value) || 10;
        if (totalItems < 1) totalItems = 1;

        isAutoBatching = true;
        isPaused = false;
        pocketBatchBtn.disabled = true;
        pocketBatchBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> 计算中...';
        pocketBatchBtn.classList.remove('pulse');

        // 显示暂停/停止按钮
        if (pauseButtons) pauseButtons.style.display = 'flex';
        pauseBtn.innerHTML = '<i class="fas fa-pause"></i> 暂停';
        pauseBtn.classList.remove('btn-warning');
        pauseBtn.classList.add('btn-secondary');

        document.getElementById('batch_results').style.display = 'block';
        document.getElementById('batch_progress').style.display = 'block';
        document.getElementById('batch_progress').textContent = '正在准备计算 ' + totalItems + ' 个角色...';

        // 未勾选比对时清空表格
        if (!addToCompareCheckbox.checked) {
            document.getElementById('batch_tbody').innerHTML = '';
            document.getElementById('batch_summary').innerHTML = '';
            cachedRawData = [];
            cachedCalcResults = [];
            charDataMap = {};
            updateCacheStatus();
        }

        sendBackground({action: "autoBatchPocketFetch", totalItems: totalItems});
    });

    // 暂停按钮
    pauseBtn.addEventListener('click', function () {
        if (isPaused) {
            // 继续计算
            isPaused = false;
            pauseBtn.innerHTML = '<i class="fas fa-pause"></i> 暂停';
            pauseBtn.classList.remove('btn-warning');
            pauseBtn.classList.add('btn-secondary');
            sendBackground({action: "resumeBatchCalc"});
        } else {
            // 暂停计算
            isPaused = true;
            pauseBtn.innerHTML = '<i class="fas fa-play"></i> 继续';
            pauseBtn.classList.remove('btn-secondary');
            pauseBtn.classList.add('btn-warning');
            sendBackground({action: "pauseBatchCalc"});
        }
    });

    // 停止按钮
    stopBtn.addEventListener('click', function () {
        isAutoBatching = false;
        isPaused = false;
        if (pauseButtons) pauseButtons.style.display = 'none';
        // 恢复电脑版按钮
        autoBatchBtn.disabled = false;
        autoBatchBtn.innerHTML = '<i class="fas fa-forward"></i> 自动计算';
        autoBatchBtn.classList.add('pulse');
        // 恢复口袋版按钮
        pocketBatchBtn.disabled = false;
        pocketBatchBtn.innerHTML = '<i class="fas fa-calculator"></i> 计算多个角色';
        pocketBatchBtn.classList.add('pulse');
        // 发送停止消息
        sendBackground({action: "stopBatchCalc"});
        document.getElementById('batch_progress').textContent = '已停止计算';
    });

    // 监听批量数据返回
    chrome.runtime.onMessage.addListener((request) => {
        if (request.action === "batchUpdateData") {
            const progressEl = document.getElementById('batch_progress');
            const tbodyEl = document.getElementById('batch_tbody');
            const summaryEl = document.getElementById('batch_summary');

            // 请求已返回：结束等待、按最新计数刷新（以 storage 为准，响应里没带 quota 也能恢复按钮）
            pageQuotaAwaiting = false;
            clearTimeout(pageQuotaTimer);
            if (request.quota) {
                renderPageQuota(normalizePageQuota(request.quota));
            }
            syncPageQuotaFromStorage();

            if (request.error) {
                progressEl.textContent = request.error;
                return;
            }

            let newResults = request.results;

            progressEl.style.display = 'none';

            let yxbPrice = parseFloat(document.getElementById('yxbPrice_value').value);
            let guoziPrice = parseFloat(document.getElementById('guoziPrice_value').value);

            const ratios = currentRatios();

            // 检查是否忽略花样年华
            const ignoreHuanian = document.getElementById('ignore_huanian').checked;

            // 根据 checkbox 决定是否合并缓存
            let rawDataToCalc;
            let trulyNewRaw = [];
            if (addToCompareCheckbox.checked) {
                // 找出本次新增的角色（不在缓存中的）
                const cachedIds = new Set(cachedRawData.map(r => r.ordersn));
                trulyNewRaw = newResults.filter(r => !cachedIds.has(r.ordersn));
                // 合并原始数据到缓存
                const mergedMap = {};
                cachedRawData.forEach(r => { mergedMap[r.ordersn] = r; });
                newResults.forEach(r => { mergePreservingHighValue(mergedMap, r); });
                cachedRawData = Object.values(mergedMap);
                updateCacheStatus();
                rawDataToCalc = cachedRawData;
            } else {
                cachedRawData = [];
                cachedCalcResults = [];
                updateCacheStatus();
                rawDataToCalc = newResults;
            }

            // 用当前比例重新计算所有数据
            let {calcResults, errorCount, huanianCount} = recalculateAll(rawDataToCalc, yxbPrice, guoziPrice, ratios, ignoreHuanian);

            // 渲染结果（追加或替换）
            let goodCount = 0, midCount = 0, badCount = 0;

            if (addToCompareCheckbox.checked) {
                // 更新已有缓存行的显示值（比例可能变化）
                updateCachedRows(tbodyEl, calcResults);
                cachedCalcResults = calcResults;
                // 只渲染新增部分
                calcResults = calcResults.filter(r => {
                    return trulyNewRaw.some(n => n.ordersn === r.ordersn);
                });
            }
            let tbodyHtml = '';
            calcResults.forEach(r => {
                let d = parseFloat(r.discount) || 0;
                let rowClass = '';
                if (d > 0 && d <= 5) { rowClass = 'discount-good'; goodCount++; }
                else if (d > 5 && d <= 6.5) { rowClass = 'discount-mid'; midCount++; }
                else { rowClass = 'discount-bad'; badCount++; }

                let discountText = r.discount === '—' ? '—' : r.discount + '折';
                let diff = parseFloat(r.rmbDiscount) - parseFloat(r.price);
                let diffText = isNaN(diff) ? '—' : (diff > 0 ? '+' + diff : String(diff));
                charDataMap[r.ordersn] = r;
                tbodyHtml += '<tr class="' + rowClass + '" data-ordersn="' + r.ordersn + '">'
                    + '<td><a href="' + r.detailUrl + '" target="_blank">' + r.school + '</a></td>'
                    + '<td><a href="' + r.detailUrl + '" target="_blank">' + r.level + '</a></td>'
                    + '<td><a href="' + r.detailUrl + '" target="_blank">￥' + r.price + '</a></td>'
                    + '<td><a href="' + r.detailUrl + '" target="_blank">￥' + r.rmbDiscount + '</a></td>'
                    + '<td><a href="' + r.detailUrl + '" target="_blank">' + discountText + '</a></td>'
                    + '<td><a href="' + r.detailUrl + '" target="_blank">' + diffText + '</a></td>'
                    + '</tr>';
            });

            if (addToCompareCheckbox.checked) {
                // 追加到现有表格
                tbodyEl.insertAdjacentHTML('beforeend', tbodyHtml);
            } else {
                // 替换整个表格
                tbodyEl.innerHTML = tbodyHtml;
            }

            // 按当前排序规则排序所有行
            sortTableRows();

            // 点击行：新标签页打开角色页面 + 展开详情面板

            // 为每行存储 detailUrl 到 data 属性，供事件委托使用
            const sortedRows = tbodyEl.querySelectorAll('tr:not(.detail-row)');
            sortedRows.forEach(row => {
                row.style.cursor = 'pointer';
                const link = row.querySelector('a');
                if (link) row.dataset.detailUrl = link.href;
                applyHighValueToRow(row, charDataMap[row.dataset.ordersn]);
            });

            // 汇总
            if (addToCompareCheckbox.checked) {
                // 追加模式：更新现有汇总
                const existingSummary = summaryEl.innerHTML;
                if (existingSummary) {
                    // 解析现有汇总中的数字并累加
                    const totalMatch = existingSummary.match(/共 (\d+) 个角色/);
                    const goodMatch = existingSummary.match(/捡漏: (\d+)/);
                    const midMatch = existingSummary.match(/适中: (\d+)/);
                    const badMatch = existingSummary.match(/偏贵: (\d+)/);
                    const errorMatch = existingSummary.match(/(\d+)个解析失败/);
                    const huanianMatch = existingSummary.match(/忽略花样年华: (\d+)个/);

                    const prevTotal = totalMatch ? parseInt(totalMatch[1]) : 0;
                    const prevGood = goodMatch ? parseInt(goodMatch[1]) : 0;
                    const prevMid = midMatch ? parseInt(midMatch[1]) : 0;
                    const prevBad = badMatch ? parseInt(badMatch[1]) : 0;
                    const prevError = errorMatch ? parseInt(errorMatch[1]) : 0;
                    const prevHuanian = huanianMatch ? parseInt(huanianMatch[1]) : 0;

                    summaryEl.innerHTML = '共 ' + (prevTotal + calcResults.length) + ' 个角色'
                        + ((prevHuanian + huanianCount) > 0 ? '（忽略花样年华: ' + (prevHuanian + huanianCount) + '个）' : '')
                        + ((prevError + errorCount) > 0 ? '（' + (prevError + errorCount) + '个解析失败）' : '')
                        + ' | <span style="color:#d4edda">捡漏: ' + (prevGood + goodCount) + '</span>'
                        + ' <span style="color:#fff3cd">适中: ' + (prevMid + midCount) + '</span>'
                        + ' <span style="color:#f8d7da">偏贵: ' + (prevBad + badCount) + '</span>';
                } else {
                    summaryEl.innerHTML = '共 ' + calcResults.length + ' 个角色'
                        + (huanianCount > 0 ? '（忽略花样年华: ' + huanianCount + '个）' : '')
                        + (errorCount > 0 ? '（' + errorCount + '个解析失败）' : '')
                        + ' | <span style="color:#d4edda">捡漏: ' + goodCount + '</span>'
                        + ' <span style="color:#fff3cd">适中: ' + midCount + '</span>'
                        + ' <span style="color:#f8d7da">偏贵: ' + badCount + '</span>';
                }
            } else {
                summaryEl.innerHTML = '共 ' + calcResults.length + ' 个角色'
                    + (huanianCount > 0 ? '（忽略花样年华: ' + huanianCount + '个）' : '')
                    + (errorCount > 0 ? '（' + errorCount + '个解析失败）' : '')
                    + ' | <span style="color:#d4edda">捡漏: ' + goodCount + '</span>'
                    + ' <span style="color:#fff3cd">适中: ' + midCount + '</span>'
                    + ' <span style="color:#f8d7da">偏贵: ' + badCount + '</span>';
            }
        }
    });

    // 监听自动翻页批量计算进度
    chrome.runtime.onMessage.addListener((request) => {
        if (request.action === "autoBatchProgress") {
            const progressEl = document.getElementById('batch_progress');

            // 错误处理
            if (request.error) {
                progressEl.textContent = request.error;
                isAutoBatching = false;
                isPaused = false;
                // 隐藏暂停/停止按钮
                if (pauseButtons) pauseButtons.style.display = 'none';
                // 恢复电脑版按钮
                autoBatchBtn.disabled = false;
                autoBatchBtn.innerHTML = '<i class="fas fa-forward"></i> 自动计算';
                autoBatchBtn.classList.add('pulse');
                // 恢复口袋版按钮
                pocketBatchBtn.disabled = false;
                pocketBatchBtn.innerHTML = '<i class="fas fa-calculator"></i> 计算多个角色';
                pocketBatchBtn.classList.add('pulse');
                return;
            }

            // 开始：显示总页数
            if (request.status === "start") {
                progressEl.textContent = '准备计算 ' + request.totalPages + ' 页...';
                return;
            }

            // 提取中：更新进度文字
            if (request.status === "extracting") {
                progressEl.textContent = '正在计算第 ' + request.currentPage + '/' + request.totalPages + ' 页...';
                return;
            }

            // 单页完成：将数据交给 batchUpdateData 的逻辑处理
            if (request.status === "pageDone" && request.results && request.results.length > 0) {
                progressEl.textContent = '第 ' + request.currentPage + '/' + request.totalPages + ' 页完成，'
                    + '已获取 ' + request.results.length + ' 个角色';

                // 复用 batchUpdateData 的处理逻辑
                let yxbPrice = parseFloat(document.getElementById('yxbPrice_value').value);
                let guoziPrice = parseFloat(document.getElementById('guoziPrice_value').value);
                const tbodyEl = document.getElementById('batch_tbody');
                const summaryEl = document.getElementById('batch_summary');

                const ratios = currentRatios();
                const ignoreHuanian = document.getElementById('ignore_huanian').checked;

                let newResults = request.results;
                let rawDataToCalc;
                let trulyNewRaw = [];

                // 自动模式始终合并缓存
                const cachedIds = new Set(cachedRawData.map(r => r.ordersn));
                trulyNewRaw = newResults.filter(r => !cachedIds.has(r.ordersn));
                const mergedMap = {};
                cachedRawData.forEach(r => { mergedMap[r.ordersn] = r; });
                newResults.forEach(r => { mergePreservingHighValue(mergedMap, r); });
                cachedRawData = Object.values(mergedMap);
                updateCacheStatus();
                rawDataToCalc = cachedRawData;

                let {calcResults, errorCount, huanianCount} = recalculateAll(rawDataToCalc, yxbPrice, guoziPrice, ratios, ignoreHuanian);

                let goodCount = 0, midCount = 0, badCount = 0;

                // 更新已有行的显示值
                updateCachedRows(tbodyEl, calcResults);
                cachedCalcResults = calcResults;

                // 只渲染新增部分
                let newCalcResults = calcResults.filter(r => {
                    return trulyNewRaw.some(n => n.ordersn === r.ordersn);
                });

                let tbodyHtml = '';
                newCalcResults.forEach(r => {
                    let d = parseFloat(r.discount) || 0;
                    let rowClass = '';
                    if (d > 0 && d <= 5) { rowClass = 'discount-good'; goodCount++; }
                    else if (d > 5 && d <= 6.5) { rowClass = 'discount-mid'; midCount++; }
                    else { rowClass = 'discount-bad'; badCount++; }

                    let discountText = r.discount === '—' ? '—' : r.discount + '折';
                    let diff = parseFloat(r.rmbDiscount) - parseFloat(r.price);
                    let diffText = isNaN(diff) ? '—' : (diff > 0 ? '+' + diff : String(diff));
                    charDataMap[r.ordersn] = r;
                    tbodyHtml += '<tr class="' + rowClass + '" data-ordersn="' + r.ordersn + '">'
                        + '<td><a href="' + r.detailUrl + '" target="_blank">' + r.school + '</a></td>'
                        + '<td><a href="' + r.detailUrl + '" target="_blank">' + r.level + '</a></td>'
                        + '<td><a href="' + r.detailUrl + '" target="_blank">￥' + r.price + '</a></td>'
                        + '<td><a href="' + r.detailUrl + '" target="_blank">￥' + r.rmbDiscount + '</a></td>'
                        + '<td><a href="' + r.detailUrl + '" target="_blank">' + discountText + '</a></td>'
                        + '<td><a href="' + r.detailUrl + '" target="_blank">' + diffText + '</a></td>'
                        + '</tr>';
                });
                tbodyEl.insertAdjacentHTML('beforeend', tbodyHtml);

                // 按当前排序规则排序所有行
                sortTableRows();

                // 为每行存储 detailUrl
                const sortedRows = tbodyEl.querySelectorAll('tr:not(.detail-row)');
                sortedRows.forEach(row => {
                    row.style.cursor = 'pointer';
                    const link = row.querySelector('a');
                    if (link) row.dataset.detailUrl = link.href;
                    applyHighValueToRow(row, charDataMap[row.dataset.ordersn]);
                });

                // 汇总（追加模式）
                const existingSummary = summaryEl.innerHTML;
                if (existingSummary) {
                    const totalMatch = existingSummary.match(/共 (\d+) 个角色/);
                    const goodMatch = existingSummary.match(/捡漏: (\d+)/);
                    const midMatch = existingSummary.match(/适中: (\d+)/);
                    const badMatch = existingSummary.match(/偏贵: (\d+)/);
                    const errorMatch = existingSummary.match(/(\d+)个解析失败/);
                    const huanianMatch = existingSummary.match(/忽略花样年华: (\d+)个/);

                    const prevTotal = totalMatch ? parseInt(totalMatch[1]) : 0;
                    const prevGood = goodMatch ? parseInt(goodMatch[1]) : 0;
                    const prevMid = midMatch ? parseInt(midMatch[1]) : 0;
                    const prevBad = badMatch ? parseInt(badMatch[1]) : 0;
                    const prevError = errorMatch ? parseInt(errorMatch[1]) : 0;
                    const prevHuanian = huanianMatch ? parseInt(huanianMatch[1]) : 0;

                    summaryEl.innerHTML = '共 ' + (prevTotal + newCalcResults.length) + ' 个角色'
                        + ((prevHuanian + huanianCount) > 0 ? '（忽略花样年华: ' + (prevHuanian + huanianCount) + '个）' : '')
                        + ((prevError + errorCount) > 0 ? '（' + (prevError + errorCount) + '个解析失败）' : '')
                        + ' | <span style="color:#d4edda">捡漏: ' + (prevGood + goodCount) + '</span>'
                        + ' <span style="color:#fff3cd">适中: ' + (prevMid + midCount) + '</span>'
                        + ' <span style="color:#f8d7da">偏贵: ' + (prevBad + badCount) + '</span>';
                } else {
                    summaryEl.innerHTML = '共 ' + newCalcResults.length + ' 个角色'
                        + (huanianCount > 0 ? '（忽略花样年华: ' + huanianCount + '个）' : '')
                        + (errorCount > 0 ? '（' + errorCount + '个解析失败）' : '')
                        + ' | <span style="color:#d4edda">捡漏: ' + goodCount + '</span>'
                        + ' <span style="color:#fff3cd">适中: ' + midCount + '</span>'
                        + ' <span style="color:#f8d7da">偏贵: ' + badCount + '</span>';
                }
                return;
            }

            // 全部完成或结束
            if (request.status === "done" || request.status === "end") {
                let msg = '自动计算完成！共 ' + request.currentPage + ' 个角色';
                if (request.reason) msg += '（' + request.reason + '）';
                progressEl.textContent = msg;
                isAutoBatching = false;
                isPaused = false;
                // 隐藏暂停/停止按钮
                if (pauseButtons) pauseButtons.style.display = 'none';
                // 恢复电脑版按钮
                autoBatchBtn.disabled = false;
                autoBatchBtn.innerHTML = '<i class="fas fa-forward"></i> 自动计算';
                autoBatchBtn.classList.add('pulse');
                // 恢复口袋版按钮
                pocketBatchBtn.disabled = false;
                pocketBatchBtn.innerHTML = '<i class="fas fa-calculator"></i> 计算多个角色';
                pocketBatchBtn.classList.add('pulse');
                return;
            }
        }
    });

    // 监听从详情页读取的乾元丹和机缘数据：写回缓存、刷新表格行，并更新详情面板
    chrome.runtime.onMessage.addListener((request) => {
        if (request.action !== "qydFetched" || !request.detailUrl) return;

        // 定位到对应的角色（优先用后台带回来的 ordersn）
        let row = request.ordersn ? findBatchRowByOrdersn(request.ordersn) : null;
        if (!row) row = findBatchRowByDetailUrl(request.detailUrl);
        const ordersn = request.ordersn || (row ? row.dataset.ordersn : '');
        if (!ordersn || !charDataMap[ordersn]) return;

        // 读取失败时后台会传 null，此时保留原值
        const hasQyd = request.qyd !== null && request.qyd !== undefined && request.qyd !== '';
        const hasJy = typeof request.jyMax === 'number';
        if (hasQyd) charDataMap[ordersn].qyd = request.qyd;
        if (hasJy) {
            charDataMap[ordersn].jyCur = request.jyCur || 0;
            charDataMap[ordersn].jyMax = request.jyMax;
        }
        if (!hasQyd && !hasJy) return;

        // 重算并同步表格行与缓存
        refreshRowCalculation(ordersn);

        // 如果该角色的详情面板正展开，回填输入框并重新计算
        row = findBatchRowByOrdersn(ordersn);
        const detailRow = row ? row.nextElementSibling : null;
        const panel = detailRow && detailRow.classList.contains('detail-row')
            ? detailRow.querySelector('.detail-panel') : null;
        if (panel) {
            const qydInput = panel.querySelector('input[data-key="qyd"]');
            const jyCurInput = panel.querySelector('input[data-key="jyCur"]');
            const jyMaxInput = panel.querySelector('input[data-key="jyMax"]');
            if (hasQyd && qydInput) qydInput.value = request.qyd;
            if (hasJy && jyCurInput) jyCurInput.value = request.jyCur || 0;
            if (hasJy && jyMaxInput) jyMaxInput.value = request.jyMax;
            const calcBtn = panel.querySelector('.dp-calc-btn');
            if (calcBtn) calcBtn.click();
        }
    });

    // 监听高价值检测结果
    chrome.runtime.onMessage.addListener((request) => {
        if (request.action === "highValueFetched") {
            const data = {
                hvDone: !!request.hvDone,
                hvHigh: !!request.hvHigh,
                hvItemCount: typeof request.hvItemCount === 'number' ? request.hvItemCount : 0,
                hvItemBreakdown: request.hvItemBreakdown || null,
                hvAdvancedPetCount: typeof request.hvAdvancedPetCount === 'number' ? request.hvAdvancedPetCount : 0,
                hvPetChecked: !!request.hvPetChecked,
                hvPetCount: typeof request.hvPetCount === 'number' ? request.hvPetCount : 0,
                hvLxValues: Array.isArray(request.hvLxValues) ? request.hvLxValues : [],
                hvReasons: Array.isArray(request.hvReasons) ? request.hvReasons : [],
                hvError: request.hvError || ''
            };

            let row = request.ordersn ? findBatchRowByOrdersn(request.ordersn) : null;
            if (!row && request.detailUrl) row = findBatchRowByDetailUrl(request.detailUrl);
            const ordersn = request.ordersn || (row ? row.dataset.ordersn : '');

            // 写入缓存，比例变化重新计算或重新抓取后仍能保留
            if (ordersn) {
                if (charDataMap[ordersn]) Object.assign(charDataMap[ordersn], data);
                const raw = cachedRawData.find(function (r) { return r.ordersn === ordersn; });
                if (raw) Object.assign(raw, data);
                const calc = cachedCalcResults.find(function (r) { return r.ordersn === ordersn; });
                if (calc) Object.assign(calc, data);
            }

            if (row) {
                applyHighValueToRow(row, data);
                const next = row.nextElementSibling;
                if (next && next.classList.contains('detail-row')) {
                    updateDetailPanelHighValue(next.querySelector('.detail-panel'), data);
                }
            }
            return;
        }

        if (request.action === "highValueScanProgress") {
            const progressEl = document.getElementById('batch_progress');
            const btn = document.getElementById('hv_scan_btn');
            if (request.status === 'scanning') {
                if (progressEl) {
                    progressEl.style.display = 'block';
                    progressEl.textContent = '正在检测高价值（' + request.index + '/' + request.total + '）...';
                }
                return;
            }
            if (request.status === 'done') {
                hvScanning = false;
                if (btn) {
                    btn.disabled = false;
                    btn.innerHTML = '<i class="fas fa-exclamation-triangle"></i> 检测高价值';
                    btn.classList.remove('btn-danger');
                    btn.classList.add('btn-warning');
                }
                if (progressEl) {
                    progressEl.style.display = 'block';
                    progressEl.textContent = request.stopped ? '高价值检测已停止' : '高价值检测完成';
                }
            }
        }
    });
});
