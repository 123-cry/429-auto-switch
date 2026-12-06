// 429-auto-switch · TauriTavern/SillyTavern 扩展
// 检测到 429 限流 → 自动通过 Clash/mihomo 外部控制器切换节点
// 策略：主力四国（港澳台→日本→新加坡→美国）轮换；四国全灭临时启用二线国家
// （韩→英→德→法→土→印）；429 停 10 分钟复位；429 过的节点进黑名单。
(function () {
  'use strict';

  const PLUGIN_ID = '429-auto-switch';
  const VERSION = '1.1.0';
  const LS_KEY = 'qs429_' + PLUGIN_ID;
  const TRIGGER_RE = /(?<!\d)429(?!\d)|too\s?many\s?requests|rate[\s_-]?limit|resource\s?exhausted/i;
  const COOLDOWN_MS = 15_000;
  const DELAY_TIMEOUT = 3000;
  const TEST_URL = 'http://www.gstatic.com/generate_204';
  const MAX_TEST = 10;
  const STREAK_RESET_MS = 10 * 60_000;
  const PRIMARY_ORDER = ['CN', 'JP', 'SG', 'US'];
  const SECONDARY_ORDER = ['KR', 'GB', 'DE', 'FR', 'TR', 'IN'];
  const SKIP_TYPES = new Set(['Selector', 'URLTest', 'Fallback', 'LoadBalance', 'Direct', 'Reject', 'RejectDrop', 'Pass', 'Compatible']);

  const DEFAULT_SETTINGS = {
    clashApi: 'http://127.0.0.1:9090',
    secret: '',
    group: '🔰 节点选择',
    enabled: true,
  };

  let settings = Object.assign({}, DEFAULT_SETTINGS);
  let failedRegions = new Set();
  let failedNodes = new Set();
  let last429At = 0;
  let lastSwitchAt = 0;
  let switching = false;
  let statusLine = '就绪';

  function log(...args) { console.log('[429换节点]', ...args); }
  function setStatus(t) {
    statusLine = t;
    const el = document.getElementById('qs429-status');
    if (el) el.textContent = t;
    log(t);
  }

  // ---------- 设置与状态持久化（localStorage + extension_settings 双轨） ----------
  function loadAll() {
    let stored = null;
    try { stored = JSON.parse(localStorage.getItem(LS_KEY) || 'null'); } catch { /* ignore */ }
    if (!stored) { try { stored = window.extension_settings?.[PLUGIN_ID] ?? null; } catch { /* ignore */ } }
    settings = Object.assign({}, DEFAULT_SETTINGS, stored?.settings || {});
    const st = stored?.state || {};
    last429At = st.last429At ?? 0;
    failedRegions = new Set(st.failedRegions ?? []);
    failedNodes = new Set(st.failedNodes ?? []);
  }

  function saveAll() {
    const payload = {
      settings,
      state: { last429At, failedRegions: [...failedRegions], failedNodes: [...failedNodes] },
    };
    try { localStorage.setItem(LS_KEY, JSON.stringify(payload)); } catch { /* ignore */ }
    try {
      const ctx = SillyTavern.getContext?.();
      const es = ctx?.extensionSettings || window.extension_settings;
      if (es) {
        es[PLUGIN_ID] = payload;
        (ctx?.saveSettingsDebounced || window.saveSettingsDebounced || (() => {}))();
      }
    } catch { /* ignore */ }
  }

  // ---------- 国家识别 ----------
  function countryFromEmoji(name) {
    const chars = [...name];
    for (let i = 0; i < chars.length - 1; i++) {
      const a = chars[i].codePointAt(0), b = chars[i + 1].codePointAt(0);
      if (a >= 0x1F1E6 && a <= 0x1F1FF && b >= 0x1F1E6 && b <= 0x1F1FF) {
        return String.fromCharCode(a - 0x1F1E6 + 65) + String.fromCharCode(b - 0x1F1E6 + 65);
      }
    }
    return null;
  }

  const COUNTRY_KEYWORDS = [
    ['HK', /香港|hong\s?kong|\bHK\b/i],
    ['TW', /台湾|taiwan|\bTW\b/i],
    ['JP', /日本|japan|东京|大阪|\bJP\b/i],
    ['US', /美国|united\s?states|america|洛杉矶|硅谷|圣何塞|西雅图|\bUS\b|\bUSA\b/i],
    ['SG', /新加坡|singapore|狮城|\bSG\b/i],
    ['KR', /韩国|korea|首尔|\bKR\b/i],
    ['GB', /英国|britain|london|伦敦|\bUK\b|\bGB\b/i],
    ['DE', /德国|germany|法兰克福|\bDE\b/i],
    ['FR', /法国|france|巴黎|\bFR\b/i],
    ['NL', /荷兰|netherlands|阿姆斯特丹|\bNL\b/i],
    ['CA', /加拿大|canada|多伦多|温哥华|\bCA\b/i],
    ['AU', /澳大利亚|澳洲|australia|悉尼|\bAU\b/i],
    ['IN', /印度|india|\bIN\b/i],
    ['TR', /土耳其|turkey|\bTR\b/i],
    ['RU', /俄罗斯|russia|莫斯科|\bRU\b/i],
    ['MY', /马来西亚|malaysia|\bMY\b/i],
    ['PH', /菲律宾|philippines|\bPH\b/i],
  ];

  function countryOf(name) {
    return countryFromEmoji(name)
      ?? COUNTRY_KEYWORDS.find(([, re]) => re.test(name))?.[0]
      ?? null;
  }

  // 香港/台湾/澳门视为同一区（CN），换区时整组排除
  function regionOf(name) {
    const c = countryOf(name);
    return (c === 'HK' || c === 'TW' || c === 'MO') ? 'CN' : c;
  }

  // ---------- Clash API 传输（fetch 优先，Tauri http 插件兜底绕开 CORS） ----------
  async function clashFetch(path, options = {}) {
    const url = settings.clashApi.replace(/\/+$/, '') + path;
    const headers = Object.assign(
      {},
      settings.secret ? { 'Authorization': 'Bearer ' + settings.secret } : {},
      options.headers || {},
    );
    try {
      return await fetch(url, { method: options.method || 'GET', headers, body: options.body });
    } catch (e) {
      // CORS 被 WebView 拦截时走这里：Tauri http 插件由 Rust 侧发请求，不受 CORS 限制
      const tFetch = window.__TAURI__?.http?.fetch;
      if (typeof tFetch === 'function') {
        const res = await tFetch(url, {
          method: options.method || 'GET',
          headers,
          body: options.body,
          responseType: 1, // JSON
        });
        return {
          ok: res.status >= 200 && res.status < 300,
          status: res.status,
          json: async () => res.data,
        };
      }
      throw e;
    }
  }

  async function apiGet(path) {
    const res = await clashFetch(path);
    if (!res.ok) throw new Error(`GET ${path} -> ${res.status}`);
    return res.json();
  }

  async function testDelay(name) {
    try {
      const url = `/proxies/${encodeURIComponent(name)}/delay?timeout=${DELAY_TIMEOUT}&url=${encodeURIComponent(TEST_URL)}`;
      const res = await clashFetch(url);
      if (!res.ok) return null;
      const data = await res.json().catch(() => null);
      return typeof data?.delay === 'number' ? data.delay : null;
    } catch { return null; }
  }

  function rotationFrom(currentRegion, order, availableRegions, failed) {
    const seq = order.filter(r => availableRegions.has(r) && !failed.has(r));
    const idx = seq.indexOf(currentRegion);
    if (idx === -1) return seq;
    return seq.slice(idx + 1).concat(seq.slice(0, idx));
  }

  async function pickFastest(nodes) {
    const sample = [...nodes].sort(() => Math.random() - 0.5).slice(0, MAX_TEST);
    const results = await Promise.all(sample.map(async n => [n, await testDelay(n)]));
    const usable = results.filter(([, d]) => d !== null).sort((a, b) => a[1] - b[1]);
    return usable[0] ?? null;
  }

  async function switchCountry(source) {
    const now = Date.now();
    if (switching || now - lastSwitchAt < COOLDOWN_MS) return;
    switching = true;
    lastSwitchAt = now;

    if (now - last429At > STREAK_RESET_MS && failedRegions.size > 0) {
      setStatus('距离上次 429 超 10 分钟，本轮限流结束，状态复位');
      failedRegions.clear();
      failedNodes.clear();
    }
    last429At = now;

    try {
      const { proxies } = await apiGet('/proxies');
      const group = proxies[settings.group];
      if (!group || !Array.isArray(group.all)) {
        setStatus(`❌ 没找到策略组「${settings.group}」，请检查面板里的组名`);
        return;
      }

      const current = group.now;
      const currentRegion = current ? regionOf(current) : null;
      if (current) failedNodes.add(current);
      if (currentRegion) failedRegions.add(currentRegion);

      const primaryExhausted = PRIMARY_ORDER.every(r => failedRegions.has(r));
      setStatus(`检测到 429（${source}）｜当前：${current ?? '未知'}（${currentRegion ?? '未知'}）｜已挂：${[...failedRegions].join('、')}`);

      const byRegion = new Map();
      for (const n of group.all) {
        const p = proxies[n];
        if (!p || SKIP_TYPES.has(p.type)) continue;
        if (failedNodes.has(n)) continue;
        const r = regionOf(n);
        if (!r) continue;
        if (!byRegion.has(r)) byRegion.set(r, []);
        byRegion.get(r).push(n);
      }
      const available = new Set(byRegion.keys());

      const rotation = primaryExhausted
        ? rotationFrom(currentRegion, SECONDARY_ORDER, available, failedRegions)
        : rotationFrom(currentRegion, PRIMARY_ORDER, available, failedRegions);
      log(primaryExhausted ? '主力全灭，启用二线：' : '主力轮换：', rotation.join(' → ') || '（无可用）');

      for (const region of rotation) {
        const nodes = byRegion.get(region);
        log(`测速 ${region}（${nodes.length} 个节点）…`);
        const pick = await pickFastest(nodes);
        if (!pick) { log(`${region} 全部不可用，顺延`); continue; }
        const [target, delay] = pick;
        const res = await clashFetch(`/proxies/${encodeURIComponent(settings.group)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: target }),
        });
        if (res.status === 204 || res.ok) {
          setStatus(`✅ 已切换：${current} → ${target}（${countryOf(target)}，${delay}ms）`);
          saveAll();
          return;
        }
        log(`切换到 ${target} 失败 HTTP ${res.status}，顺延`);
      }

      setStatus('❌ 本轮候选全部不可用，清空记录，下次 429 从头再来');
      failedRegions.clear();
      failedNodes.clear();
      saveAll();
    } catch (err) {
      setStatus(`❌ 调 Clash 接口失败：${err.message}（检查面板接口地址/密钥，或 CMFA 外部控制器）`);
    } finally {
      switching = false;
    }
  }

  function on429(source) {
    if (!settings.enabled) return;
    log('命中 429 通道：', source);
    switchCountry(source);
  }

  // ---------- 检测通道 ----------
  function installFetchHook() {
    try {
      if (typeof window.fetch !== 'function' || window.fetch.__qs429Wrapped) return;
      const origFetch = window.fetch;
      const wrapped = async function (...args) {
        const res = await origFetch.apply(this, args);
        try {
          if (res.status === 429) {
            on429('fetch');
          } else if (!res.ok) {
            // 有些链路把上游 429 包成 500/502，错误文本里才带 429 字样
            const t = await res.clone().text().catch(() => '');
            if (TRIGGER_RE.test(t)) on429('fetch-body');
          }
        } catch { /* ignore */ }
        return res;
      };
      wrapped.__qs429Wrapped = true;
      window.fetch = wrapped;
    } catch (e) { log('fetch hook 安装失败', e); }
  }

  function installAjaxHook() {
    try {
      const jq = window.jQuery || window.$;
      if (!jq?.ajax || jq.ajax.__qs429Wrapped) return;
      const origAjax = jq.ajax;
      const wrapped = function (...args) {
        const jqXHR = origAjax.apply(this, args);
        try {
          jqXHR?.fail?.((xhr) => {
            if (xhr?.status === 429 || TRIGGER_RE.test(xhr?.responseText ?? '')) on429('ajax');
          });
        } catch { /* ignore */ }
        return jqXHR;
      };
      wrapped.__qs429Wrapped = true;
      jq.ajax = wrapped;
    } catch (e) { log('ajax hook 安装失败', e); }
  }

  // TT 专属主通道：订阅宿主的 LLM 请求日志（正文/摘要/测试连接等所有
  // 酒馆内部请求都会进这个日志，429 在 errorMessage 里带 "status 429" 字样）
  async function installLlmLogWatch() {
    try {
      await (window.__TAURITAVERN__?.ready ?? window.__TAURITAVERN_MAIN_READY__ ?? Promise.resolve());
      const logsApi = window.__TAURITAVERN__?.api?.dev?.llmApiLogs;
      if (!logsApi) { log('宿主无 llmApiLogs API，跳过日志监控通道'); return; }

      let lastId = 0;
      const asList = (v) => Array.isArray(v) ? v : (v?.entries ?? v?.items ?? []);

      const readEntryText = async (id) => {
        let t = '';
        try { t = JSON.stringify(await logsApi.getPreview(id) ?? ''); } catch { /* ignore */ }
        if (!TRIGGER_RE.test(t)) {
          try { t += ' ' + JSON.stringify(await logsApi.getRaw(id) ?? ''); } catch { /* ignore */ }
        }
        return t;
      };

      const handleEntries = async (entries) => {
        try {
          for (const e of asList(entries)) {
            const id = Number(e?.id ?? 0);
            if (!id || id <= lastId) continue;
            lastId = id;
            if (e.ok === false) {
              const text = await readEntryText(id);
              if (TRIGGER_RE.test(text)) on429('llm-log');
            }
          }
        } catch { /* ignore */ }
      };

      // 基准：已有历史日志不算新事件，只看启动后新增的
      try {
        const init = asList(await logsApi.index({ limit: 1 }));
        if (init.length) lastId = Math.max(...init.map(e => Number(e?.id ?? 0)));
      } catch { /* ignore */ }

      let subscribed = false;
      if (typeof logsApi.subscribeIndex === 'function') {
        try {
          const unsub = await logsApi.subscribeIndex((payload) => { handleEntries(payload); });
          subscribed = typeof unsub === 'function';
        } catch { /* ignore */ }
      }
      if (!subscribed) {
        setInterval(async () => {
          try { await handleEntries(await logsApi.index({ limit: 5 })); } catch { /* ignore */ }
        }, 3000);
      }
      log(subscribed ? 'LLM 日志监控通道已开启（实时订阅）' : 'LLM 日志监控通道已开启（3 秒轮询）');
    } catch (e) { log('LLM 日志通道安装失败', e); }
  }

  function installEventAndToastWatch() {
    try {
      document.addEventListener('tauritavern:backend-error', (e) => {
        try {
          const text = JSON.stringify(e?.detail ?? '');
          if (TRIGGER_RE.test(text)) on429('backend-error');
        } catch { /* ignore */ }
      });
    } catch { /* ignore */ }

    // toastr 弹窗观察：酒馆无论用哪条链路展示错误，文本里的 429 都能抓住
    const attachObserver = () => {
      const root = document.getElementById('toast-container');
      if (!root || root.__qs429Observed) return false;
      root.__qs429Observed = true;
      new MutationObserver((muts) => {
        for (const m of muts) {
          for (const n of m.addedNodes) {
            try {
              const t = n?.textContent ?? '';
              if (TRIGGER_RE.test(t)) on429('toast');
            } catch { /* ignore */ }
          }
        }
      }).observe(root, { childList: true, subtree: true });
      return true;
    };
    if (!attachObserver()) {
      const iv = setInterval(() => { if (attachObserver()) clearInterval(iv); }, 1000);
      setTimeout(() => clearInterval(iv), 30000);
    }
  }

  // 通道4：聊天正文观察。TT 的 LLM 请求由 Rust 后端发起，前端 fetch 看不到 429；
  // 错误会作为文本直接渲染进聊天区（如 "status: 429"、"Resource exhausted"）。
  // 只盯聊天容器，不观察整个 body——避免把本扩展面板里的状态文字误判为 429。
  function installChatWatch() {
    const attach = () => {
      const chat = document.getElementById('chat');
      if (!chat || chat.__qs429Observed) return !!chat;
      chat.__qs429Observed = true;
      new MutationObserver((muts) => {
        for (const m of muts) {
          try {
            if (m.type === 'characterData') {
              const t = m.target?.textContent ?? '';
              if (TRIGGER_RE.test(t)) on429('chat');
              continue;
            }
            for (const n of m.addedNodes) {
              const t = n?.textContent ?? '';
              if (TRIGGER_RE.test(t)) on429('chat');
            }
          } catch { /* ignore */ }
        }
      }).observe(chat, { childList: true, subtree: true, characterData: true });
      return true;
    };
    if (!attach()) {
      const iv = setInterval(() => { if (attach()) clearInterval(iv); }, 1000);
      setTimeout(() => clearInterval(iv), 60000);
    }
  }

  // ---------- UI：扩展页内置设置面板（无悬浮球） ----------
  const ROOT_ID = 'qs429-settings';

  function mountUI() {
    if (document.getElementById(ROOT_ID)) return;
    // SillyTavern 惯例：扩展把设置 HTML 追加到扩展页容器
    const container = document.getElementById('extensions_settings')
      || document.getElementById('extensions_settings2');
    if (!container) return false;
    const root = document.createElement('div');
    root.id = ROOT_ID;
    root.innerHTML = `
      <div class="qs429-drawer-toggle" data-qs429="drawer">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M13 2L3 14h7l-1 8 10-12h-7l1-8z"/>
        </svg>
        <b>429 自动换节点 v${VERSION}</b>
      </div>
      <div class="qs429-drawer-content" style="display:none">
        <div class="qs429-status" id="qs429-status">${statusLine}</div>
        <label class="qs429-row"><input type="checkbox" data-qs429-field="enabled" ${settings.enabled ? 'checked' : ''}> 启用自动切换</label>
        <label class="qs429-row">接口 <input type="text" data-qs429-field="clashApi" value="${settings.clashApi}"></label>
        <label class="qs429-row">密钥 <input type="text" data-qs429-field="secret" value="${settings.secret}" placeholder="没有就留空"></label>
        <label class="qs429-row">策略组 <input type="text" data-qs429-field="group" value="${settings.group}"></label>
        <div class="qs429-btns">
          <button data-qs429="manual">立即切换</button>
          <button data-qs429="test">测试连接</button>
          <button data-qs429="reset">复位状态</button>
        </div>
      </div>`;
    container.appendChild(root);
    return true;
  }

  function bindUI() {
    document.addEventListener('click', (e) => {
      const t = e.target.closest('[data-qs429]');
      if (!t) return;
      const action = t.getAttribute('data-qs429');
      if (action === 'drawer') {
        const content = t.parentElement?.querySelector('.qs429-drawer-content');
        if (content) content.style.display = content.style.display === 'none' ? 'block' : 'none';
      } else if (action === 'manual') {
        on429('manual');
      } else if (action === 'test') {
        testConnection();
      } else if (action === 'reset') {
        failedRegions.clear(); failedNodes.clear(); last429At = 0; saveAll();
        setStatus('已复位：下次 429 从主力四国重新轮换');
      }
    });
    document.addEventListener('change', (e) => {
      const t = e.target.closest('[data-qs429-field]');
      if (!t) return;
      const field = t.getAttribute('data-qs429-field');
      settings[field] = field === 'enabled' ? t.checked : t.value.trim();
      saveAll();
      setStatus('设置已保存');
    });
  }

  async function testConnection() {
    setStatus('测试连接中…');
    try {
      const v = await apiGet('/version');
      setStatus(`✅ 接口连通：${JSON.stringify(v)}`);
    } catch (e) {
      setStatus(`❌ 连不上接口：${e.message}（若确认 CMFA 已开外部控制器，多半是 WebView 跨域被拦，见 README 的 CORS 一节）`);
    }
  }

  // ---------- 初始化：APP_READY + 轮询兜底 + 幂等 ----------
  let done = false;
  const fire = () => {
    if (done) return;
    done = true;
    try {
      loadAll();
      installFetchHook();
      installAjaxHook();
      installEventAndToastWatch();
      installChatWatch();
      installLlmLogWatch();   // TT 主通道：订阅宿主 LLM 请求日志，429 最可靠来源
      bindUI();
      // 扩展页容器可能晚于 APP_READY 渲染：挂载失败就轮询重试
      if (!mountUI()) {
        const t0 = Date.now();
        const iv = setInterval(() => {
          if (mountUI() || Date.now() - t0 > 30000) clearInterval(iv);
        }, 1000);
      }
      setStatus(`就绪 v${VERSION}（策略组：${settings.group}）`);
    } catch (e) {
      console.warn('[429换节点] 初始化失败', e);
    }
  };

  try {
    const ctx = SillyTavern.getContext?.();
    const eventSource = ctx?.eventSource || window.eventSource;
    const event_types = ctx?.event_types || window.event_types;
    if (eventSource && event_types && event_types.APP_READY) eventSource.on(event_types.APP_READY, fire);
    const t0 = Date.now();
    const iv = setInterval(() => {
      const ok = !!(window.extension_settings || window.SillyTavern || window.__TAURITAVERN__);
      if (ok || Date.now() - t0 > 3500) { clearInterval(iv); fire(); }
    }, 250);
  } catch (e) {
    console.warn('[429换节点] 启动钩子失败', e);
    fire();
  }
})();
