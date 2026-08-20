// ==UserScript==
// @name         AO3 Bilingual Translator (DeepSeek)
// @namespace    https://github.com/ao3-bilingual
// @version      1.2.1
// @description  使用 DeepSeek LLM 自动翻译 AO3 作品（标题/标签/摘要/Notes/正文），段落交替双语对照显示
// @author       Reasonix
// @match        https://archiveofourown.org/works/*
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_addStyle
// @grant        GM_deleteValue
// @connect      *
// ==/UserScript==

(function () {
  'use strict';

  // ==================== 常量 ====================
  const API_URL = 'https://api.deepseek.com/chat/completions';
  const DEFAULT_MODEL = 'deepseek-v4-flash';
  const PARA_DELIMITER = '\n\n<<<AO3_PARA_BREAK>>>\n\n';   // 历史遗留，勿依赖
  const BATCH_SIZE = 1;           // 每次 1 个单元（逐段调 API，无需拆分，100% 可靠）
  const MAX_CONTEXT_CHARS = 3000; // 前文译文窗口的字符预算（取最近的若干段译文）
  const MAX_CONTEXT_PARAS = 30;   // 前文译文窗口的段数兜底上限
  const CONTEXT_AFTER = 1;        // 后文原文段数（帮助 LLM 预判后续内容）
  const TAG_CONCURRENCY = 6;      // 标签翻译并发数（短文本、无上下文依赖）
  const WORK_META_SUMMARY_CHARS = 500; // 注入请求的作品摘要字符上限
  const WORK_META_TAG_COUNT = 10;      // 注入请求的标签数量上限
  const LINE_MODE_MIN_BR = 3;     // <p> 内 <br> 数 ≥ 此值视为"行模式"（邮件/信件/诗歌），按每个 <br> 拆行，一行一译

  // 作品标题选择器：下载版 #preface .meta h1；真实网页版 .preface.group h2.title.heading（注意网页版没有 #work id）
  const TITLE_SEL = '#preface .meta h1, .preface.group h2.title.heading';
  // 标签链接选择器：下载版 dl.tags 内 <a>；真实网页版 <a class="tag">（dl 是 class="work meta group"，ul 是 class="commas"）
  const TAG_SEL = 'dl.tags a, a.tag';

  // ==================== 状态 ====================
  let isTranslating = false;
  let isPaused = false;            // 翻译是否已暂停
  let pauseResolve = null;         // 暂停 Promise 的 resolve，用于恢复
  let hasTranslated = false;       // 当前页面是否已完成过翻译
  let translationsVisible = false; // 翻译段落当前是否可见
  let translationData = [];        // 存储翻译结果，用于 toggle

  // ==================== 样式注入 ====================
  GM_addStyle(`
    /* ---- 浮动按钮 ---- */
    #ao3-translate-btn {
      position: fixed;
      bottom: 28px;
      right: 28px;
      z-index: 9999;
      width: 52px;
      height: 52px;
      border-radius: 50%;
      border: none;
      background: #1a1a2e;
      color: #e0e0e0;
      font-size: 22px;
      cursor: pointer;
      box-shadow: 0 4px 16px rgba(0,0,0,.25);
      transition: transform .2s, box-shadow .2s, background .2s;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    #ao3-translate-btn:hover {
      transform: scale(1.08);
      box-shadow: 0 6px 24px rgba(0,0,0,.35);
      background: #16213e;
    }
    #ao3-translate-btn:active {
      transform: scale(.95);
    }
    #ao3-translate-btn.translating {
      background: #e94560;
      animation: ao3-pulse .8s infinite alternate;
    }
    #ao3-translate-btn.paused {
      background: #f0a500;
      animation: none;
    }
    @keyframes ao3-pulse {
      from { box-shadow: 0 4px 16px rgba(233,69,96,.4); }
      to   { box-shadow: 0 4px 28px rgba(233,69,96,.8); }
    }

    /* ---- 进度条 ---- */
    #ao3-progress-bar-wrap {
      position: fixed;
      top: 0; left: 0; right: 0;
      height: 4px;
      z-index: 10000;
      background: transparent;
      pointer-events: none;
    }
    #ao3-progress-bar {
      height: 100%;
      width: 0%;
      background: linear-gradient(90deg, #e94560, #0f3460);
      transition: width .3s ease;
    }

    /* ---- 翻译段落样式（无背景无边框，仅颜色/缩进区分，避免 Markdown quote 观感） ---- */
    p.ao3-trans-para {
      color: #4a4a4a !important;
      font-size: 0.95em !important;
      margin: 0.3em 0 0.9em 1.4em !important;
      padding: 0 !important;
      border: none !important;
      background: none !important;
    }
    p.ao3-trans-para.ao3-trans-title {
      text-align: center !important;
      font-size: 1em !important;
      margin-left: 0 !important;
    }
    span.ao3-trans-tag {
      color: #555 !important;
    }
    span.ao3-trans-tag::before { content: '（'; }
    span.ao3-trans-tag::after { content: '）'; }

    /* ---- 设置面板 ---- */
    #ao3-settings-overlay {
      display: none;
      position: fixed;
      inset: 0;
      background: rgba(0,0,0,.5);
      z-index: 10001;
      align-items: center;
      justify-content: center;
    }
    #ao3-settings-overlay.open {
      display: flex;
    }
    #ao3-settings-panel {
      background: #fff;
      border-radius: 12px;
      padding: 28px 24px;
      width: 420px;
      max-width: 90vw;
      box-shadow: 0 8px 40px rgba(0,0,0,.3);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    #ao3-settings-panel h2 {
      margin: 0 0 20px;
      font-size: 20px;
      color: #1a1a2e;
    }
    #ao3-settings-panel label {
      display: block;
      font-size: 13px;
      font-weight: 600;
      color: #555;
      margin-bottom: 4px;
    }
    #ao3-settings-panel input,
    #ao3-settings-panel select {
      width: 100%;
      padding: 10px 12px;
      border: 1px solid #ddd;
      border-radius: 6px;
      font-size: 14px;
      margin-bottom: 14px;
      box-sizing: border-box;
      font-family: inherit;
    }
    #ao3-settings-panel input:focus,
    #ao3-settings-panel select:focus {
      outline: none;
      border-color: #e94560;
      box-shadow: 0 0 0 3px rgba(233,69,96,.12);
    }
    .ao3-settings-btns {
      display: flex;
      gap: 10px;
      justify-content: flex-end;
      margin-top: 6px;
    }
    .ao3-settings-btns button {
      padding: 10px 20px;
      border: none;
      border-radius: 6px;
      font-size: 14px;
      cursor: pointer;
      font-weight: 600;
    }
    .ao3-settings-btns .btn-primary {
      background: #e94560;
      color: #fff;
    }
    .ao3-settings-btns .btn-primary:hover { background: #d63850; }
    .ao3-settings-btns .btn-ghost {
      background: transparent;
      color: #888;
    }
    .ao3-settings-btns .btn-ghost:hover { color: #555; }

    /* ---- Toast ---- */
    #ao3-toast {
      position: fixed;
      bottom: 90px;
      right: 28px;
      z-index: 10002;
      background: #1a1a2e;
      color: #fff;
      padding: 12px 20px;
      border-radius: 8px;
      font-size: 14px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      opacity: 0;
      transform: translateY(10px);
      transition: opacity .3s, transform .3s;
      pointer-events: none;
    }
    #ao3-toast.show {
      opacity: 1;
      transform: translateY(0);
    }
    #ao3-toast.error { background: #c0392b; }

    /* ---- 小齿轮 ---- */
    #ao3-settings-gear {
      position: fixed;
      bottom: 88px;
      right: 30px;
      z-index: 9998;
      width: 24px;
      height: 24px;
      cursor: pointer;
      opacity: .35;
      transition: opacity .2s;
      font-size: 16px;
      background: none;
      border: none;
      color: #555;
      padding: 0;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    #ao3-settings-gear:hover { opacity: .8; }
  `);

  // ==================== 设置管理 ====================
  function getApiKey() {
    return GM_getValue('ao3_deepseek_key', '');
  }

  function setApiKey(key) {
    GM_setValue('ao3_deepseek_key', key);
  }

  function getModel() {
    return GM_getValue('ao3_deepseek_model', DEFAULT_MODEL);
  }

  function setModel(model) {
    GM_setValue('ao3_deepseek_model', model);
  }

  function getThinkingEnabled() {
    // 默认 false（关闭思考模式，提速）
    return GM_getValue('ao3_thinking_enabled', false);
  }

  function setThinkingEnabled(enabled) {
    GM_setValue('ao3_thinking_enabled', enabled);
  }

  // ==================== Toast ====================
  let toastTimer;

  function showToast(msg, isError = false) {
    let el = document.getElementById('ao3-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'ao3-toast';
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.className = isError ? 'show error' : 'show';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.className = ''; }, 3000);
  }

  // ==================== 进度条 ====================
  function ensureProgressBar() {
    let wrap = document.getElementById('ao3-progress-bar-wrap');
    if (!wrap) {
      wrap = document.createElement('div');
      wrap.id = 'ao3-progress-bar-wrap';
      wrap.innerHTML = '<div id="ao3-progress-bar"></div>';
      document.body.appendChild(wrap);
    }
    return document.getElementById('ao3-progress-bar');
  }

  function setProgress(pct) {
    const bar = ensureProgressBar();
    bar.style.width = Math.min(100, Math.max(0, pct)) + '%';
  }

  function hideProgress() {
    const wrap = document.getElementById('ao3-progress-bar-wrap');
    if (wrap) setTimeout(() => { if (wrap) wrap.remove(); }, 500);
  }

  // ==================== 设置面板 ====================
  function ensureSettingsOverlay() {
    if (document.getElementById('ao3-settings-overlay')) return;

    const overlay = document.createElement('div');
    overlay.id = 'ao3-settings-overlay';
    overlay.innerHTML = `
      <div id="ao3-settings-panel">
        <h2>⚙️ 翻译设置</h2>
        <label for="ao3-apikey-input">DeepSeek API Key</label>
        <input id="ao3-apikey-input" type="password" placeholder="sk-..." />
        <label for="ao3-model-input">模型</label>
        <select id="ao3-model-input">
          <option value="deepseek-v4-flash">deepseek-v4-flash（快速，推荐）</option>
          <option value="deepseek-v4-pro">deepseek-v4-pro（高质量）</option>
          <option value="deepseek-chat">deepseek-chat（V3，旧）</option>
          <option value="deepseek-reasoner">deepseek-reasoner（R1，旧）</option>
        </select>
        <label style="display:flex !important;align-items:center;gap:8px;cursor:pointer;margin-bottom:14px !important;font-weight:600 !important;color:#555 !important;font-size:13px !important;">
          <input id="ao3-thinking-input" type="checkbox" style="width:auto !important;margin:0 !important;accent-color:#e94560;" />
          <span>🧠 启用思考模式（关闭以提升翻译速度）</span>
        </label>
        <div class="ao3-settings-btns">
          <button class="btn-ghost" id="ao3-settings-clear">清除记录</button>
          <button class="btn-ghost" id="ao3-settings-test">测试连接</button>
          <button class="btn-primary" id="ao3-settings-save">保存</button>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);

    // 事件绑定
    document.getElementById('ao3-settings-save').addEventListener('click', () => {
      const key = document.getElementById('ao3-apikey-input').value.trim();
      const model = document.getElementById('ao3-model-input').value;
      const thinking = document.getElementById('ao3-thinking-input').checked;
      if (key) setApiKey(key);
      setModel(model);
      setThinkingEnabled(thinking);
      overlay.classList.remove('open');
      showToast('✅ 设置已保存');
    });

    document.getElementById('ao3-settings-clear').addEventListener('click', () => {
      GM_deleteValue('ao3_deepseek_key');
      GM_deleteValue('ao3_deepseek_model');
      GM_deleteValue('ao3_thinking_enabled');
      document.getElementById('ao3-apikey-input').value = '';
      document.getElementById('ao3-model-input').value = DEFAULT_MODEL;
      document.getElementById('ao3-thinking-input').checked = false;
      overlay.classList.remove('open');
      showToast('🗑️ 设置已清除');
    });

    document.getElementById('ao3-settings-test').addEventListener('click', () => {
      const key = document.getElementById('ao3-apikey-input').value.trim();
      if (!key) {
        showToast('⚠️ 请先输入 API Key', true);
        return;
      }
      const testBtn = document.getElementById('ao3-settings-test');
      testBtn.textContent = '测试中…';
      testBtn.disabled = true;

      console.log('[AO3 Translator] 开始连接测试…');
      GM_xmlhttpRequest({
        method: 'POST',
        url: API_URL,
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + key,
        },
        data: JSON.stringify({
          model: document.getElementById('ao3-model-input').value || getModel(),
          messages: [
            { role: 'user', content: 'Say "OK"' },
          ],
          max_tokens: 10,
        }),
        timeout: 15000,
        onload: function (resp) {
          testBtn.textContent = '测试连接';
          testBtn.disabled = false;
          console.log('[AO3 Translator] 测试响应 status:', resp.status, 'body:', (resp.responseText || '').slice(0, 200));
          if (resp.status >= 200 && resp.status < 300) {
            showToast('✅ 连接成功！API 工作正常');
          } else {
            let detail = resp.responseText || '';
            try {
              const d = JSON.parse(detail);
              detail = d.error?.message || d.message || detail;
            } catch (_) {}
            showToast('❌ 服务器返回错误 (' + resp.status + '): ' + detail.slice(0, 150), true);
          }
        },
        onerror: function (resp) {
          testBtn.textContent = '测试连接';
          testBtn.disabled = false;
          console.error('[AO3 Translator] 测试连接失败，完整响应:', JSON.stringify(resp, null, 2));
          let msg = '❌ 无法连接到 DeepSeek API';
          if (resp && resp.status) {
            msg += ' (HTTP ' + resp.status + ')';
          }
          msg += '。请在浏览器控制台 (F12) 查看详细错误。';
          showToast(msg, true);
        },
        ontimeout: function () {
          testBtn.textContent = '测试连接';
          testBtn.disabled = false;
          showToast('❌ 连接超时，请检查网络或防火墙', true);
        },
      });
    });

    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) overlay.classList.remove('open');
    });
  }

  function openSettings() {
    ensureSettingsOverlay();
    document.getElementById('ao3-apikey-input').value = getApiKey();
    document.getElementById('ao3-model-input').value = getModel();
    document.getElementById('ao3-thinking-input').checked = getThinkingEnabled();
    document.getElementById('ao3-settings-overlay').classList.add('open');
  }

  // ==================== 按钮 ====================
  function ensureTranslateButton() {
    if (document.getElementById('ao3-translate-btn')) return;

    const btn = document.createElement('button');
    btn.id = 'ao3-translate-btn';
    btn.title = '翻译本章内容';
    btn.innerHTML = '🌐';
    btn.addEventListener('click', onTranslateClick);
    document.body.appendChild(btn);

    // 小齿轮
    const gear = document.createElement('button');
    gear.id = 'ao3-settings-gear';
    gear.title = '翻译设置';
    gear.innerHTML = '⚙';
    gear.addEventListener('click', openSettings);
    document.body.appendChild(gear);
  }

  // ==================== 提取文本 ====================
  function normalizeParagraphs(userstuff) {
    // AO3 常把整章塞进一个 <p>，用 <br><br> 分隔视觉段落。
    // 此函数在 DOM 层面把视觉段落拆成独立 <p>。
    // 两种模式：
    //   普通模式（双 <br> 边界）：散文段落，<br><br> 是段落边界，单 <br> 保留为行内换行
    //   行模式（<br> 数 ≥ LINE_MODE_MIN_BR）：邮件/信件/诗歌等 <br> 密集文本，
    //     每个 <br> 都是行边界，一行一译（用户需求：页面显示一行，译文一行）
    const allPElements = Array.from(userstuff.querySelectorAll('p'));
    let splitCount = 0;

    for (const originalP of allPElements) {
      const lineMode = originalP.querySelectorAll('br').length >= LINE_MODE_MIN_BR;
      const fragments = [];     // 每个 fragment: 一组连续 DOM 节点
      let current = [];         // 当前积累的节点

      if (lineMode) {
        // ---- 行模式：每个 <br> 都是行边界，空行（连续 <br> 或 <br> 前后空白）跳过 ----
        // 预处理：提升嵌套在 <b>/<em> 等内联元素内的 <br> 到 p 的直接子节点
        // （否则 childNodes 遍历不到它们，邮件头 <b><em>)<br>FROM:</em></b> 结构就无法拆分）
        for (const br of originalP.querySelectorAll('br')) {
          if (br.parentNode === originalP) continue;
          // 逐层向上提升：每层把 br 及其后兄弟移到父元素之后
          let guard = 0;
          while (br.parentNode !== originalP && guard++ < 20) {
            const parent = br.parentNode;
            const after = [];
            let sib = br.nextSibling;
            while (sib) { after.push(sib); sib = sib.nextSibling; }
            for (const n of after) parent.removeChild(n);
            const ref = parent.nextSibling;   // parent 在其父中的下一个兄弟
            parent.parentNode.insertBefore(br, ref);
            // 用 DocumentFragment 批量插入，保持 after 的原始顺序
            const frag = originalP.ownerDocument.createDocumentFragment();
            for (const n of after) frag.appendChild(n);
            br.parentNode.insertBefore(frag, br.nextSibling);
          }
        }
        // 现在遍历 childNodes
        for (const node of originalP.childNodes) {
          const isBR = node.nodeType === Node.ELEMENT_NODE && node.tagName === 'BR';
          const isWS  = node.nodeType === Node.TEXT_NODE && node.textContent.trim() === '';
          if (isBR) {
            if (current.length > 0) {
              fragments.push(current);
              current = [];
            }
            // br 本身丢弃
          } else if (isWS && current.length === 0) {
            // 行首空白忽略
          } else {
            current.push(node);
          }
        }
        if (current.length > 0) fragments.push(current);
      } else {
        // ---- 普通模式：双 <br> 边界（现有逻辑） ----
        let brQueue = [];         // 暂存的 <br> + 空白文本（可能组成双 <br>）
        for (const node of originalP.childNodes) {
          const isBR = node.nodeType === Node.ELEMENT_NODE && node.tagName === 'BR';
          const isWS  = node.nodeType === Node.TEXT_NODE && node.textContent.trim() === '';

          if (isBR) {
            if (brQueue.length > 0) {
              // 连续两个 <br>（中间可能夹空白）→ 段落边界
              fragments.push(current);
              current = [];
              brQueue = [];
            } else {
              // 第一个 <br>，暂存等待判断是单还是双
              brQueue.push(node);
            }
          } else if (isWS && brQueue.length > 0) {
            // <br> 后面的空白文本，可能是双 <br> 的分隔
            brQueue.push(node);
          } else {
            // 普通内容节点
            if (brQueue.length > 0) {
              // 前面的 <br> 是单换行 → 保留
              current.push(...brQueue);
              brQueue = [];
            }
            current.push(node);
          }
        }
        // 处理末尾残留的 <br>
        if (brQueue.length > 0) {
          current.push(...brQueue);
        }
        if (current.length > 0 || fragments.length === 0) {
          fragments.push(current);
        }
      }

      // 只有一个 fragment → 无需拆分
      if (fragments.length <= 1) continue;

      // 创建新的 <p> 元素
      console.log('[AO3 Translator]', lineMode ? '行模式拆分' : '拆分', '<p>：', fragments.length,
        '个视觉段落', lineMode ? '（<br> 密集，按行拆）' : '（原文有双 <br>）');
      splitCount += fragments.length - 1;
      const parent = originalP.parentNode;
      for (const frag of fragments) {
        const newP = document.createElement('p');
        // 复制原 <p> 的属性
        for (const attr of originalP.attributes) {
          newP.setAttribute(attr.name, attr.value);
        }
        // 附加节点
        for (const node of frag) {
          newP.appendChild(node.cloneNode(true));
        }
        parent.insertBefore(newP, originalP);
      }
      parent.removeChild(originalP);
    }

    if (splitCount > 0) {
      console.log('[AO3 Translator] normalizeParagraphs：共拆分了', splitCount, '个双 <br>');
    }
  }

  // 正文容器选择器：下载版 <div class="userstuff"> 是 #chapters 的直接子元素；
  // 网页版正文是 .userstuff.module（每个章节一个，均在 #chapters 内）。
  const BODY_CONTAINER_SEL = '#chapters > .userstuff, #chapters .userstuff.module';

  // 作品级/章节级 Summary/Notes 的 blockquote 选择器：
  // 下载版 #preface（作品级）与 #chapters .meta.group（章节级）；
  // 真实网页版 .module.summary/.module.notes（作品级+章节级都在 .preface.group 内，class="summary module"/"notes module"）
  const META_BQ_SEL = [
    '#preface blockquote.userstuff',
    '#chapters .meta.group blockquote.userstuff',
    '.module.summary blockquote.userstuff',
    '.module.notes blockquote.userstuff',
  ].join(', ');

  function collectTranslationUnits() {
    // ---- 1. 预处理：正文与元数据容器按 <br><br> 拆分 ----
    const seenContainers = new Set();
    for (const sel of [BODY_CONTAINER_SEL, META_BQ_SEL]) {
      for (const c of document.querySelectorAll(sel)) {
        if (seenContainers.has(c)) continue;
        seenContainers.add(c);
        normalizeParagraphs(c);
      }
    }

    const units = [];
    const seen = new Set();
    function push(type, el) {
      if (!el || seen.has(el)) return;
      seen.add(el);
      const text = el.textContent.trim();
      if (text) units.push({ type, el, text });
    }

    // ---- 2. 作品标题（下载版 #preface .meta h1 / 真实网页版 .preface.group h2.title.heading） ----
    push('title', document.querySelector(TITLE_SEL));

    // ---- 3. 标签（每条 <a> 一个单元，保留链接） ----
    for (const a of document.querySelectorAll(TAG_SEL)) {
      push('tag', a);
    }

    // ---- 4. 作品级 + 章节级 Summary/Notes 段落（每个 p 一个单元） ----
    // 注意：必须给每个选择器都加 ' p'（META_BQ_SEL + ' p' 只会给最后一个加，匹配到 blockquote 本身）
    const metaPSel = META_BQ_SEL.split(', ').map(s => s + ' p').join(', ');
    for (const p of document.querySelectorAll(metaPSel)) {
      push('meta-para', p);
    }

    // ---- 5. 章节标题（下载版 h2.heading / 网页版 h3.title） ----
    for (const h of document.querySelectorAll('#chapters h2.heading, #chapters h3.title')) {
      push('chapter-title', h);
    }

    // ---- 6. 正文段落：只取容器的直接子 <p>（blockquote 内不翻） ----
    for (const container of document.querySelectorAll(BODY_CONTAINER_SEL)) {
      for (const child of container.children) {
        if (child.tagName === 'P') push('body-para', child);
      }
    }

    // ---- 7. 按文档顺序排序 ----
    units.sort((a, b) => {
      const pos = a.el.compareDocumentPosition(b.el);
      if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
      if (pos & Node.DOCUMENT_POSITION_PRECEDING) return 1;
      return 0;
    });

    const counts = {};
    for (const u of units) counts[u.type] = (counts[u.type] || 0) + 1;
    console.log('[AO3 Translator] collectTranslationUnits：共', units.length, '个单元',
      '（标题', counts.title || 0,
      '· 标签', counts.tag || 0,
      '· 元数据', counts['meta-para'] || 0,
      '· 章节标题', counts['chapter-title'] || 0,
      '· 正文', counts['body-para'] || 0, '）');
    return units;
  }

  // ==================== 翻译逻辑 ====================
  // 作品背景：标题 + 摘要 + 前若干标签，注入每个请求，帮助模型理解作品设定（术语统一）
  function buildWorkMeta() {
    const titleEl = document.querySelector(TITLE_SEL);
    const sumEl = document.querySelector('#preface blockquote.userstuff, .module.summary blockquote.userstuff');
    const lines = [];
    if (titleEl) lines.push('标题: ' + titleEl.textContent.trim());
    if (sumEl) {
      const s = sumEl.textContent.replace(/\s+/g, ' ').trim().slice(0, WORK_META_SUMMARY_CHARS);
      if (s) lines.push('摘要: ' + s);
    }
    const tags = [...document.querySelectorAll(TAG_SEL)]
      .slice(0, WORK_META_TAG_COUNT)
      .map(a => a.textContent.trim())
      .filter(Boolean);
    if (tags.length) lines.push('标签: ' + tags.join(' | '));
    return lines.join('\n');
  }

  function buildSystemPrompt(type) {
    if (type === 'tag') {
      return `你是一个 AO3 同人作品标签翻译助手。请将 [待翻译] 中的英文标签翻译成简体中文。

翻译原则：
- 保持简洁，直译即可，不要添加解释或评论
- 专有名词（人名、作品名、系列名）用通行译名或音译
- 保留标签中的连字符、斜杠等结构
- 只翻译 [待翻译] 中的标签，不要翻译 [作品背景]
- 只输出译文，不要任何额外文字`;
    }
    return `你是一位资深文学翻译。请将 [待翻译] 中的英文小说/同人作品翻译成简体中文。

翻译原则：
- 保持原文的风格、语气和情感色彩
- 文学性优先：使用自然流畅的中文，避免生硬直译
- 对话要口语化、符合人物性格
- 注意与前文译文的连贯性（代词指代、情节延续）
- 专有名词（人名、地名）保持前后一致，并参考 [作品背景] 中的设定
- 保留原文的强调标记（如斜体用书名号《》标示）
- 只翻译 [待翻译] 中的内容，不要翻译 [作品背景]、[前文译文] 或 [后文原文]
- 只输出翻译结果，不要任何解释、注释或额外文字`;
  }

  function buildUserPrompt(unit, workMeta, beforeTrans, afterOrig) {
    const parts = [];
    if (workMeta) parts.push('[作品背景]（仅供理解作品设定，请勿翻译）\n' + workMeta);
    if (beforeTrans && beforeTrans.length > 0) {
      const ctxLines = beforeTrans.map((t, i) => '--- 第 ' + (i + 1) + ' 段 ---\n' + t);
      parts.push('[前文译文]（已翻译内容，仅供理解上下文，请勿重复翻译）\n' + ctxLines.join('\n\n'));
    }
    parts.push('[待翻译]\n' + unit.text);
    if (afterOrig) parts.push('[后文原文]（仅参考上下文，请勿翻译）\n' + afterOrig);
    return parts.join('\n\n');
  }

  // 清洗模型输出：去掉可能残留的 Markdown 引用符（防御性处理）
  function cleanTranslatedText(text) {
    return text.replace(/^\s*>\s?/, '').trim();
  }

  // 翻译单个单元：每次 1 次 API 调用（BATCH_SIZE=1，响应天然一一对应，零拆分）
  function translateOne(unit, ctx) {
    return new Promise((resolve, reject) => {
      const apiKey = getApiKey();
      if (!apiKey) {
        reject(new Error('请先设置 DeepSeek API Key（点击翻译按钮旁的小齿轮 ⚙）'));
        return;
      }

      const systemPrompt = buildSystemPrompt(unit.type);
      const userText = buildUserPrompt(unit, ctx.workMeta, ctx.beforeTrans, ctx.afterOrig);
      const tStart = performance.now();
      const model = getModel();
      const thinking = getThinkingEnabled();

      // 构建请求体
      const reqBody = {
        model: model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userText },
        ],
        temperature: 0.3,
        max_tokens: 8192,
      };

      // deepseek-v4 系列支持思考模式开关，默认关闭以提速
      if (model.startsWith('deepseek-v4')) {
        reqBody.thinking = { type: thinking ? 'enabled' : 'disabled' };
      }

      GM_xmlhttpRequest({
        method: 'POST',
        url: API_URL,
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + apiKey,
        },
        data: JSON.stringify(reqBody),
        timeout: 120000,
        onload: function (resp) {
          const elapsed = (performance.now() - tStart).toFixed(0);

          if (resp.status < 200 || resp.status >= 300) {
            let detail = resp.responseText || '';
            try {
              const errData = JSON.parse(detail);
              detail = errData.error?.message || errData.message || detail;
            } catch (_) {}
            if (detail.length > 300) detail = detail.slice(0, 300) + '…';
            console.warn('[AO3 Translator] ✗ HTTP', resp.status, '|', elapsed + 'ms');
            reject(new Error(`API 返回错误 (HTTP ${resp.status}): ${detail}`));
            return;
          }

          try {
            const data = JSON.parse(resp.responseText);
            if (data.error) {
              console.warn('[AO3 Translator] ✗ API error |', elapsed + 'ms');
              reject(new Error('API 错误: ' + (data.error.message || JSON.stringify(data.error))));
              return;
            }
            const translatedText = cleanTranslatedText(data.choices?.[0]?.message?.content || '');
            if (!translatedText) {
              console.warn('[AO3 Translator] ✗ 空响应 |', elapsed + 'ms');
              reject(new Error('API 返回为空，请检查 API Key 是否有效'));
              return;
            }
            const tokensUsed = data.usage?.total_tokens || '?';
            console.log('[AO3 Translator] ✓', elapsed + 'ms',
              '| 入', userText.length, '字 → 出', translatedText.length, '字',
              '| tokens:', tokensUsed);
            resolve(translatedText);
          } catch (e) {
            console.warn('[AO3 Translator] ✗ 解析失败 |', elapsed + 'ms');
            reject(new Error('解析 API 返回失败: ' + e.message));
          }
        },
        onerror: function (resp) {
          const elapsed = (performance.now() - tStart).toFixed(0);
          console.error('[AO3 Translator] ✗ 网络错误 |', elapsed + 'ms',
            '|', resp ? ('HTTP ' + (resp.status || '?') + ' ' + (resp.statusText || '')) : '');
          let detail = '';
          if (resp) {
            detail = `HTTP ${resp.status || '?'} ${resp.statusText || ''}`;
            if (resp.responseText) {
              const txt = resp.responseText.slice(0, 200);
              detail += ` — ${txt}`;
            }
          }
          reject(new Error('网络请求失败' + (detail ? ': ' + detail : '，请检查网络连接或防火墙设置')));
        },
        ontimeout: function () {
          const elapsed = (performance.now() - tStart).toFixed(0);
          console.warn('[AO3 Translator] ✗ 超时 |', elapsed + 'ms');
          reject(new Error('请求超时（120秒），请检查网络或稍后重试'));
        },
      });
    });
  }

  async function translateAllUnits(units, onProgress) {
    const total = units.length;
    const allResults = [];
    let doneCount = 0;
    const tOverall = performance.now();
    const model = getModel();
    const workMeta = buildWorkMeta();

    const counts = {};
    for (const u of units) counts[u.type] = (counts[u.type] || 0) + 1;
    console.log(
      '══════════════════════════════════════\n' +
      '[AO3 Translator] 开始翻译\n' +
      '  模型:    ' + model + '\n' +
      '  思考:    ' + (getThinkingEnabled() ? '开启' : '关闭') + '\n' +
      '  单元:    标题 ' + (counts.title || 0) +
        ' · 标签 ' + (counts.tag || 0) +
        ' · 元数据 ' + (counts['meta-para'] || 0) +
        ' · 章节标题 ' + (counts['chapter-title'] || 0) +
        ' · 正文 ' + (counts['body-para'] || 0) + '\n' +
      '  前文:    最近译文 ≤' + MAX_CONTEXT_CHARS + ' 字符  后文: ' + CONTEXT_AFTER + ' 段\n' +
      '  标签并发: ' + TAG_CONCURRENCY + '\n' +
      '══════════════════════════════════════'
    );

    const bodyUnits = units.filter(u => u.type === 'body-para');
    let bodyIdx = 0;
    const translatedBody = [];   // 已翻译的正文（原文+译文），用于前文上下文

    function report(unit, translation) {
      allResults.push({ original: unit, translation });
      insertUnitTranslation(unit, translation);
      doneCount++;
      if (onProgress) onProgress(doneCount, total);
    }

    // ---- 标签：并发池（短文本、无上下文依赖，完成即插入） ----
    const tagUnits = units.filter(u => u.type === 'tag');
    let tagCursor = 0;
    async function tagWorker() {
      while (tagCursor < tagUnits.length) {
        const unit = tagUnits[tagCursor++];
        try {
          const trans = await translateOne(unit, { workMeta });
          report(unit, trans);
        } catch (err) {
          console.warn('[AO3 Translator] ✗ 标签翻译失败 |', err.message);
          report(unit, '[翻译失败: ' + err.message + ']');
        }
      }
    }
    const poolSize = Math.min(TAG_CONCURRENCY, tagUnits.length);
    const tagWorkers = [];
    for (let w = 0; w < poolSize; w++) tagWorkers.push(tagWorker());
    const tagPoolDone = Promise.all(tagWorkers);

    // ---- 其余单元：顺序执行（正文带前文译文 + 后文原文上下文） ----
    for (const unit of units) {
      if (unit.type === 'tag') continue;

      // ---- 暂停检查 ----
      if (isPaused) {
        console.log('[AO3 Translator] ⏸ 翻译已暂停（' + doneCount + '/' + total + ' 已完成）');
        await new Promise(resolve => { pauseResolve = resolve; });
        console.log('[AO3 Translator] ▶ 翻译继续');
      }

      try {
        let trans;
        if (unit.type === 'body-para') {
          // 前文上下文：最近的译文，按字符预算截取（译文比原文更有助于连贯性）
          const before = [];
          let chars = 0;
          for (let i = translatedBody.length - 1; i >= 0; i--) {
            if (chars + translatedBody[i].trans.length > MAX_CONTEXT_CHARS) break;
            if (before.length >= MAX_CONTEXT_PARAS) break;
            before.unshift(translatedBody[i].trans);
            chars += translatedBody[i].trans.length;
          }
          // 后文原文：帮助 LLM 预判后续内容
          const after = bodyUnits[bodyIdx + 1] ? bodyUnits[bodyIdx + 1].text : null;
          trans = await translateOne(unit, { workMeta, beforeTrans: before, afterOrig: after });
          translatedBody.push({ orig: unit.text, trans });
        } else {
          trans = await translateOne(unit, { workMeta });
        }
        report(unit, trans);
      } catch (err) {
        report(unit, '[翻译失败: ' + err.message + ']');
      }

      if (unit.type === 'body-para') bodyIdx++;
    }

    // 等待标签并发池收尾
    await tagPoolDone;

    const totalSec = ((performance.now() - tOverall) / 1000).toFixed(1);
    const avgSec = ((performance.now() - tOverall) / total / 1000).toFixed(1);
    const okCount = allResults.filter(r => !r.translation.startsWith('[翻译失败')).length;
    console.log(
      '══════════════════════════════════════\n' +
      '[AO3 Translator] 翻译完成\n' +
      '  总耗时:  ' + totalSec + 's\n' +
      '  平均:    ' + avgSec + 's/单元\n' +
      '  成功:    ' + okCount + '/' + total + '\n' +
      '══════════════════════════════════════'
    );

    return allResults;
  }

  // ==================== 显示翻译 ====================
  function insertUnitTranslation(unit, text) {
    if (unit.type === 'tag') {
      // 标签译文：紧跟原 <a> 后面插入 span（保留链接，可并发插入）
      if (unit.el.nextElementSibling?.classList?.contains('ao3-trans-tag')) return;
      const span = document.createElement('span');
      span.className = 'ao3-trans-tag';
      span.textContent = text;
      unit.el.insertAdjacentElement('afterend', span);
      return;
    }

    // 段落类（标题/元数据/正文）：紧跟原文后面插入 <p>
    if (unit.el.nextElementSibling?.classList?.contains('ao3-trans-para')) return;
    const transP = document.createElement('p');
    transP.className = 'ao3-trans-para' +
      (unit.type === 'title' || unit.type === 'chapter-title' ? ' ao3-trans-title' : '');
    transP.textContent = text;
    unit.el.insertAdjacentElement('afterend', transP);
  }

  function removeTranslations() {
    document.querySelectorAll('p.ao3-trans-para, span.ao3-trans-tag').forEach(el => el.remove());
  }

  // ==================== 主流程 ====================
  async function onTranslateClick() {
    const btn = document.getElementById('ao3-translate-btn');

    // ---- 状态 1: 翻译中 → 暂停 ----
    if (isTranslating && !isPaused) {
      isPaused = true;
      if (btn) {
        btn.classList.remove('translating');
        btn.classList.add('paused');
        btn.innerHTML = '⏸';
        btn.title = '点击继续翻译';
      }
      showToast('⏸ 翻译已暂停，点击按钮继续');
      return;
    }

    // ---- 状态 2: 已暂停 → 继续 ----
    if (isTranslating && isPaused) {
      isPaused = false;
      if (btn) {
        btn.classList.remove('paused');
        btn.classList.add('translating');
        btn.innerHTML = '⏳';
        btn.title = '点击暂停翻译';
      }
      showToast('▶ 继续翻译...');
      if (pauseResolve) {
        pauseResolve();
        pauseResolve = null;
      }
      return;
    }

    // ---- 状态 3: 翻译完成，切换显示/隐藏 ----
    if (hasTranslated) {
      if (translationsVisible) {
        removeTranslations();
        translationsVisible = false;
        if (btn) btn.innerHTML = '🌐';
        showToast('翻译已隐藏，再次点击显示');
      } else {
        for (const item of translationData) {
          insertUnitTranslation(item.original, item.translation);
        }
        translationsVisible = true;
        if (btn) btn.innerHTML = '👁';
        showToast('翻译已显示');
      }
      return;
    }

    // ---- 状态 4: 首次翻译 ----
    const units = collectTranslationUnits();
    if (units.length === 0) {
      showToast('⚠️ 未找到可翻译的内容', true);
      return;
    }

    isTranslating = true;
    isPaused = false;
    if (btn) {
      btn.classList.add('translating');
      btn.innerHTML = '⏳';
      btn.title = '点击暂停翻译';
    }

    setProgress(0);
    showToast(`📖 正在翻译 ${units.length} 个单元...`);

    try {
      translationData = await translateAllUnits(units, (done, total) => {
        setProgress(Math.round((done / total) * 100));
        if (!isPaused) {
          showToast(`📝 已翻译 ${done}/${total} 个单元`);
        }
      });

      hasTranslated = true;
      translationsVisible = true;

      if (btn) {
        btn.classList.remove('translating', 'paused');
        btn.innerHTML = '👁';
        btn.title = '点击切换原文/译文';
      }
      setProgress(100);
      hideProgress();
      showToast(`✅ 翻译完成！共 ${translationData.length} 个单元`);
    } catch (err) {
      if (btn) {
        btn.classList.remove('translating', 'paused');
        btn.innerHTML = '🌐';
      }
      hideProgress();
      showToast('❌ ' + err.message, true);
    } finally {
      isTranslating = false;
      isPaused = false;
    }
  }

  // ==================== 初始化 ====================
  function init() {
    ensureTranslateButton();
    ensureSettingsOverlay();

    // 首次使用提示
    if (!getApiKey()) {
      setTimeout(() => {
        showToast('👋 首次使用？点击 ⚙ 设置 DeepSeek API Key');
      }, 1500);
    }
  }

  // 页面加载完成后初始化
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
