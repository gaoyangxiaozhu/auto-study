(async () => {
  /********** Key 缓存（localStorage，按 hostname 隔离） **********/
  (function setupDeepSeekKeyCache() {
    const USE_SESSION_STORAGE = false; // 若想更短暂、更安全改为 true
    const STORAGE_PREFIX = "deepseek_key_v1@";
    const storage = USE_SESSION_STORAGE ? window.sessionStorage : window.localStorage;
    const hostKey = STORAGE_PREFIX + (location.hostname || "site");
    const DEFAULT_TTL_DAYS = null;

    function nowMs() { return Date.now(); }
    function toMsDays(d) { return d * 24 * 60 * 60 * 1000; }

    function readStored() {
      try {
        const raw = storage.getItem(hostKey);
        if (!raw) return null;
        const obj = JSON.parse(raw);
        if (!obj || !obj.key) return null;
        if (obj.savedAt && obj.ttlDays) {
          const expireAt = obj.savedAt + toMsDays(obj.ttlDays);
          if (nowMs() > expireAt) {
            storage.removeItem(hostKey);
            console.log("[DeepSeekKey] 本地缓存已过期，已清除，请重新输入。");
            return null;
          }
        }
        return obj.key;
      } catch (e) {
        try { storage.removeItem(hostKey); } catch {}
        return null;
      }
    }

    function storeKey(key, ttlDays = DEFAULT_TTL_DAYS) {
      try {
        const obj = { key: String(key), savedAt: nowMs(), ttlDays: ttlDays };
        storage.setItem(hostKey, JSON.stringify(obj));
        console.log(`[DeepSeekKey] 已保存到 ${USE_SESSION_STORAGE ? "sessionStorage" : "localStorage"}（hostKey=${hostKey}）。`);
      } catch (e) {
        console.warn("[DeepSeekKey] 保存失败：", e);
      }
    }

    function removeKey() {
      try { storage.removeItem(hostKey); console.log("[DeepSeekKey] 本地缓存已清除。"); } catch (e) { console.warn(e); }
    }

    window.clearDeepSeekKey = removeKey;

    if (!window.DEEPSEEK_API_KEY) {
      const cached = readStored();
      if (cached) window.DEEPSEEK_API_KEY = cached;
      else {
        // 仅在无缓存且无全局变量时提示一次输入
        try {
          const entered = window.prompt("请输入 DeepSeek API Key（将可选择保存到本地 localStorage，若取消则仅本次使用）：", "");
          if (entered && entered.trim()) {
            const trimmed = entered.trim();
            const save = confirm("是否将此 Key 保存到本地（localStorage）以便下次自动使用？\n注意：本地存储可能被本站脚本读取。");
            if (save) storeKey(trimmed);
            window.DEEPSEEK_API_KEY = trimmed;
          } else {
            console.warn("[DeepSeekKey] 未输入 Key，脚本后续会要求手动提供。");
          }
        } catch (e) {
          console.warn("[DeepSeekKey] 获取 Key 时发生异常：", e);
        }
      }
    } else {
      console.log("[DeepSeekKey] 从全局变量读取到 Key（不会显示）。");
    }
  })();

  /****************** 基本配置 ******************/
  const DEEPSEEK_API_KEY = window.DEEPSEEK_API_KEY || window.OPENROUTER_API_KEY || null;
  if (!DEEPSEEK_API_KEY) { console.error("缺少 DeepSeek API Key（window.DEEPSEEK_API_KEY）。终止。"); return; }
  const DEEPSEEK_ENDPOINT = "https://api.deepseek.com/v1/chat/completions";
  const MODEL_CANDIDATES = [ window.DEEPSEEK_MODEL || "deepseek-chat", "deepseek-reasoner" ];
  const TEMPERATURE = 0;
  const MAX_RETRIES = 5;
  const BASE_DELAY_MS = 800;
  const JITTER_MS = 300;

  /****************** DOM 抓题 ******************/
  function extractQAFromDOM() {
    const items = Array.from(document.querySelectorAll('ul.exam_list li'));
    const results = [];
    for (const li of items) {
      const h3 = li.querySelector('h3.name');
      if (!h3) continue;
      const questionRaw = h3.textContent.trim();
      const optionPs = Array.from(li.querySelectorAll('p')).filter(p => p.querySelector('input[type="radio"]'));
      const options = optionPs.map(p => {
        const full = (p.textContent || "").replace(/\s+/g, " ").trim();
        const m = full.match(/^([A-E])\s*[:：]\s*(.+)$/i);
        if (m) return { key: m[1].toUpperCase(), text: m[2].trim(), pElem: p };
        const inp = p.querySelector('input[type="radio"]');
        const key = (inp && inp.value) ? String(inp.value).toUpperCase() : "";
        return { key, text: full, pElem: p };
      }).filter(o => o.key && o.text);

      results.push({
        questionRaw,
        question: questionRaw.replace(/^\s*【[^】]*】\s*/g, "").trim(),
        options,
        liElement: li
      });
    }
    const seen = new Set();
    return results.filter(r => (seen.has(r.questionRaw) ? false : (seen.add(r.questionRaw), true)));
  }

  const qaList = extractQAFromDOM();
  if (!qaList.length) { console.warn("未在页面中找到题目（selector: 'ul.exam_list li'）。终止。"); return; }
  console.log(`抓到 ${qaList.length} 道题，准备请求 DeepSeek 模型...`);

  /****************** 构造批量提示（JSON 输出） ******************/
  function buildBatchPromptJSON(qaList) {
    const blocks = qaList.map((qa, i) => {
      const opts = qa.options.map(o => `${o.key}. ${o.text}`).join("\n");
      return `Q${i+1}：${qa.question}\n选项：\n${opts}`;
    }).join("\n\n");

    return `你是一位医学考试助教。下面有多道单选题，请逐题作答。

严格输出要求（非常重要）：
- 只输出一个 JSON 数组，不要输出任何其他内容（不要前后缀文字、不要 Markdown、不要思维过程）。
- 数组元素对象格式：{"q": 题号(数字), "answer": "A|B|C|D|E 中之一", "reason": "一句话中文理由"}。
- "answer" 必须仅从该题给定的选项字母里选；如果不确定，也要选最合理的一项。
- 禁止输出多余字段。

题目如下：
${blocks}`;
  }

  /****************** 网络请求（DeepSeek） ******************/
  function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
  function backoffDelay(attempt) {
    const exp = BASE_DELAY_MS * Math.pow(2, attempt - 1);
    const jitter = Math.floor(Math.random() * JITTER_MS);
    return exp + jitter;
  }

  async function callDeepSeek(model, modelPrompt) {
    const body = {
      model,
      temperature: TEMPERATURE,
      messages: [
        { role: "system", content: "你是严谨的医学考试助教，只能在给定选项中作答，并严格按用户要求以 JSON 输出。" },
        { role: "user", content: modelPrompt }
      ]
    };

    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      try {
        const res = await fetch(DEEPSEEK_ENDPOINT, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${DEEPSEEK_API_KEY}`
          },
          body: JSON.stringify(body)
        });

        const text = await res.text().catch(() => "");
        if (!res.ok) {
          const status = res.status;
          const retryAfter = res.headers.get("retry-after");
          if ([401,402,403].includes(status)) {
            let hint = status===402 ? "（Payment Required：可能余额不足）" : (status===401?"（Key 无效）":"（权限被拒绝）");
            throw new Error(`HTTP ${status} ${res.statusText} ${hint} —— ${text}`);
          }
          if (status===429 && attempt < MAX_RETRIES) {
            const delayMs = retryAfter ? Math.max(1000, Number(retryAfter)*1000) : backoffDelay(attempt);
            console.warn(`限流 429，第 ${attempt} 次重试将在 ${Math.round(delayMs/1000)}s 后进行。`);
            await sleep(delayMs);
            continue;
          }
          if ((status>=500 && status<600) && attempt < MAX_RETRIES) {
            const delayMs = backoffDelay(attempt);
            console.warn(`服务端错误 ${status}，第 ${attempt} 次重试将在 ${Math.round(delayMs/1000)}s 后进行。`);
            await sleep(delayMs);
            continue;
          }
          throw new Error(`HTTP ${status} ${res.statusText} —— ${text}`);
        }

        try { return JSON.parse(text); } catch (e) { throw new Error("响应解析失败（非 JSON）：" + e); }
      } catch (err) {
        if (attempt < MAX_RETRIES && /Failed to fetch|NetworkError|timeout/i.test(String(err))) {
          const delayMs = backoffDelay(attempt);
          console.warn(`网络错误，第 ${attempt} 次重试将在 ${Math.round(delayMs/1000)}s 后进行：`, err?.message || err);
          await sleep(delayMs);
          continue;
        }
        throw err;
      }
    }
    throw new Error("达到最大重试次数");
  }

  /****************** 解析 JSON 输出工具 ******************/
  function stripThinkBlocks(text) { return String(text||"").replace(/<think>[\s\S]*?<\/think>/gi, "").trim(); }
  function extractFirstJSONArray(text) {
    const t = stripThinkBlocks(text);
    const mCode = t.match(/```json\s*([\s\S]*?)```/i) || t.match(/```\s*([\s\S]*?)```/);
    if (mCode) { try { return JSON.parse(mCode[1]); } catch {} }
    const first = t.indexOf('[');
    const last = t.lastIndexOf(']');
    if (first !== -1 && last !== -1 && last > first) {
      const slice = t.slice(first, last+1);
      try { return JSON.parse(slice); } catch {}
    }
    try { return JSON.parse(t); } catch {}
    return null;
  }

  /****************** 发送请求并解析答案 ******************/
  const modelPrompt = buildBatchPromptJSON(qaList);
  let data = null;
  try {
    for (const model of MODEL_CANDIDATES) {
      console.log(`尝试 DeepSeek 模型：${model}`);
      try {
        data = await callDeepSeek(model, modelPrompt);
        if (data) break;
      } catch (e) {
        console.warn(`模型 ${model} 返回错误：`, e?.message || e);
        if (/401|402|403|Payment Required|余额|无效/i.test(String(e))) { throw e; }
      }
    }
  } catch (err) {
    console.error("调用 DeepSeek 失败：", err?.message || err);
    return;
  }

  const rawContent = data?.choices?.[0]?.message?.content || "";
  const arr = extractFirstJSONArray(rawContent);
  if (!Array.isArray(arr)) {
    console.warn("未从模型输出解析到 JSON 数组，模型原文前 1200 字：\n", stripThinkBlocks(rawContent).slice(0,1200));
    console.error("解析失败，终止。");
    return;
  }

  const byQ = new Map();
  for (const item of arr) {
    if (!item || typeof item !== "object") continue;
    const qn = Number(item.q);
    const ans = String(item.answer || "").trim().toUpperCase();
    const reason = String(item.reason || "").trim();
    if (Number.isFinite(qn)) byQ.set(qn, { ans, reason });
  }

  const results = [];
  for (let i = 0; i < qaList.length; i++) {
    const idx = i+1;
    const qa = qaList[i];
    const got = byQ.get(idx) || {};
    let answer = got.ans || null;
    const allowed = new Set(qa.options.map(o => o.key));
    if (!answer || !allowed.has(answer)) answer = null;
    results.push({ index: idx, questionRaw: qa.questionRaw, options: qa.options, answer, reason: got.reason || "" });
  }

  console.table(results.map(r => ({ 序号: r.index, 题目: r.questionRaw, 答案: r.answer || "（未解析）", 理由: r.reason })));

  /****************** 人性化模拟点击实现（自包含） ******************/
  function randBetween(min, max) { return Math.floor(Math.random()*(max-min+1))+min; }
  function randDelay() { return randBetween(900, 1500); } // 每题阅读思考延迟（可调）
  function smallDelay() { return randBetween(90, 260); }
  function dispatchMouseEvent(target, type, clientX=0, clientY=0) {
    try {
      const ev = new MouseEvent(type, { view: window, bubbles: true, cancelable: true, composed: true, clientX, clientY, button:0 });
      target.dispatchEvent(ev);
    } catch (e) { try { target.click(); } catch(_) {} }
  }
  async function simulateClick(target) {
    if (!target) return;
    try { target.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'center' }); } catch (e) {}
    await sleep(randBetween(300, 900));
    let rect=null; try{ rect=target.getBoundingClientRect(); }catch(e){ rect=null; }
    const baseX = rect ? Math.floor(rect.left+rect.width/2) : randBetween(20,200);
    const baseY = rect ? Math.floor(rect.top+rect.height/2) : randBetween(20,200);
    const cx = baseX + randBetween(-6,6), cy = baseY + randBetween(-6,6);
    const steps = randBetween(3,7);
    for (let i=0;i<steps;i++){ dispatchMouseEvent(target,'mousemove', Math.round(cx+randBetween(-3,3)), Math.round(cy+randBetween(-3,3))); await sleep(randBetween(8,40)); }
    dispatchMouseEvent(target,'mousedown',cx,cy); await sleep(smallDelay());
    dispatchMouseEvent(target,'mouseup',cx,cy); await sleep(smallDelay());
    dispatchMouseEvent(target,'click',cx,cy); try{ target.click(); }catch(e){}
    await sleep(randBetween(700,1500));
  }

  async function applyAnswersToDOMHuman(qaList, results) {
    const applied = [];
    console.log("开始模拟填写答案（无弹窗确认）... 请不要切换页面或刷新。");
    for (let i=0;i<results.length;i++) {
      const r = results[i];
      const qa = qaList[i];
      const want = r.answer;
      let ok=false, info="";
      await sleep(randDelay()); // 阅读思考时间
      if (want) {
        let radio = qa.liElement.querySelector(`input[type="radio"][value="${want}"]`);
        let targetEl = null;
        if (radio) {
          if (radio.id) {
            const lab = qa.liElement.querySelector(`label[for="${radio.id}"]`);
            if (lab) targetEl = lab;
          }
          if (!targetEl) { const p = radio.closest('p'); targetEl = p || radio; }
        } else {
          const pCandidate = Array.from(qa.liElement.querySelectorAll('p')).find(p => {
            const txt = (p.textContent||"").trim();
            return txt.startsWith(want + ":") || txt.startsWith(want + "：") || txt.match(new RegExp("^\\s*"+want+"\\b"));
          });
          if (pCandidate) {
            const r2 = pCandidate.querySelector('input[type="radio"]');
            if (r2) { radio = r2; targetEl = pCandidate; } else targetEl = pCandidate;
          }
        }
        if (!targetEl && radio) targetEl = radio;
        if (targetEl) {
          try {
            await sleep(randBetween(120,600));
            await simulateClick(targetEl);
            if (radio) { radio.checked = true; radio.dispatchEvent(new Event('change', { bubbles: true })); }
            ok = true; info = `选中 ${want}`;
          } catch (e) { info = `尝试选中 ${want} 出错: ${e?.message || e}`; }
        } else { info = `未找到 value="${want}" 的 radio 或对应段落`; }
      } else { info = "无答案（未解析）"; }
      applied.push({ index: r.index, question: r.questionRaw, want: r.answer || "（无）", applied: ok, info });
      await sleep(randBetween(900,1000)); // 每题后较长间隔
    }
    console.log("模拟填写完成。");
    return applied;
  }

  /****************** 执行填写并自动提交（无弹窗） ******************/
  let applied;
  try {
    applied = await applyAnswersToDOMHuman(qaList, results);
    console.table(applied);
  } catch (e) {
    console.error("在模拟填写过程中出错：", e);
    return;
  }

  // 自动点击提交按钮（#tjkj），不再弹窗确认
  const submitBtn = document.querySelector('#tjkj');
  if (!submitBtn) {
    console.warn("找不到提交按钮（#tjkj）。请确认元素存在。");
    return applied;
  }

  try {
    console.log(`开始模拟点击提交按钮（#tjkj）...`); // 仅 log
    await simulateClick(submitBtn);
    console.log("已尝试点击提交按钮（模拟完成）。如果页面需要额外确认，请手动检查。");
  } catch (e) {
    console.error("尝试点击提交时出错：", e);
  }

  return applied;
})();
