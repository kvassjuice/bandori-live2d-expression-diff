// ==UserScript==
// @name         BanG Dream! Live2D 差分助手：动作×表情批量匹配
// @namespace    https://github.com/kvassjuice/bandori-live2d-expression-diff
// @version      3.31.0
// @description  为 live2d.haneoka.org 批量生成动作×表情差分并打包 ZIP。
// @author       kvassjuice
// @match        https://live2d.haneoka.org/*
// @homepageURL  https://github.com/kvassjuice/bandori-live2d-expression-diff
// @supportURL   https://github.com/kvassjuice/bandori-live2d-expression-diff/issues
// @updateURL    https://raw.githubusercontent.com/kvassjuice/bandori-live2d-expression-diff/main/bandori-live2d-expression-diff.user.js
// @downloadURL  https://raw.githubusercontent.com/kvassjuice/bandori-live2d-expression-diff/main/bandori-live2d-expression-diff.user.js
// @require      https://cdn.jsdelivr.net/npm/jszip@3.10.1/dist/jszip.min.js
// @grant        none
// @run-at       document-idle
// @license      MIT
// ==/UserScript==

(function () {
  'use strict';

  /* ============================ 通用工具 ============================ */

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // 后台标签页会节流主线程 setTimeout（≥1s）。用 Worker 计时保证切换标签页后仍按真实时间推进。
  let sleepWorker = null;
  let sleepSeq = 0;
  const sleepCbs = new Map();
  function workerSleep(ms) {
    if (typeof Worker === 'undefined') return sleep(ms);
    if (!sleepWorker) {
      try {
        const code = 'self.onmessage=e=>{const{id,ms}=e.data;setTimeout(()=>self.postMessage(id),ms)};';
        sleepWorker = new Worker(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })));
        sleepWorker.onmessage = (e) => {
          const cb = sleepCbs.get(e.data);
          if (cb) {
            sleepCbs.delete(e.data);
            cb();
          }
        };
      } catch {
        return sleep(ms);
      }
    }
    return new Promise((resolve) => {
      const id = ++sleepSeq;
      sleepCbs.set(id, resolve);
      sleepWorker.postMessage({ id, ms });
    });
  }
  const sanitize = (s) => (s ? String(s).replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, '') : '');
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

  // 统一日志埋点：便于排查批量截取漏项
  const logInfo = (...a) => {
    try { console.info('[表情差分助手]', ...a); } catch { /* 忽略 */ }
  };
  const logWarn = (...a) => {
    try { console.warn('[表情差分助手]', ...a); } catch { /* 忽略 */ }
  };

  function downloadBlob(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  /* ================= 背景解析（与原站逻辑保持一致） ================= */
  /* == engine start == */

  const GRADIENT_PRESET_ID = 'id-photo-blue-white-gradient';
  const CUSTOM_BG_PREFIX = 'custom-bg:';

  function normHex(hex, fallback = '#ffffff') {
    if (!/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(hex || '')) return fallback;
    if (hex.length === 4) {
      const [r, g, b] = [hex[1], hex[2], hex[3]];
      return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
    }
    return hex.toLowerCase();
  }

  function hexToRgb(hex, fallback = '#ffffff') {
    const s = normHex(hex, fallback).slice(1);
    return {
      r: Number.parseInt(s.slice(0, 2), 16),
      g: Number.parseInt(s.slice(2, 4), 16),
      b: Number.parseInt(s.slice(4, 6), 16),
    };
  }

  function rgba(hex, alpha) {
    const { r, g, b } = hexToRgb(hex);
    const a = clamp((alpha || 0) / 100, 0, 1);
    return `rgba(${r}, ${g}, ${b}, ${a})`;
  }

  const BG_DIRECTIONS = ['to bottom', 'to right', 'to top', 'to left', 'to bottom right', 'to top left', 'to top right', 'to bottom left'];

  function normalizeCustomBg(obj = {}) {
    return {
      primary: normHex(obj.primary, '#e5004f'),
      alpha: clamp(Number.parseInt(obj.alpha, 10) || 0, 0, 100),
      gradient: !!obj.gradient,
      secondary: normHex(obj.secondary, '#ffffff'),
      secondaryAlpha: clamp(Number.parseInt(obj.secondaryAlpha, 10) || 0, 0, 100),
      direction: BG_DIRECTIONS.includes(obj.direction) ? obj.direction : 'to bottom',
    };
  }

  function parseCustomBgValue(value) {
    if (!value || typeof value !== 'string' || !value.startsWith(CUSTOM_BG_PREFIX)) return null;
    try {
      return normalizeCustomBg(JSON.parse(decodeURIComponent(value.slice(CUSTOM_BG_PREFIX.length))));
    } catch {
      return null;
    }
  }

  function parseBackground(value) {
    if (!value || value === 'transparent') return { type: 'transparent' };
    if (value === GRADIENT_PRESET_ID) {
      return { type: 'gradient', from: { hex: '#3492C4', alpha: 100 }, to: { hex: '#ffffff', alpha: 100 }, direction: 'to bottom' };
    }
    if (typeof value === 'string' && value.startsWith(CUSTOM_BG_PREFIX)) {
      const c = parseCustomBgValue(value) || { primary: '#e5004f', alpha: 100, gradient: false, secondary: '#ffffff', secondaryAlpha: 100, direction: 'to bottom' };
      return c.gradient
        ? { type: 'gradient', from: { hex: c.primary, alpha: c.alpha }, to: { hex: c.secondary, alpha: c.secondaryAlpha }, direction: c.direction }
        : { type: 'solid', color: { hex: c.primary, alpha: c.alpha } };
    }
    return { type: 'solid', color: { hex: normHex(value, '#ffffff'), alpha: 100 } };
  }

  function gradientCoords(direction, w, h) {
    switch (direction) {
      case 'to top': return [0, h, 0, 0];
      case 'to right': return [0, 0, w, 0];
      case 'to left': return [w, 0, 0, 0];
      case 'to bottom right': return [0, 0, w, h];
      case 'to top left': return [w, h, 0, 0];
      case 'to top right': return [0, h, w, 0];
      case 'to bottom left': return [w, 0, 0, h];
      default: return [0, 0, 0, h];
    }
  }

  function paintBackground(ctx, w, h, bgValue) {
    const bg = parseBackground(bgValue);
    if (bg.type === 'transparent') return;
    if (bg.type === 'solid') {
      ctx.fillStyle = rgba(bg.color.hex, bg.color.alpha);
      ctx.fillRect(0, 0, w, h);
      return;
    }
    const [x0, y0, x1, y1] = gradientCoords(bg.direction, w, h);
    const grad = ctx.createLinearGradient(x0, y0, x1, y1);
    grad.addColorStop(0, rgba(bg.from.hex, bg.from.alpha));
    grad.addColorStop(1, rgba(bg.to.hex, bg.to.alpha));
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);
  }

  /* ============================ 智能匹配引擎 ============================ */

  // 情绪分类关键词（罗马音 / 英文 / 日文 / 中文）。BanG Dream 动作名多为日文罗马音。
  const EMOTION_CATEGORIES = [
    ['happy', ['smile', 'egao', 'warai', 'oowarai', 'hukumi', 'niya', 'niko', 'happy', 'joy', 'fun', 'laugh', 'bye', 'gattsu', 'jaan', 'sing', 'wink', 'excite', 'genki', 'cheer', 'pose', '笑', '喜', '开心', '高兴', '快乐', '元气', '挥手', '欢呼', '唱歌', '眨眼', '得意', '比心', '灿烂']],
    ['sad', ['sad', 'cry', 'naki', 'kanashi', 'tear', '泣', '悲', '哭', '伤心', '难过', '流泪', '泪', '沮丧']],
    ['angry', ['angry', 'ikari', 'okor', 'rage', 'mad', '怒', '生气', '愤怒', '不满', '鼓脸']],
    ['surprised', ['surpris', 'bikkuri', 'odoro', 'shock', 'wow', '惊', '惊讶', '吃惊', '震惊', '吓']],
    ['scared', ['scared', 'fear', 'kowai', 'afraid', 'horror', 'panic', '怕', '恐惧', '害怕', '恐怖', '慌张', '不安']],
    ['embarrassed', ['shame', 'tereru', 'hazuka', 'blush', 'shy', 'embarras', '羞', '害羞', '脸红', '不好意思', '羞涩', '害羞']],
    ['serious', ['serious', 'kime', 'majime', 'determin', 'cool', 'calm', '认真', '严肃', '坚定', '冷静', '专注', '决心']],
    ['troubled', ['eeto', 'komar', 'troubl', 'worri', 'confus', '困扰', '为难', '困惑', '犹豫', '为难', '思索']],
    ['neutral', ['idle', 'normal', 'default', 'sleep', 'nod', '普通', '默认', '待机', '睡觉', '点头', '平常', '闭眼']],
  ];

  // 这些独立 token 视为中性（BanG Dream 的 nf = normal face）
  const NEUTRAL_TOKENS = ['nf', 'nnf'];

  // 语境偏好链：找不到本情绪表情时，按此顺序就近匹配次合适的情绪（rank 越小越合适）
  const CATEGORY_PREFERENCE = {
    happy: ['happy', 'neutral', 'surprised', 'embarrassed', 'serious', 'troubled', 'angry', 'sad', 'scared'],
    sad: ['sad', 'troubled', 'neutral', 'embarrassed', 'serious', 'angry', 'surprised', 'scared', 'happy'],
    angry: ['angry', 'serious', 'surprised', 'sad', 'troubled', 'neutral', 'scared', 'embarrassed', 'happy'],
    surprised: ['surprised', 'scared', 'angry', 'neutral', 'troubled', 'happy', 'sad', 'serious', 'embarrassed'],
    scared: ['scared', 'surprised', 'sad', 'troubled', 'neutral', 'angry', 'serious', 'embarrassed', 'happy'],
    embarrassed: ['embarrassed', 'happy', 'sad', 'neutral', 'serious', 'troubled', 'surprised', 'scared', 'angry'],
    serious: ['serious', 'neutral', 'troubled', 'angry', 'surprised', 'sad', 'scared', 'embarrassed', 'happy'],
    troubled: ['troubled', 'neutral', 'serious', 'sad', 'surprised', 'scared', 'angry', 'embarrassed', 'happy'],
    neutral: ['neutral', 'happy', 'serious', 'troubled', 'sad', 'surprised', 'angry', 'embarrassed', 'scared'],
  };

  const lowerName = (n) => String(n || '').toLowerCase();

  function nameTokens(name) {
    return lowerName(name)
      .split(/[^a-z0-9\u4e00-\u9fff]+/)
      .filter(Boolean)
      .map((t) => t.replace(/\d+$/, ''))
      .filter(Boolean);
  }

  function categoryOf(name) {
    const s = lowerName(name);
    if (!s) return null;
    if (nameTokens(name).some((t) => NEUTRAL_TOKENS.includes(t))) return 'neutral';
    for (const [cat, kws] of EMOTION_CATEGORIES) {
      for (const kw of kws) {
        if (s.includes(kw)) return cat;
      }
    }
    return null;
  }

  function stemNum(name) {
    const s = lowerName(name);
    const m = s.match(/^(.*?)(\d+)$/);
    if (m) return { stem: m[1], num: parseInt(m[2], 10) };
    return { stem: s, num: NaN };
  }

  // 名称匹配打分：完全同名 > 同词干(编号接近优先) > 同情绪分类 > 语境偏好分类
  function nameScore(motion, exprName) {
    if (!motion || !exprName) return 0;
    if (lowerName(motion) === lowerName(exprName)) return 1000;
    const M = stemNum(motion);
    const E = stemNum(exprName);
    const dist = Number.isFinite(M.num) && Number.isFinite(E.num) ? Math.abs(M.num - E.num) : 0;
    if (M.stem && M.stem === E.stem) return 800 - Math.min(dist, 100);
    const cm = categoryOf(motion);
    const ce = categoryOf(exprName);
    if (!cm || !ce) return 0;
    const rank = (CATEGORY_PREFERENCE[cm] || []).indexOf(ce);
    if (rank < 0) return 0;
    if (rank === 0) {
      if (cm === 'neutral') return 420 - Math.min(Number.isFinite(E.num) ? E.num : 0, 30);
      return 500 - Math.min(Number.isFinite(E.num) ? E.num : 0, 50);
    }
    return Math.max(320 - rank * 40 - Math.min(Number.isFinite(E.num) ? E.num : 0, 30), 120);
  }

  // 依据 .exp.json / .exp3.json 参数对表情内容做情绪分类（用于名称无法匹配时的兜底）
  function classifyExpressionParams(P) {
    const g = (id) => {
      const v = Number(P[id]);
      return Number.isFinite(v) ? v : 0;
    };
    const has = (id) => Object.prototype.hasOwnProperty.call(P, id);
    const tear = g('PARAM_TEAR');
    const cheek = g('PARAM_CHEEK');
    const eyeSmile = Math.max(g('PARAM_EYE_L_SMILE'), g('PARAM_EYE_R_SMILE'));
    const eyeOpenL = has('PARAM_EYE_L_OPEN') ? g('PARAM_EYE_L_OPEN') : 1;
    const eyeOpenR = has('PARAM_EYE_R_OPEN') ? g('PARAM_EYE_R_OPEN') : 1;
    const eyeOpen = (eyeOpenL + eyeOpenR) / 2;
    const mouthForm = g('PARAM_MOUTH_FORM');
    const browAngle = (g('PARAM_BROW_L_ANGLE') + g('PARAM_BROW_R_ANGLE')) / 2;
    const browY = (g('PARAM_BROW_L_Y') + g('PARAM_BROW_R_Y')) / 2;
    if (tear >= 0.3) return 'sad';
    if (eyeOpen >= 1.2 && mouthForm <= 0.2) return 'surprised';
    if (cheek >= 0.5 && mouthForm <= 0) return 'embarrassed';
    if (eyeSmile >= 0.3) return 'happy';
    if (mouthForm >= 0.75) return 'happy';
    if (cheek >= 0.5) return 'embarrassed';
    if (browAngle <= -0.4 && mouthForm <= -0.3) return 'angry';
    if (mouthForm <= -0.5) return 'sad';
    if (browAngle <= -0.35 || browY <= -0.5) return 'serious';
    return 'neutral';
  }

  async function fetchJsonSafe(url) {
    try {
      const r = await fetch(url, { credentials: 'omit' });
      if (!r.ok) return null;
      return await r.json();
    } catch {
      return null;
    }
  }

  function expressionFileCandidates(exprFile, modelId) {
    if (!exprFile) return [];
    if (/^(https?:|blob:|data:)/i.test(exprFile)) return [exprFile];
    const enc = encodeURIComponent(modelId || '');
    return ['/api/chara/', '/api/charaon/', '/api/charam/'].map(
      (base) => new URL(exprFile, location.origin + base + enc + '/').href
    );
  }

  const exprCatCache = new Map();
  const baseHit = new Map(); // modelId -> 命中的候选下标，避免每个表情都先撞一次 404

  async function expressionCategory(expr, modelId) {
    const file = expr.file || expr.File || '';
    const key = `${modelId}::${expr.name}::${file}`;
    if (exprCatCache.has(key)) return exprCatCache.get(key);
    let cat = null;
    const cands = expressionFileCandidates(file, modelId);
    const hint = baseHit.get(modelId) || 0;
    const order = hint > 0 ? [cands[hint], ...cands.filter((_, i) => i !== hint)] : cands;
    for (const url of order) {
      const j = await fetchJsonSafe(url);
      if (!j) continue;
      baseHit.set(modelId, cands.indexOf(url));
      const params = {};
      const list = Array.isArray(j.params) ? j.params : Array.isArray(j.Parameters) ? j.Parameters : [];
      list.forEach((p) => {
        const id = p.id || p.Id || p.name;
        const val = p.val !== undefined ? p.val : p.Value !== undefined ? p.Value : p.value;
        if (id !== undefined) params[id] = val;
      });
      cat = classifyExpressionParams(params);
      break;
    }
    exprCatCache.set(key, cat);
    return cat;
  }

  // 打分矩阵：为每个 (动作, 表情) 计算名称分与表情内容语境分，取较高者
  async function buildScoreMatrix(motionKeys, expressions, modelId, onProgress) {
    // 并发预取全部表情分类（首次运行同时下载 .exp.json，避免逐个串行等待）
    const catOf = new Map();
    await Promise.all(expressions.map(async (e) => catOf.set(e.name, await expressionCategory(e, modelId))));
    const scoreOf = new Map();
    for (let i = 0; i < motionKeys.length; i++) {
      const mk = motionKeys[i];
      const cm = categoryOf(mk) || 'neutral';
      const pref = CATEGORY_PREFERENCE[cm] || CATEGORY_PREFERENCE.neutral;
      const row = new Map();
      for (const e of expressions) {
        const ns = nameScore(mk, e.name);
        let cs = 0;
        const ecat = catOf.get(e.name);
        if (ecat) {
          const rank = pref.indexOf(ecat);
          if (rank >= 0) cs = 240 - rank * 25 + ns / 1000;
        }
        const score = Math.max(ns, cs);
        const via = ns >= 300 && ns >= cs ? '名称匹配' : cs > 0 ? '表情内容分析' : '';
        row.set(e.name, { expr: e, score, via });
      }
      scoreOf.set(mk, row);
      if (onProgress) onProgress(i + 1, motionKeys.length);
    }
    return scoreOf;
  }

  // 同一姿势左/中/右版本的分组键：去掉 _left/_right 后缀，保留词干+编号
  // 如 nf_left01 / nf_right01 / nf01 → 同组 "nf01"
  function motionGroupKey(name) {
    const s = lowerName(name);
    const m = s.match(/^(.*?)(\d+)?$/);
    const stem = (m ? m[1] : s).replace(/_?(?:left|right)$/i, '').replace(/_+$/, '');
    return stem + (m && m[2] ? m[2] : '');
  }

  // 全局约束分配：① 左/中/右同组动作尽量落在同一表情大类（编号可不同）；
  // ② 每个表情最多使用 cap 次；③ 表情列表全覆盖（未用表情由冗余成员以最小语境损失改派）
  function assignWithConstraints(motionKeys, expressions, scoreOf, exprCats, cap = 3) {
    const groups = new Map();
    for (const mk of motionKeys) {
      const k = motionGroupKey(mk);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(mk);
    }
    const units = Array.from(groups.entries()).map(([key, members]) => {
      const cat = categoryOf(members[0]) || 'neutral';
      return { key, members, cat };
    });

    const usage = new Map(); // 表情名 -> 实际使用帧数
    const assign = new Map(); // 动作名 -> {expr, score, via}
    const sc = (mk, eName) => (scoreOf.get(mk).get(eName) || { score: 0 }).score;
    // 表情数量不足时按比例放宽复用上限，确保容量足够让每个动作都分到表情
    const effCap = Math.max(cap, Math.ceil(motionKeys.length / Math.max(1, expressions.length)));

    // 组的表情大类顺序：本组大类最前，其余按语境偏好链
    const catOrder = (u) => {
      const base = CATEGORY_PREFERENCE[u.cat] || CATEGORY_PREFERENCE.neutral;
      const seen = new Set();
      const order = [];
      for (const c of [u.cat, ...base]) if (!seen.has(c)) { seen.add(c); order.push(c); }
      return order;
    };

    const freeUnit = (u) => {
      for (const mk of u.members) {
        const a = assign.get(mk);
        if (!a) continue;
        const n = usage.get(a.expr.name) - 1;
        if (n > 0) usage.set(a.expr.name, n); else usage.delete(a.expr.name);
        assign.delete(mk);
      }
    };

    // 安置一个组：成员按大类顺序各取一个不同编号的表情，受容量限制；block 为禁选表情名
    const placeUnit = (u, block) => {
      const order = catOrder(u);
      const rank = (cat) => { const i = order.indexOf(cat); return i < 0 ? 99 : i; };
      const placed = [];
      let count = 0;
      for (const mk of u.members) {
        const cands = expressions
          .map((e) => ({ e, s: sc(mk, e.name), cat: exprCats.get(e.name) || 'neutral' }))
          .filter((x) => x.s > 0 && !placed.includes(x.e.name) && !(block && block.has(x.e.name)) && (usage.get(x.e.name) || 0) < effCap)
          .sort((a, b) => rank(a.cat) - rank(b.cat) || b.s - a.s);
        if (!cands.length) continue;
        const pick = cands[0];
        assign.set(mk, { expr: pick.e, score: pick.s, via: (scoreOf.get(mk).get(pick.e.name) || {}).via || '' });
        usage.set(pick.e.name, (usage.get(pick.e.name) || 0) + 1);
        placed.push(pick.e.name);
        count++;
      }
      return count;
    };

    // 1) 初始安置：按各组最佳分从高到低，确保强同名匹配先占坑，弱匹配不会提前挤满
    const bestOf = (u) => {
      let m = 0;
      for (const mk of u.members) for (const e of expressions) m = Math.max(m, sc(mk, e.name));
      return m;
    };
    [...units].sort((a, b) => bestOf(b) - bestOf(a)).forEach((u) => placeUnit(u));

    // 2) 容量约束：腾挪占用超限表情的组（禁选仍超限的表情，防止振荡回位）
    const avgAssigned = (u) => {
      let s = 0;
      let n = 0;
      for (const mk of u.members) {
        const a = assign.get(mk);
        if (a) { s += a.score; n++; }
      }
      return n ? s / n : 0;
    };
    const stuck = new Set();
    for (let guard = 0; guard < 500; guard++) {
      const overExpr = new Set();
      for (const [name, n] of usage) if (n > effCap) overExpr.add(name);
      if (!overExpr.size) break;
      const over = units.filter((u) => !stuck.has(u.key) && u.members.some((mk) => { const a = assign.get(mk); return a && overExpr.has(a.expr.name); }));
      if (!over.length) break;
      over.sort((a, b) => avgAssigned(a) - avgAssigned(b));
      let moved = false;
      for (const u of over) {
        freeUnit(u);
        if (placeUnit(u, overExpr) > 0) { moved = true; break; }
        placeUnit(u); // 无处可去：原样放回并标记，不再反复腾挪
        stuck.add(u.key);
      }
      if (!moved) break;
    }

    // 3) 覆盖约束：未使用的表情（最难匹配优先）由单个成员改派，优先动独员组以少破坏大类一致性
    for (let pass = 0; pass < 3; pass++) {
      const unused = expressions.filter((e) => !usage.has(e.name));
      if (!unused.length) break;
      unused.sort((a, b) => {
        const max = (x) => Math.max(0, ...motionKeys.map((mk) => sc(mk, x.name)));
        return max(a) - max(b);
      });
      let changed = false;
      for (const e of unused) {
        if (usage.has(e.name)) continue;
        const cands = [];
        for (const u of units) {
          for (const mk of u.members) {
            const cur = assign.get(mk);
            if (!cur) continue;
            if (usage.get(cur.expr.name) - 1 < 1) continue; // 腾出后原表情仍需有人用
            // 同组唯一：组内其他成员已使用 e 时不能再把本成员改派到 e，保证角度间表情相似但不重复
            if (u.members.some((o) => o !== mk && assign.get(o) && assign.get(o).expr.name === e.name)) continue;
            const s = sc(mk, e.name);
            if (s <= 0) continue;
            cands.push({ u, mk, cur, s, loss: cur.score - s, single: u.members.length === 1, protect: cur.score >= 700 });
          }
        }
        if (!cands.length) continue;
        // 强同名匹配（≥700）最后才被动；其次独员组、损失小者
        cands.sort((a, b) => Number(a.protect) - Number(b.protect) || Number(b.single) - Number(a.single) || a.loss - b.loss);
        const pick = cands[0];
        const n = usage.get(pick.cur.expr.name) - 1;
        if (n > 0) usage.set(pick.cur.expr.name, n); else usage.delete(pick.cur.expr.name);
        assign.set(pick.mk, { expr: e, score: pick.s, via: '覆盖分配' });
        usage.set(e.name, (usage.get(e.name) || 0) + 1);
        changed = true;
      }
      if (!changed) break;
    }

    // 4) 兜底：仍未分配的动作强制取最高分（同分取使用最少）的表情，绝不出现“无表情可用”
    for (const mk of motionKeys) {
      if (assign.has(mk)) continue;
      const row = scoreOf.get(mk);
      let best = null;
      for (const e of expressions) {
        const item = (row && row.get(e.name)) || { score: 0, via: '' };
        const used = usage.get(e.name) || 0;
        if (!best || item.score > best.score || (item.score === best.score && used < best.used)) {
          best = { expr: e, score: item.score, via: item.via, used };
        }
      }
      if (best) {
        assign.set(mk, { expr: best.expr, score: best.score, via: best.via || '兜底分配' });
        usage.set(best.expr.name, (usage.get(best.expr.name) || 0) + 1);
      }
    }

    return assign;
  }

  /* == engine end == */

  /* ===================== React Fiber 状态读取 ===================== */

  function fiberOf(el) {
    if (!el) return null;
    const key = Object.keys(el).find((k) => k.startsWith('__reactFiber$'));
    return key ? el[key] : null;
  }

  function findViewerCanvas() {
    return (
      document.querySelector('canvas.cursor-grab') ||
      Array.from(document.querySelectorAll('canvas')).find((c) => c.width === 400 && c.height === 400) ||
      null
    );
  }

  // 站点预览画布若不是正方形（被容器 CSS 拉伸），强制恢复正方形显示。
  // 原网页已修正（宽高差 ≤2px）时不做任何处理。
  function ensureSquareViewer() {
    const cv = findViewerCanvas();
    if (!cv) return;
    const r = cv.getBoundingClientRect();
    if (r.width < 40 || r.height < 40) return;
    if (Math.abs(r.width - r.height) <= 2) return;
    const size = Math.floor(Math.min(r.width, r.height));
    if (size < 40) return;
    cv.style.width = `${size}px`;
    cv.style.height = `${size}px`;
    cv.style.maxWidth = '100%';
    cv.style.maxHeight = '100%';
    cv.style.aspectRatio = '1 / 1';
    cv.style.margin = '0 auto';
    cv.style.display = 'block';
  }

  // 从 canvas 出发找到查看器命令式句柄（internalPlayMotion / waitUntilStable / ...）
  function findViewerHandle(fiber) {
    let f = fiber;
    let depth = 0;
    while (f && depth++ < 80) {
      const inst = f.ref && f.ref.current;
      if (inst && typeof inst.internalPlayMotion === 'function' && typeof inst.waitUntilStable === 'function') {
        return { handle: inst, refObj: f.ref };
      }
      f = f.return;
    }
    return null;
  }

  function fiberRoot(fiber) {
    let f = fiber;
    while (f && f.return) f = f.return;
    return f;
  }

  // 深度优先搜索持有 modelData + canvasRef 的组件（导出面板组件），读取其 props 与内部状态
  function findExportComponent(root, refObj) {
    const stack = [root.child];
    let guard = 0;
    while (stack.length && guard++ < 20000) {
      const f = stack.pop();
      if (!f) continue;
      const p = f.memoizedProps;
      if (p && p.modelData && p.canvasRef && (!refObj || p.canvasRef === refObj)) {
        return f;
      }
      if (f.child) stack.push(f.child);
      if (f.sibling) stack.push(f.sibling);
    }
    return null;
  }

  function readPageState() {
    const canvas = findViewerCanvas();
    if (!canvas) return null;
    const fiber = fiberOf(canvas);
    if (!fiber) return null;
    const found = findViewerHandle(fiber);
    if (!found) return null;
    const { handle, refObj } = found;
    const comp = findExportComponent(fiberRoot(fiber), refObj);
    if (!comp) return null;
    const props = comp.memoizedProps || {};

    // 读取导出组件内部状态：第 1 个 useState = 输出尺寸，第 2 个 = 自定义文件名
    let imageSize = '400';
    let customName = '';
    let hook = comp.memoizedState;
    if (hook && typeof hook.memoizedState === 'string' && /^\d{2,4}$/.test(hook.memoizedState)) {
      imageSize = hook.memoizedState;
    }
    if (hook && hook.next && typeof hook.next.memoizedState === 'string') {
      customName = hook.next.memoizedState;
    }

    const modelData = props.modelData || {};
    return {
      handle,
      modelData,
      motions: modelData.motions || null,
      expressions: Array.isArray(modelData.expressions) ? modelData.expressions : [],
      selectedModel: props.selectedModel || '',
      backgroundColor: props.backgroundColor || 'transparent',
      onReload: typeof props.onReload === 'function' ? props.onReload : null,
      imageSize,
      customName,
    };
  }

  /* ============================ 截图导出 ============================ */

  // 测量人物整体轮廓外接框 + 头部度量（扫描 360px，返回源画布像素坐标）。
  // 取景硬约束（最高优先级）：帽子/发饰允许超出上画框，真实发顶必须完整保留。
  // 顶部锚点一律取「可见头发的最上一行」，帽顶不参与身高与截取比例——
  // 大帽子若从帽顶起算，帽子的高度会吃掉比例，身体就会被挤出画面。
  //   1) 从轮廓顶部向下找第一段连续肤色行 → 脸框（脖子/胸口通常有衣领间隔）；
  //   2) 在下半张脸两侧采样非肤色主色（发色），按色距生成头发掩膜；
  //      帽子/绒边/同色衣与发色差异大，会被色距排除；
  //   3) 头发掩膜最上行 = 发顶；掩膜不可信时回退轮廓顶（宁可多留，不裁头发）；
  //   4) 头高 = 发顶→下巴；肩线 = 下巴下方 0.42 头高；胸像 = 肩线下方 0.55 头高；
  //   5) 身高 = 发顶→脚底，比例只按真实身高计算。
  let measureCanvas = null;
  function measureHeadRect(view) {
    const sw = 360;
    if (!measureCanvas) {
      measureCanvas = document.createElement('canvas');
      measureCanvas.width = sw;
      measureCanvas.height = sw;
    }
    const c = measureCanvas;
    const g = c.getContext('2d', { willReadFrequently: true });
    if (!g) return null;
    g.clearRect(0, 0, sw, sw);
    g.drawImage(view, 0, 0, view.width, view.height, 0, 0, sw, sw);
    let d;
    try {
      d = g.getImageData(0, 0, sw, sw).data;
    } catch {
      return null;
    }
    let minX = sw;
    let maxX = -1;
    let minY = sw;
    let maxY = -1;
    const rowL = new Int16Array(sw).fill(sw);
    const rowR = new Int16Array(sw).fill(-1);
    for (let y = 0; y < sw; y++) {
      const base = y * sw;
      for (let x = 0; x < sw; x++) {
        if (d[(base + x) * 4 + 3] > 16) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
          if (x < rowL[y]) rowL[y] = x;
          if (x > rowR[y]) rowR[y] = x;
        }
      }
    }
    if (maxX < 0) return null;
    const kx = view.width / sw;
    const ky = view.height / sw;
    const bh = maxY - minY + 1;
    const rowWidth = (y) => (rowR[y] >= 0 ? rowR[y] - rowL[y] + 1 : 0);
    // Live2D 皮肤为高明度暖色（含阴影）；只用于找脸，不用于假设发色。
    const isSkin = (r, gg, b) => r >= 170 && r - gg >= 12 && gg - b >= 2 && b >= 70 && r - b <= 135;

    // ---- 1) 脸框：从顶部向下第一段「有足够宽度」的连续肤色行 ----
    // 帽檐/阴影只有 1~2px 肤色，用最小脸宽起段即可跳过；脸下半部的腮红/阴影
    // 可能让单行肤色像素变少，因此起段后允许 2 行以内断续。
    let fTop = -1;
    let fBot = -1;
    let fL = sw;
    let fR = -1;
    const faceScanEnd = Math.min(maxY, minY + Math.round(bh * 0.7));
    const skinCnt = new Int16Array(sw);
    const skinL = new Int16Array(sw).fill(-1);
    const skinR = new Int16Array(sw).fill(-1);
    const bboxW = maxX - minX + 1;
    const bboxCx0 = (minX + maxX) / 2;
    const halfWin = Math.max(4, Math.round(bboxW * 0.42));
    const winL = Math.max(minX, Math.floor(bboxCx0 - halfWin));
    const winR = Math.min(maxX, Math.ceil(bboxCx0 + halfWin));
    const minFaceW = Math.max(4, Math.round(bh * 0.03));
    // 每行同时记录「全部肤色像素的左右边界」与「最长连续肤色段」：
    // 脸宽用左边界→右边界（眼睛会把一行肤色分成两段，只取最长段会只剩半张脸）；
    // 启段/断点用最长连续段，避免远处零散肤色（抬手/袖口）把脸框撑大。
    let runStart = -1;
    let lastSkin = -1;
    let gap = 0;
    for (let y = minY; y <= faceScanEnd; y++) {
      let allL = -1;
      let allR = -1;
      let bestW = 0;
      let curL = -1;
      const base = y * sw;
      for (let x = winL; x <= winR; x++) {
        const i = (base + x) * 4;
        if (d[i + 3] > 16 && isSkin(d[i], d[i + 1], d[i + 2])) {
          if (allL < 0) allL = x;
          allR = x;
          if (curL < 0) curL = x;
        } else if (curL >= 0) {
          bestW = Math.max(bestW, x - curL);
          curL = -1;
        }
      }
      if (curL >= 0) bestW = Math.max(bestW, winR + 1 - curL);
      if (allL >= 0) {
        skinCnt[y] = bestW;
        skinL[y] = allL;
        skinR[y] = allR;
      }
      if (bestW >= 2) {
        if (runStart < 0) {
          if (bestW < minFaceW) continue; // 帽檐/阴影的零散肤色不启段
          runStart = y;
        }
        lastSkin = y;
        gap = 0;
      } else if (runStart >= 0) {
        gap++;
        if (gap > 2) break;
      }
    }
    if (runStart >= 0 && lastSkin - runStart >= 3) {
      // 脸高上限 35% 身高：防止低领/露肩角色把胸口肤色并进脸框
      const faceHMax = Math.max(6, Math.round(bh * 0.35));
      let chin = Math.min(lastSkin, runStart + faceHMax);
      // 脸宽只用上半张脸（额头→眼睛）估计：下巴附近可能被抬手、衣领、颈饰干扰
      const upperEnd = Math.min(chin, runStart + Math.max(2, Math.round((chin - runStart) * 0.55)));
      const ls = [];
      const rs = [];
      for (let y = runStart; y <= upperEnd; y++) {
        if (skinR[y] >= 0) {
          ls.push(skinL[y]);
          rs.push(skinR[y]);
        }
      }
      if (ls.length < 4) {
        ls.length = 0;
        rs.length = 0;
        for (let y = runStart; y <= chin; y++) {
          if (skinR[y] >= 0) {
            ls.push(skinL[y]);
            rs.push(skinR[y]);
          }
        }
      }
      if (ls.length >= 4) {
        ls.sort((a, b) => a - b);
        rs.sort((a, b) => a - b);
        const medL = ls[Math.floor(ls.length / 2)];
        const medR = rs[Math.floor(rs.length / 2)];
        // 脸高不可能超过脸宽太多。抬手/露肩时手或胸口肤色可能和脸连成一段，
        // 把下巴一路拉到胸腹（实测会得到 50%+ 的头像比例），这里按脸宽封顶。
        const fw = Math.max(1, medR - medL + 1);
        chin = Math.min(chin, runStart + Math.max(4, Math.round(fw * 1.7)));
        fTop = runStart;
        fBot = chin;
        fL = medL;
        fR = medR;
      }
    }
    if (fBot <= fTop || fR <= fL) {
      fTop = -1;
      fBot = -1;
    }

    // ---- 2) 发色：下半张脸左右两侧的非肤色主色（两侧颜色一致才算可信） ----
    let hairColor = null;
    if (fBot > fTop) {
      const fh = fBot - fTop;
      const fw = fR - fL;
      // 发色采样：脸侧带（主）+ 脸上方刘海带（辅）。
      // 帽子只会出现在脸的上方/外圈，发丝则必然贴着两颊与太阳穴向下延伸；
      // 因此「脸侧覆盖行数」是区分头发与帽子的决定性判据——
      // 帽色哪怕像素再多、刘海带里全是帽檐，也不能被当成发色。
      // 左右两侧分别计数：抬手时的白色袖口/单侧飘带只覆盖一侧，
      // 双侧都出现的颜色才可能是头发，避免白色配饰抢走主色。
      const pad = Math.max(3, Math.min(Math.round(fw * 0.4), Math.max(4, Math.round(bh * 0.03))));
      const crownY0 = Math.max(minY, fTop - Math.round(fh * 0.5));
      const crownY1 = Math.min(maxY, fTop + 1);
      // 侧带取脸上 3/4（避开下巴处的衣领），并向上多带 0.15 脸高覆盖太阳穴发丝
      const sideY0 = Math.max(minY, fTop - Math.round(fh * 0.15));
      const sideY1 = Math.min(maxY, fBot - Math.round(fh * 0.25));
      const hist = new Map();
      const addPx = (x, y, wgt, side) => {
        const i = (y * sw + x) * 4;
        if (d[i + 3] <= 16) return;
        if (isSkin(d[i], d[i + 1], d[i + 2])) return;
        const key = ((d[i] >> 4) << 8) | ((d[i + 1] >> 4) << 4) | (d[i + 2] >> 4);
        const cur = hist.get(key);
        if (cur) {
          cur.n += wgt;
          if (cur.last !== y) {
            cur.rows += wgt;
            cur.last = y;
          }
          if (side && cur.lastSide !== y) {
            cur.sideRows += wgt;
            if (side < 0) cur.sideL += wgt;
            else cur.sideR += wgt;
            cur.lastSide = y;
          }
        } else {
          hist.set(key, {
            n: wgt,
            rows: wgt,
            last: y,
            sideRows: side ? wgt : 0,
            sideL: side < 0 ? wgt : 0,
            sideR: side > 0 ? wgt : 0,
            lastSide: side ? y : -1,
            r: d[i],
            g: d[i + 1],
            b: d[i + 2],
          });
        }
      };
      const cxa = Math.max(minX, Math.round(fL + fw * 0.12));
      const cxb = Math.min(maxX, Math.round(fR - fw * 0.12));
      for (let y = crownY0; y <= crownY1; y++) {
        for (let x = cxa; x <= cxb; x++) addPx(x, y, 1, 0);
      }
      for (let y = sideY0; y <= sideY1; y++) {
        for (let x = Math.max(minX, fL - pad); x <= Math.max(minX, fL - 2); x++) addPx(x, y, 1, -1);
        for (let x = Math.min(maxX, fR + 2); x <= Math.min(maxX, fR + pad); x++) addPx(x, y, 1, 1);
      }
      // 发色有明暗渐层，会碎成多个 4bit 色桶；先按色距合并成簇，再按
      // 「双侧脸侧覆盖（决定性）+ 总覆盖行数 + 像素数」选主色。
      const entries = Array.from(hist.values()).sort((a, b) => b.n - a.n);
      const clusters = [];
      for (const e of entries) {
        let hit = null;
        let hitD = Infinity;
        for (const c of clusters) {
          const dr = c.r - e.r;
          const dg = c.g - e.g;
          const db = c.b - e.b;
          const d2 = dr * dr + dg * dg + db * db;
          if (d2 < hitD) {
            hitD = d2;
            hit = c;
          }
        }
        if (hit && hitD <= 60 * 60) {
          const tot = hit.n + e.n;
          hit.r = (hit.r * hit.n + e.r * e.n) / tot;
          hit.g = (hit.g * hit.n + e.g * e.n) / tot;
          hit.b = (hit.b * hit.n + e.b * e.n) / tot;
          hit.n = tot;
          hit.rows += e.rows;
          hit.sideRows += e.sideRows;
          hit.sideL += e.sideL;
          hit.sideR += e.sideR;
        } else {
          clusters.push({
            r: e.r,
            g: e.g,
            b: e.b,
            n: e.n,
            rows: e.rows,
            sideRows: e.sideRows,
            sideL: e.sideL,
            sideR: e.sideR,
          });
        }
      }
      const hairScore = (c) => Math.min(c.sideL, c.sideR) * 8 + (c.sideL + c.sideR) + c.rows * 0.5 + c.n / 80;
      clusters.sort((a, b) => hairScore(b) - hairScore(a));
      if (clusters.length && clusters[0].n >= 8 && (Math.min(clusters[0].sideL, clusters[0].sideR) >= 2 || clusters[0].rows >= 6)) {
        hairColor = [clusters[0].r, clusters[0].g, clusters[0].b];
      }
    }

    // 色相/饱和度：彩色头发用它排除同明度的白色珠链、花朵与异色飘带
    const rgbHue = (r, g, b) => {
      const mx = Math.max(r, g, b);
      const mn = Math.min(r, g, b);
      const d = mx - mn;
      if (d <= 0) return 0;
      let h;
      if (mx === r) h = ((g - b) / d) % 6;
      else if (mx === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h *= 60;
      return h < 0 ? h + 360 : h;
    };
    const hueDist = (a, b) => {
      let d = Math.abs(a - b) % 360;
      if (d > 180) d = 360 - d;
      return d;
    };

    // ---- 3) 头发掩膜：与发色相近、非肤色；最上行即真实发顶 ----
    let hairTop = -1;
    let hairTrusted = false;
    let hairDbg = null;
    const hairSpan = new Int16Array(sw);
    const hairRun = new Int16Array(sw);
    const hairL = new Int16Array(sw).fill(-1);
    const hairR = new Int16Array(sw).fill(-1);
    if (hairColor && fBot > fTop) {
      const [hr, hg, hb] = hairColor;
      // 色距阈值不能太宽：浅色头发的主色与紫色飘带/花饰在 RGB 上的欧氏距离
      // 可能只有 ~80（绿通道差异被其余通道抵消），会把帽子饰品当成头发。
      // 68 能排除绝大多数异色饰品，同时保留头发的明暗渐层。
      const thr2 = 68 * 68;
      // 彩色头发（饱和度足够）再叠加色相判据：白色珠链/花朵虽然明度接近浅发，
      // 但色相完全不同；纯白/灰发（低饱和）跳过色相判据，避免误伤。
      const hairMx = Math.max(hr, hg, hb);
      const hairSat = hairMx > 0 ? (hairMx - Math.min(hr, hg, hb)) / hairMx : 0;
      const useHue = hairSat >= 0.08;
      const neutralHair = hairSat < 0.08;
      const hairHue = rgbHue(hr, hg, hb);
      const hairY = 0.299 * hr + 0.587 * hg + 0.114 * hb;
      // 每行记录两个量：
      //   hairSpan = 最左→最右的覆盖宽度（含左右两侧发束，供头宽/侧发判据）；
      //   hairRun  = 最长连续段宽度（过滤帽檐高光/描边等孤立点，供发顶判定）。
      for (let y = minY; y <= fBot; y++) {
        const base = y * sw;
        let minL = -1;
        let maxR = -1;
        let bestW = 0;
        let curL = -1;
        for (let x = minX; x <= maxX; x++) {
          const i = (base + x) * 4;
          let hit = false;
          if (d[i + 3] > 16 && !isSkin(d[i], d[i + 1], d[i + 2])) {
            const dr = d[i] - hr;
            const dg = d[i + 1] - hg;
            const db = d[i + 2] - hb;
            if (dr * dr + dg * dg + db * db <= thr2) {
              if (!useHue) {
                hit = true;
              } else {
                const pr = d[i];
                const pg = d[i + 1];
                const pb = d[i + 2];
                const pmx = Math.max(pr, pg, pb);
                const psat = pmx > 0 ? (pmx - Math.min(pr, pg, pb)) / pmx : 0;
                hit = psat >= 0.06 && hueDist(rgbHue(pr, pg, pb), hairHue) <= 40;
              }
            } else if (neutralHair) {
              // 银白/浅灰发的主色取自阴影发丝，头顶高光会亮出 60~80 级；
              // 对低饱和发色额外按亮度容差纳入中性高光，避免把头顶发丝截掉。
              const pr = d[i];
              const pg = d[i + 1];
              const pb = d[i + 2];
              const pmx = Math.max(pr, pg, pb);
              const psat = pmx > 0 ? (pmx - Math.min(pr, pg, pb)) / pmx : 0;
              if (psat <= 0.15) {
                const py = 0.299 * pr + 0.587 * pg + 0.114 * pb;
                if (py >= hairY * 0.55 && py <= hairY * 1.35) hit = true;
              }
            } else if (useHue) {
              // 彩色发的浅色高光（如浅亚麻发顶）与主色欧氏距离可达 80~110；
              // 按「同色相 + 有饱和 + 更亮」的窄带纳入。白色珠链/花朵饱和度低、
              // 异色飘带色相差大，都不会因此被误当成头发。
              const pr = d[i];
              const pg = d[i + 1];
              const pb = d[i + 2];
              const pmx = Math.max(pr, pg, pb);
              const psat = pmx > 0 ? (pmx - Math.min(pr, pg, pb)) / pmx : 0;
              const py = 0.299 * pr + 0.587 * pg + 0.114 * pb;
              if (
                dr * dr + dg * dg + db * db <= 110 * 110 &&
                psat >= 0.04 &&
                hueDist(rgbHue(pr, pg, pb), hairHue) <= 25 &&
                py >= hairY * 0.85 &&
                py <= hairY * 1.6
              ) hit = true;
            }
          }
          if (hit) {
            if (minL < 0) minL = x;
            maxR = x;
            if (curL < 0) curL = x;
          } else if (curL >= 0) {
            bestW = Math.max(bestW, x - curL);
            curL = -1;
          }
        }
        if (curL >= 0) bestW = Math.max(bestW, maxX + 1 - curL);
        if (minL >= 0) {
          hairL[y] = minL;
          hairR[y] = maxR;
          hairSpan[y] = maxR - minL + 1;
          hairRun[y] = bestW;
        }
      }
      const faceW2 = Math.max(1, fR - fL + 1);
      const faceH2 = Math.max(1, fBot - fTop);
      const minHairW = Math.max(3, Math.round(faceW2 * 0.06));
      // 顶行必须能向下接上真正的发团（12% 脸高内出现足够宽的掩膜），
      // 过滤帽檐高光、抗锯齿产生的孤立浅色点；呆毛等细发丝仍会被保留。
      for (let y = minY; y <= fBot - 2; y++) {
        if (hairRun[y] < minHairW || hairRun[y + 1] < minHairW) continue;
        const chkEnd = Math.min(fBot - 1, y + Math.max(2, Math.round(faceH2 * 0.12)));
        let mass = false;
        for (let yy = y; yy <= chkEnd; yy++) {
          if (hairSpan[yy] >= Math.max(4, Math.round(faceW2 * 0.25))) {
            mass = true;
            break;
          }
        }
        if (mass) {
          hairTop = y;
          break;
        }
      }
      // 可信判据：发色掩膜必须出现在脸的上方并贴住额头（刘海），
      // 或沿脸两侧同时连续向下延伸（侧发）；帽子/单侧配饰不会同时满足这两点。
      if (hairTop >= 0 && hairTop < fTop) {
        let touch = 0;
        for (let y = Math.max(minY, fTop - 4); y <= fTop; y++) {
          if (hairL[y] >= 0 && hairR[y] >= 0) {
            const overlap = Math.min(hairR[y], fR) - Math.max(hairL[y], fL) + 1;
            if (overlap >= faceW2 * 0.3) touch++;
          }
        }
        let sideL = 0;
        let sideR = 0;
        let rows = 0;
        for (let y = fTop + 1; y < fBot; y++) {
          rows++;
          if (hairL[y] >= 0 && hairL[y] <= fL - 1) sideL++;
          if (hairR[y] >= 0 && hairR[y] >= fR + 1) sideR++;
        }
        hairTrusted = touch >= 2 || (rows > 0 && sideL / rows >= 0.25 && sideR / rows >= 0.25);
        hairDbg = { touch, sideL, sideR, rows, topRun: hairTop >= 0 ? hairRun[hairTop] : 0 };
      }
    }
    // 顶部锚点只取真实发顶；不可信时按脸框估计发顶（刘海通常高出眼睛约
    // 0.6 脸高），并把「掩膜顶」限制在估计值以下——既不会因为帽子颜色混入
    // 而锚到帽顶，也不会像旧逻辑那样直接回退轮廓顶，把整顶帽子留在画框内。
    const estHairTop = fBot > fTop ? fTop - Math.round((fBot - fTop) * 0.6) : minY;
    let topSample = minY;
    if (hairTrusted && hairTop >= 0) topSample = hairTop;
    else if (fBot > fTop) {
      // 不可信时掩膜顶只有落在脸的上方（可能是帽色混入）才取「估计值与掩膜顶
      // 的较低者」；若掩膜在脸上方一无所获（hairTop >= fTop，例如头顶高光超出
      // 色距范围，实测 004 长崎爽世 004_casual_winter_01），绝不能锚到脸下方的
      // 侧发上，否则会把上半个头发连同额头一起截掉。
      const anchor = hairTop >= 0 && hairTop < fTop ? Math.max(estHairTop, hairTop) : estHairTop;
      topSample = Math.max(minY, anchor);
    }
    const personH = Math.max(1, maxY - topSample + 1);
    const topRow = Math.max(minY, topSample - Math.max(1, Math.round(personH * 0.01)));

    // ---- 4) 肩线 / 构图分界（头像=肩膀以上、胸像=胸腹交界以上、半身像=臀部以上）----
    // 全部按轮廓宽度定位，不依赖肤色（金发/棕发会被肤色判定误吞，导致下巴跑到胸口），
    // 也不受帽子影响：颈部是头宽下方最明显的收窄行，肩线是随后宽度回升的行。
    const rowW = (y) => (y >= 0 && y < sw && rowR[y] >= 0 ? rowR[y] - rowL[y] + 1 : 0);
    // 头部最宽行只在头顶 20% 身高内找：肩/胸/裙摆比头宽，不能参与
    let headMaxW = 0;
    let headMaxRow = topRow;
    const headScanEnd = Math.min(maxY, topRow + Math.round(personH * 0.2));
    for (let y = topRow; y <= headScanEnd; y++) {
      const w = rowW(y);
      if (w > headMaxW) {
        headMaxW = w;
        headMaxRow = y;
      }
    }
    // 颈部 = 头宽下方 16% 身高内的最窄行（收窄到 92% 头宽以内才算数）
    let neckRow = -1;
    let neckW = Infinity;
    const neckScanEnd = Math.min(maxY, headMaxRow + Math.round(personH * 0.16));
    for (let y = headMaxRow + 1; y <= neckScanEnd; y++) {
      const w = rowW(y);
      if (w > 0 && w < neckW) {
        neckW = w;
        neckRow = y;
      }
    }
    let shoulderRow = -1;
    if (neckRow > 0 && neckW <= headMaxW * 0.92) {
      // 肩线 = 颈部下方宽度回升到颈部 1.12 倍的第一行
      const shoulderScanEnd = Math.min(maxY, neckRow + Math.round(personH * 0.12));
      for (let y = neckRow + 1; y <= shoulderScanEnd; y++) {
        const w = rowW(y);
        if (w >= neckW * 1.12) {
          shoulderRow = y;
          break;
        }
      }
    }
    if (shoulderRow < 0 || !(neckW <= headMaxW * 0.92)) {
      // 头发/高领把颈部挡住时，用脸框下巴 + 3% 身高兜底（仍是肩膀位置）
      const chinS = fBot > topRow ? fBot : topRow + Math.round(personH * 0.2);
      shoulderRow = Math.min(maxY, chinS + Math.round(personH * 0.03));
    }
    // 肩线→脚底这一段的比例取自人体/二次元通用解剖位置：
    // 胸腹交界（胸下缘）≈ 22%、臀部（胯线）≈ 44%
    const torsoHS = Math.max(1, maxY - shoulderRow);
    const avatarBottom = Math.min(maxY, shoulderRow + Math.round(torsoHS * 0.05));
    const halfBottom = Math.min(maxY, shoulderRow + Math.round(torsoHS * 0.22));
    const hipBottom = Math.min(maxY, shoulderRow + Math.round(torsoHS * 0.44));
    let avatarPct = clamp(((avatarBottom - topRow) / personH) * 100, 16, 40);
    // GBP 胸像以实测胸下缘为基准，再按用户反馈把比例略微上提（画面里人物稍小一点）。
    // halfBottom 对应胸下缘；+2% 身高让截断点落在胸下缘略下方，不再收敛到固定 30%~31%。
    let halfPct = clamp(((halfBottom - topRow) / personH) * 100 + 2, avatarPct + 5, 52);
    let halfbodyPct = clamp(((hipBottom - topRow) / personH) * 100, halfPct + 6, 68);
    // 头像必须比胸像更近，冲突时把头像压在胸像以下；不再反向改写胸像
    if (avatarPct > halfPct - 3) avatarPct = Math.max(14, halfPct - 3);
    // Our Notes 仍按旧口径（脸框下巴推算 + 固定收敛），只有 GBP 用上面的解剖定位
    const headHairS = fBot > topRow ? fBot - topRow : 0;
    let avatarPctLegacy = 22;
    let halfPctLegacy = 33;
    if (headHairS >= 4) {
      const avatarBottomL = Math.min(maxY, fBot + Math.round(headHairS * 0.08));
      const halfBottomL = Math.min(maxY, fBot + Math.round(headHairS * 0.62));
      avatarPctLegacy = clamp(((avatarBottomL - topRow) / personH) * 100, 10, 55);
      const halfMeasured = ((halfBottomL - topRow) / personH) * 100;
      const headPctOfBody = headHairS / personH;
      if (headPctOfBody >= 0.14 && headPctOfBody <= 0.25) {
        avatarPctLegacy = clamp(avatarPctLegacy, 19, 24);
        halfPctLegacy = clamp(halfMeasured, 27, 31);
      } else {
        halfPctLegacy = clamp(halfMeasured, avatarPctLegacy + 6, 88);
      }
    }
    const headH = (fBot > topRow ? fBot - topRow : Math.round(personH * 0.16)) * ky;

    // ---- 5) 头宽 / 中轴 / 身体宽度 ----
    let headW = 0;
    for (let y = topRow; y <= Math.max(topRow, fBot); y++) {
      if (y >= 0 && y < sw && hairSpan[y] > headW) headW = hairSpan[y];
    }
    if (fBot > fTop) headW = Math.max(headW, fR - fL + 1);
    if (headW < 4) {
      const bandEnd = Math.min(maxY, topRow + Math.round(personH * 0.22));
      for (let y = topRow; y <= bandEnd; y++) headW = Math.max(headW, rowWidth(y));
    }
    const rowC = (y) => (rowL[y] >= 0 ? (rowL[y] + rowR[y]) / 2 : null);
    const axisMedian = (y0, y1) => {
      const cs = [];
      for (let y = Math.max(minY, y0); y <= Math.min(maxY, y1); y++) {
        const c0 = rowC(y);
        if (c0 != null) cs.push(c0);
      }
      if (!cs.length) return null;
      cs.sort((a, b) => a - b);
      return cs[Math.floor(cs.length / 2)];
    };
    // 水平锚点=人物本体中轴：优先下半身（腿/裙摆）逐行中线中位数，
    // 不受帽子、抬手、侧扫刘海影响；下半身不可用时回退颈部/躯干/包围盒中位数。
    const lowerCx = axisMedian(minY + Math.round(bh * 0.65), minY + Math.round(bh * 0.95));
    const torsoCx = axisMedian(minY + Math.round(bh * 0.35), minY + Math.round(bh * 0.75));
    const neckCx = fBot > fTop ? rowC(fBot) : null;
    const bboxCx = (minX + maxX) / 2;
    const headCx = lowerCx != null
      ? lowerCx
      : [neckCx != null ? neckCx : bboxCx, torsoCx != null ? torsoCx : bboxCx, bboxCx].sort((a, b) => a - b)[1];
    const bodyStart = fBot > fTop
      ? Math.min(maxY, fBot + Math.round(personH * 0.02))
      : Math.min(maxY, topRow + Math.round(personH * 0.2));
    let bodyW = 0;
    for (let y = bodyStart; y <= maxY; y++) {
      if (rowR[y] >= 0) bodyW = Math.max(bodyW, rowR[y] - rowL[y] + 1);
    }

    return {
      // 顶部以真实发顶为准，装饰超出上缘属正常；发顶始终完整保留
      top: topRow * ky,
      bottom: maxY * ky,
      left: minX * kx,
      right: maxX * kx,
      w: (maxX - minX + 1) * kx,
      h: (maxY - topRow) * ky,
      bodyW: Math.max(1, bodyW) * kx,
      avatarRatio: Math.round(avatarPct),
      halfRatio: Math.round(halfPct),
      halfbodyRatio: Math.round(halfbodyPct),
      avatarRatioLegacy: Math.round(avatarPctLegacy),
      halfRatioLegacy: Math.round(halfPctLegacy),
      shoulderRow: shoulderRow * ky,
      cx: ((minX + maxX) / 2) * kx,
      headW: Math.max(1, headW) * kx,
      headH,
      headCx: headCx * kx,
      trusted: hairTrusted,
      // 轮廓贴住画布上/下缘：模型没被完整装进画布（适配失效或姿势超出），
      // 此时身高等比例不可测，不能用来建立构图基准
      clipped: minY <= 1 || maxY >= sw - 2,
      dbg: { hairTop, hairTrusted, fTop, fBot, hairColor, minY, maxY, topRow, minX, maxX, fL, fR, hairDbg },
      sample: {
        sw,
        kx,
        ky,
        minY,
        maxY,
        rowL: Array.from(rowL),
        rowR: Array.from(rowR),
        sampleHeadW: Math.max(1, headW),
        headBandEnd: fBot,
      },
    };
  }

  // 所有构图模式共用同一套「按身高比例截取」算法：滑条数值 = 可见身高占
  // 发顶→脚底全身高的百分比。头像/胸像的标准值由当前模型肩膀行与胸腹交界
  // 自动得出；点选模式时滑条重置为该模式的标准值，不记忆上一次拖动的数值。
  const TOP_MARGIN = 0.005;
  let composeMode = 'half'; // 'avatar' | 'half' | 'halfbody' | 'full'
  const COMPOSE_RATIO_STD = { avatar: 22, half: 29, halfbody: 50, full: 100 };
  let composeRatioState = COMPOSE_RATIO_STD.half;
  let ratioUserSet = false;
  let lastSil = null;
  let lastPresetModel = '';

  // 构图基准锁：同一模型/服装在整段预览与整批截图中复用同一套标准取景，
  // 不会因为动作姿势、抬手、转头导致脸/发测量漂移而忽大忽小。
  // 只在「发顶可信」的帧建立基准；切换模型/服装（selectedModel 变化）时重建。
  let composeRef = null;

  function setComposeRef(key, sil, viewW, viewH, force) {
    if (!key || !sil || !(sil.h > 0)) return false;
    if (!force && composeRef && composeRef.key === key) return false;
    composeRef = {
      key,
      // 绑定建立基准时的适配签名：站点变换/画布尺寸变化后模型在画面里的位置和大小
      // 会变，旧基准不能再用，否则取景框会整体错位（画面上方出现大片空白）
      fitSig: fitCache.sig || '',
      viewW: viewW || 1,
      viewH: viewH || 1,
      sil: {
        top: sil.top,
        bottom: sil.bottom,
        left: sil.left,
        right: sil.right,
        w: sil.w,
        h: sil.h,
        cx: sil.cx,
        headW: sil.headW,
        headH: sil.headH,
        headCx: sil.headCx,
        avatarRatio: sil.avatarRatio,
        halfRatio: sil.halfRatio,
        halfbodyRatio: sil.halfbodyRatio,
        avatarRatioLegacy: sil.avatarRatioLegacy,
        halfRatioLegacy: sil.halfRatioLegacy,
        bodyW: sil.bodyW,
        trusted: !!sil.trusted,
      },
    };
    return true;
  }

  // 基准是否仍然有效：同一模型 + 同一套适配（站点变换/画布尺寸未变）
  function composeRefFresh(key) {
    if (!composeRef) return false;
    if (key && composeRef.key !== key) return false;
    if ((composeRef.fitSig || '') !== (fitCache.sig || '')) return false;
    return true;
  }

  // 把基准测量换算到当前视图尺寸（预览/截图会临时提升渲染分辨率）
  function composeRefSil(vw, vh) {
    if (!composeRef) return null;
    const s = composeRef.sil;
    const kx = composeRef.viewW > 0 && vw > 0 ? vw / composeRef.viewW : 1;
    const ky = composeRef.viewH > 0 && vh > 0 ? vh / composeRef.viewH : 1;
    return {
      top: s.top * ky,
      bottom: s.bottom * ky,
      left: s.left * kx,
      right: s.right * kx,
      w: s.w * kx,
      h: s.h * ky,
      cx: s.cx * kx,
      headW: s.headW * kx,
      headH: s.headH * ky,
      headCx: s.headCx * kx,
      avatarRatio: s.avatarRatio,
      halfRatio: s.halfRatio,
      halfbodyRatio: s.halfbodyRatio,
      avatarRatioLegacy: s.avatarRatioLegacy,
      halfRatioLegacy: s.halfRatioLegacy,
      bodyW: (s.bodyW || 0) * kx,
      trusted: s.trusted,
      sample: null,
    };
  }

  // 低分辨率下测量可能不可信（脸太小），临时提升渲染分辨率再测一次。
  // 返回测量值与当时的视图尺寸；函数退出前恢复原分辨率。
  function measureAtHigherRes(app, view) {
    const renderer = app && app.renderer;
    if (!renderer || typeof renderer.resolution !== 'number' || typeof renderer.resize !== 'function') return null;
    const origRes = renderer.resolution;
    const scr = app.screen || renderer.screen || null;
    const lw = Math.max(1, Math.round(Number(scr && scr.width) || (view.width || 400) / Math.max(1e-6, origRes)));
    const lh = Math.max(1, Math.round(Number(scr && scr.height) || (view.height || 400) / Math.max(1e-6, origRes)));
    if (lw <= 0 || lh <= 0) return null;
    const targetW = 900;
    if ((view.width || 0) >= targetW) return null;
    const res2 = origRes * Math.min(4, targetW / Math.max(1, view.width || 400));
    if (!(res2 > origRes * 1.05)) return null;
    try {
      renderer.resolution = res2;
      renderer.resize(lw, lh);
      forceRender(app);
      if (Math.abs((view.width || 0) - Math.round(lw * res2)) > 8) return null;
      const sil = measureHeadRect(view);
      return sil ? { sil, vw: view.width, vh: view.height } : null;
    } catch {
      return null;
    } finally {
      try {
        renderer.resolution = origRes;
        renderer.resize(lw, lh);
        forceRender(app);
      } catch {
        /* 忽略 */
      }
    }
  }

  // 在模型稳定（未播放动作）时建立当前模型的构图基准。
  // 预览、单模型批量、选角色批量在开始前都会调用一次，保证整批图片大小一致。
  // 换装/重载后最初几帧可能仍是半成品（发色未就绪、部件渐入），
  // 因此最多重试 4 次，优先等到「发顶可信」的帧再锁定基准。
  async function primeComposeRef(state) {
    if (!state) return;
    const key = state.selectedModel || '';
    if (!key) return;
    if (composeRef && composeRef.key === key && composeRef.sil.trusted) return;
    const app = state.handle && state.handle.getApp ? state.handle.getApp() : null;
    const view = app && (app.view || app.canvas);
    if (!view) return;
    readTfState(state);
    const fit = fitModelsToStage(app, state, true);
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    let ref = null;
    try {
      for (let attempt = 0; attempt < 4 && !ref; attempt++) {
        if (attempt) await sleep(180);
        forceRender(app);
        const sil = measureHeadRect(view);
        if (sil && sil.trusted && !sil.clipped) {
          ref = { sil, vw: view.width, vh: view.height };
          break;
        }
        const hi = measureAtHigherRes(app, view);
        if (hi && hi.sil.trusted && !hi.sil.clipped) {
          ref = hi;
          break;
        }
      }
      if (!ref) {
        // 极少数模型测不到可信发顶：用当前帧（已按脸框估计发顶）建立基准，
        // 保证批内一致；不再直接采用帽顶作为锚点。
        forceRender(app);
        const sil = measureHeadRect(view);
        if (sil) ref = { sil, vw: view.width, vh: view.height };
      }
    } finally {
      if (fit) {
        fit();
        forceRender(app);
      }
    }
    if (ref) setComposeRef(key, ref.sil, ref.vw, ref.vh, true);
  }

  // 站点「作品来源」当前选中项：gbp | ournotes。
  // 选中态 = 实心粉色边框（#E5004F）+ 10% 粉色底；未选中是 20% 透明边框。
  // 兜底按控制面板标签判断：GBP 用「服装」，Our Notes 用「模型」。
  let siteSrcCache = { at: 0, val: 'gbp' };
  function siteSource() {
    const now = Date.now();
    if (now - siteSrcCache.at < 800) return siteSrcCache.val;
    let val = '';
    try {
      const pick = (re) => Array.from(document.querySelectorAll('button')).find((b) => re.test((b.textContent || '').trim())) || null;
      const isOn = (btn) => {
        if (!btn) return false;
        if (/bg-\[#E5004F\]\/10/.test(btn.className || '')) return true;
        try {
          return getComputedStyle(btn).borderTopColor === 'rgb(229, 0, 79)';
        } catch {
          return false;
        }
      };
      const gbpBtn = pick(/^girls\s*band\s*party$/i);
      const ourBtn = pick(/^our\s*notes$/i);
      if (isOn(ourBtn)) val = 'ournotes';
      else if (isOn(gbpBtn)) val = 'gbp';
      if (!val) {
        const labels = Array.from(document.querySelectorAll('label')).map((l) => (l.textContent || '').trim());
        if (labels.includes('服装')) val = 'gbp';
        else if (labels.includes('模型')) val = 'ournotes';
      }
    } catch {
      /* 忽略 */
    }
    if (!val) val = siteSrcCache.val || 'gbp';
    siteSrcCache = { at: now, val };
    return val;
  }

  // 当前模型下该模式的标准比例
  function presetRatioForMode(mode, sil) {
    if (mode === 'full') return 100;
    const s = sil || lastSil;
    // Our Notes 沿用旧口径（脸框下巴推算、头像 19%~24%、胸像 30%~31%、半身 50%）
    if (siteSource() === 'ournotes') {
      if (mode === 'halfbody') return COMPOSE_RATIO_STD.halfbody || 50;
      if (mode === 'half') {
        // 胸像实测值略上提，收敛在 30%~31%，成图比原来再大一点
        const halfL = s && s.halfRatioLegacy > 0 ? s.halfRatioLegacy : 31;
        return clamp(halfL, 30, 31);
      }
      if (s && s.avatarRatioLegacy > 0 && s.halfRatioLegacy > 0) return s.avatarRatioLegacy;
      return COMPOSE_RATIO_STD[mode] || 50;
    }
    // GBP：头像/胸像/半身像都用当前模型实测的解剖分界（肩线、胸腹交界、臀部），
    // 不写死固定值，换模型/换服装时自动适配头身比
    if (s && s.avatarRatio > 0 && s.halfRatio > 0) {
      if (mode === 'avatar') return s.avatarRatio;
      if (mode === 'half') return s.halfRatio;
      if (mode === 'halfbody' && s.halfbodyRatio > 0) return s.halfbodyRatio;
    }
    return COMPOSE_RATIO_STD[mode] || 50;
  }

  // 当前实际使用的比例：用户手动拖过则用滑条值，否则用当前模型的标准值
  function currentRatioFor(sil) {
    if (ratioUserSet) return composeRatioState;
    return presetRatioForMode(composeMode, sil);
  }

  // 站点「变换」与取景相机的配合：
  // 站点 X/Y 偏移、缩放不直接搬动模型（小比例取景下 1px 舞台位移会被放大几十倍，
  // 模型会瞬间被推出画框），而是作为「取景相机」的微调，且只叠加一次：
  //   · 缩放：以发顶为锚点缩放取景窗口，头发始终完整；
  //   · Y 负值（模型上移）：画框向下延伸，露出更多身体；Y 正值：向上露出帽子；
  //   · X 偏移：画框水平跟随，位移比例与站点舞台一致；
  //   · 取景窗口始终夹在源画布内 → 输出不会出现空白，模型不会被位移吞掉。
  const tfState = { zoom: 1, offX: 0, offY: 0 };

  // 读取站点变换面板当前数值（缩放默认 1、偏移默认 0）
  function readSiteTransformValues() {
    const out = { zoom: 1, offX: 0, offY: 0 };
    try {
      const pickNum = (title) => {
        const sp = document.querySelector('span[title="' + title + '"]');
        if (!sp) return null;
        const group = sp.closest('div');
        const inp =
          (group && group.querySelector('input')) ||
          (group && group.parentElement && group.parentElement.querySelector('input'));
        if (!inp) return null;
        const v = parseFloat(inp.value);
        return Number.isFinite(v) ? v : null;
      };
      const z = pickNum('缩放');
      const ox = pickNum('X 轴偏移');
      const oy = pickNum('Y 轴偏移');
      if (z !== null && z > 0) out.zoom = z;
      if (ox !== null) out.offX = ox;
      if (oy !== null) out.offY = oy;
    } catch {
      /* 忽略 */
    }
    return out;
  }

  // 读取站点变换（须在 fit 之前调用，避免被临时缩放污染）
  function readTfState() {
    const cur = readSiteTransformValues();
    tfState.zoom = clamp(cur.zoom, 0.25, 4);
    tfState.offX = cur.offX;
    tfState.offY = cur.offY;
    return tfState;
  }

  // 按「发顶→脚底」身高比例计算取景窗口，并把站点变换作为相机微调只叠加一次。
  // 所有模式共用；full 模式 allowTf=false，保证全身永远完整。
  function cropComposeLayout(sil, W, H, ratio, vw, vh, tf, allowTf) {
    if (!sil || !(sil.h > 0)) return null;
    const top = sil.top;
    const fullH = Math.max(1, sil.bottom - top);
    const r = clamp(Number(ratio) / 100, 0, 1);
    // 最小截取 2% 身高：避免 0% 时只截到 1px 透明边缘，导致预览出现空白画面
    const baseH = Math.max(2, fullH * Math.max(r, 0.02));
    // 100% 全身像保留 3% 底部留白，其余模式铺满底部
    const fillH = r >= 0.999 ? 0.97 : 1 - TOP_MARGIN;
    const useTf = !!allowTf && !!tf;
    const z = useTf ? clamp(Number(tf.zoom) || 1, 0.5, 2) : 1;
    const ox = useTf ? Number(tf.offX) || 0 : 0;
    const oy = useTf ? Number(tf.offY) || 0 : 0;
    // 缩放锚定发顶：取景窗口变矮=放大；发顶位置不变，头发不会被裁
    let winH = Math.max(2, baseH / z);
    let winTop = top;
    // Y 偏移：负值（模型在站点中上移）向下扩大取景露出身体；正值向上露出帽子。
    // 不直接平移窗口，避免把发顶裁出画框或把模型推出画面。
    if (oy < 0) {
      winH += baseH * Math.min(1.2, -oy / Math.max(1, vh));
    } else if (oy > 0) {
      const extra = Math.min(top, baseH * Math.min(0.8, oy / Math.max(1, vh)));
      winTop = top - extra;
      winH += extra;
    }
    if (vh > 0 && winTop + winH > vh) winH = Math.max(2, vh - winTop);
    let s = clamp((H * fillH) / winH, 0.02, 32);
    let srcW = W / s;
    if (vw > 0 && srcW > vw) {
      srcW = vw;
      s = W / srcW;
    }
    // 水平锚点=人物本体中轴；X 偏移按舞台宽度比例平移相机，窗口不越界。
    const baseCx = Number.isFinite(sil.headCx) ? sil.headCx : (sil.left + sil.right) / 2;
    const winCx = baseCx - (ox / Math.max(1, vw)) * srcW;
    const srcX = clamp(winCx - srcW / 2, 0, Math.max(0, vw - srcW));
    const srcY = clamp(winTop, 0, Math.max(0, vh - winH));
    const dw = srcW * s;
    const dh = winH * s;
    return { s, sx: srcX, sy: srcY, sw: srcW, sh: winH, dx: (W - dw) / 2, dy: H * TOP_MARGIN, dw, dh };
  }

  // 统一生成一帧的绘制参数：所有模式共用同一套按身高比例截取算法。
  // ratio = 可见身高占发顶→脚底全身高的百分比；半身像固定 50%，全身 100%。
  function buildFrameDraw(view, vw, vh, sil, W, H, mode, ratio, tf) {
    if (!view || vw <= 0 || vh <= 0) return null;
    if (!ui.optZoom || !ui.optZoom.checked) {
      const fit = Math.min(W / vw, H / vh);
      const dw = vw * fit;
      const dh = vh * fit;
      return { sx: 0, sy: 0, sw: vw, sh: vh, dx: (W - dw) / 2, dy: (H - dh) / 2, dw, dh };
    }
    const rNum = ratio === null || ratio === undefined ? NaN : Number(ratio);
    const r = Number.isFinite(rNum) ? clamp(rNum, 0, 100) : presetRatioForMode(mode, sil);
    return cropComposeLayout(sil, W, H, r, vw, vh, tf || tfState, r < 99.5);
  }

  function mirrorSettings() {
    return {
      h: !!(ui.mirrorH && ui.mirrorH.checked),
      v: !!(ui.mirrorV && ui.mirrorV.checked),
    };
  }

  // 镜像只作用于角色画面，不影响背景；返回是否应用了变换
  function applyMirror(ctx, W, H) {
    const m = mirrorSettings();
    if (!m.h && !m.v) return false;
    ctx.translate(m.h ? W : 0, m.v ? H : 0);
    ctx.scale(m.h ? -1 : 1, m.v ? -1 : 1);
    return true;
  }

  // 高质量带裁切缩放：把 src 的矩形绘制到 ctx 目标矩形；缩小时分步降采样避免锯齿/模糊。
  // 中间画布复用，避免连续预览时反复创建 canvas 造成 GC 抖动。
  const blitScratch = [];
  function scratchCanvas(index, w, h) {
    let c = blitScratch[index];
    if (!c) {
      c = document.createElement('canvas');
      blitScratch[index] = c;
    }
    if (c.width !== w) c.width = w;
    if (c.height !== h) c.height = h;
    return c;
  }

  function blitHigh(ctx, src, sx, sy, sw, sh, dx, dy, dw, dh) {
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    if (dw < sw * 0.98 || dh < sh * 0.98) {
      let cur = src;
      let cx = sx;
      let cy = sy;
      let cw = sw;
      let ch = sh;
      let step = 0;
      while (cw * 0.5 >= dw && ch * 0.5 >= dh && cw > 8 && ch > 8) {
        const nw = Math.max(Math.round(dw), Math.floor(cw / 2));
        const nh = Math.max(Math.round(dh), Math.floor(ch / 2));
        const c = scratchCanvas(step % 2, nw, nh);
        const g = c.getContext('2d');
        if (!g) break;
        g.clearRect(0, 0, nw, nh);
        g.imageSmoothingEnabled = true;
        g.imageSmoothingQuality = 'high';
        g.drawImage(cur, cx, cy, cw, ch, 0, 0, nw, nh);
        cur = c;
        cx = 0;
        cy = 0;
        cw = nw;
        ch = nh;
        step++;
      }
      ctx.drawImage(cur, cx, cy, cw, ch, dx, dy, dw, dh);
    } else {
      ctx.drawImage(src, sx, sy, sw, sh, dx, dy, dw, dh);
    }
  }

  // 导出锐化：取景缩放（尤其放大）会软化边缘，最后做一次轻量 unsharp mask。
  // 只处理完全不透明的内部像素，避免透明背景边缘出现黑边/白边光晕。
  function sharpenExportCanvas(ctx, W, H, amount) {
    if (!ctx || W < 3 || H < 3) return;
    if (W * H > 2048 * 2048) return; // 超大图跳过，避免批量生成时卡顿
    let img;
    try {
      img = ctx.getImageData(0, 0, W, H);
    } catch {
      return;
    }
    const src = new Uint8ClampedArray(img.data);
    const dst = img.data;
    const a = clamp(Number(amount) || 0, 0, 0.5);
    if (!(a > 0)) return;
    const c = 1 + 4 * a;
    const row = W * 4;
    for (let y = 1; y < H - 1; y++) {
      const base = y * row;
      for (let x = 1; x < W - 1; x++) {
        const i = base + x * 4;
        if (src[i + 3] < 250) continue;
        const iu = i - row;
        const id = i + row;
        const il = i - 4;
        const ir = i + 4;
        if (src[iu + 3] < 250 || src[id + 3] < 250 || src[il + 3] < 250 || src[ir + 3] < 250) continue;
        dst[i] = c * src[i] - a * (src[iu] + src[id] + src[il] + src[ir]);
        dst[i + 1] = c * src[i + 1] - a * (src[iu + 1] + src[id + 1] + src[il + 1] + src[ir + 1]);
        dst[i + 2] = c * src[i + 2] - a * (src[iu + 2] + src[id + 2] + src[il + 2] + src[ir + 2]);
      }
    }
    try {
      ctx.putImageData(img, 0, 0);
    } catch {
      /* 忽略 */
    }
  }

  // 统一渲染管线：预览与最终导出共用同一套背景、镜像、取景与缩放逻辑
  function renderFrameTo(ctx, view, vw, vh, sil, W, H, mode, ratio, bgValue, tf) {
    if (!ctx || !view || !(W > 0) || !(H > 0)) return null;
    ctx.clearRect(0, 0, W, H);
    try {
      paintBackground(ctx, W, H, bgValue);
    } catch {
      /* 忽略 */
    }
    const draw = buildFrameDraw(view, vw, vh, sil, W, H, mode, ratio, tf);
    if (!draw) return null;
    ctx.save();
    applyMirror(ctx, W, H);
    blitHigh(ctx, view, draw.sx, draw.sy, draw.sw, draw.sh, draw.dx, draw.dy, draw.dw, draw.dh);
    ctx.restore();
    return draw;
  }

  // 预览取景器：截图区域外也显示模型（帽冠/身体可超出画框），
  // 框内用与导出完全相同的 renderFrameTo 渲染，框外压暗并描边标出截图范围。
  // 这样预览既能看到被裁掉的部分，又能确认框内就是最终成图。
  const PV_OVERFLOW = 0.22; // 框外多显示的源区域比例（相对截图窗口）
  let pvViewScratch = null;
  function previewViewScratch(W, H) {
    if (!pvViewScratch) pvViewScratch = document.createElement('canvas');
    if (pvViewScratch.width !== W) pvViewScratch.width = W;
    if (pvViewScratch.height !== H) pvViewScratch.height = H;
    return pvViewScratch;
  }

  function renderPreviewViewfinder(ctx, view, vw, vh, sil, W, H, mode, ratio, bgValue, tf) {
    if (!ctx || !view || !(W > 0) || !(H > 0)) return null;
    const draw = buildFrameDraw(view, vw, vh, sil, W, H, mode, ratio, tf);
    if (!draw) return null;
    const vwSafe = Math.max(1, vw);
    const vhSafe = Math.max(1, vh);
    const padX = draw.sw * PV_OVERFLOW;
    const padY = draw.sh * PV_OVERFLOW;
    const ex0 = Math.max(0, draw.sx - padX);
    const ey0 = Math.max(0, draw.sy - padY);
    const ex1 = Math.min(vwSafe, draw.sx + draw.sw + padX);
    const ey1 = Math.min(vhSafe, draw.sy + draw.sh + padY);
    const ew = Math.max(1, ex1 - ex0);
    const eh = Math.max(1, ey1 - ey0);
    const scale = Math.min(W / ew, H / eh);
    const ox = (W - ew * scale) / 2;
    const oy = (H - eh * scale) / 2;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, W, H);
    // 框外模型：按源画面绘制，超出截图区域的部分保持可见
    blitHigh(ctx, view, ex0, ey0, ew, eh, ox, oy, ew * scale, eh * scale);
    const fx = ox + (draw.sx - ex0) * scale;
    const fy = oy + (draw.sy - ey0) * scale;
    const fw = Math.max(1, draw.sw * scale);
    const fh = Math.max(1, draw.sh * scale);
    pvLastFrameRect = { x: fx, y: fy, w: fw, h: fh, W, H };
    // 框外压暗，突出截图范围
    ctx.save();
    ctx.fillStyle = 'rgba(0,0,0,0.26)';
    ctx.fillRect(0, 0, W, fy);
    ctx.fillRect(0, fy + fh, W, Math.max(0, H - fy - fh));
    ctx.fillRect(0, fy, fx, fh);
    ctx.fillRect(fx + fw, fy, Math.max(0, W - fx - fw), fh);
    ctx.restore();
    // 框内：与导出完全相同的渲染结果
    ctx.clearRect(fx, fy, fw, fh);
    const sc = previewViewScratch(W, H);
    const sctx = sc.getContext('2d');
    if (sctx) {
      sctx.setTransform(1, 0, 0, 1, 0, 0);
      renderFrameTo(sctx, view, vw, vh, sil, W, H, mode, ratio, bgValue, tf);
      ctx.drawImage(sc, 0, 0, W, H, fx, fy, fw, fh);
    }
    // 截图边界：外深内白，任何背景下都清晰
    const lw = Math.max(1, Math.round(W / 180));
    ctx.strokeStyle = 'rgba(0,0,0,0.55)';
    ctx.lineWidth = lw + 1;
    ctx.strokeRect(fx + 0.5, fy + 0.5, fw - 1, fh - 1);
    ctx.strokeStyle = 'rgba(255,255,255,0.95)';
    ctx.lineWidth = lw;
    ctx.strokeRect(fx + 0.5, fy + 0.5, fw - 1, fh - 1);
    return draw;
  }

  // 强制按当前状态重绘一帧：后台标签页 rAF 暂停时，确保画布拿到最新画面
  function forceRender(app) {
    if (!app) return;
    try {
      if (app.renderer && app.stage && app.renderer.render) {
        app.renderer.render(app.stage);
        return;
      }
    } catch {
      /* 忽略，尝试应用级渲染 */
    }
    try {
      if (app.render) app.render();
    } catch {
      /* 忽略 */
    }
  }

  // 视图当前实际绘制内容的包围盒（比例坐标，含是否贴边被裁的标记）。
  // Cubism 模型的 getBounds() 返回的是 model canvas 矩形，大裙摆/长腿/长身模型的
  // 绘制会明显超出该矩形（实测 018_live_event_327_ur 的绘制高度约为 bounds 的
  // 1.6 倍）：只按 bounds 适配会让腿/裙摆留在画布外，截取时被裁。
  const VIEWBOX_SW = 256;
  let viewBoxCanvas = null;
  function measureViewBox(view) {
    if (!view || !(view.width > 0) || !(view.height > 0)) return null;
    const sw = VIEWBOX_SW;
    if (!viewBoxCanvas) viewBoxCanvas = document.createElement('canvas');
    if (viewBoxCanvas.width !== sw || viewBoxCanvas.height !== sw) {
      viewBoxCanvas.width = sw;
      viewBoxCanvas.height = sw;
    }
    const g = viewBoxCanvas.getContext('2d', { willReadFrequently: true });
    if (!g) return null;
    g.clearRect(0, 0, sw, sw);
    let d;
    try {
      g.drawImage(view, 0, 0, view.width, view.height, 0, 0, sw, sw);
      d = g.getImageData(0, 0, sw, sw).data;
    } catch {
      return null;
    }
    let minX = sw;
    let maxX = -1;
    let minY = sw;
    let maxY = -1;
    for (let y = 0; y < sw; y++) {
      const base = y * sw;
      for (let x = 0; x < sw; x++) {
        if (d[(base + x) * 4 + 3] > 8) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (maxX < 0) return null;
    return {
      x0: minX / sw,
      x1: (maxX + 1) / sw,
      y0: minY / sw,
      y1: (maxY + 1) / sw,
      clipped: minX <= 0 || maxX >= sw - 1 || minY <= 0 || maxY >= sw - 1,
    };
  }

  // 站点视图可能被放大或偏移，固定构图直接截取会裁到肢体。
  // 截取/预览前先把舞台中的模型整体等比缩放到画布内（含安全边距），
  // 结束后立即恢复站点原状；返回恢复函数，失败时返回 null。
  //
  // 站点「变换」面板（偏移/缩放）不与取景打架：
  //   · 适配始终执行 → 轮廓测量永远完整，全身像永远是全身、头顶永不缺失；
  //   · 用户缩放/位移作为取景相机微调，只叠加一次（见 cropComposeLayout）。
  //
  // 适配分两步：先用 getBounds() 估一个比例，再用「实际绘制轮廓」校正——
  // 绘制轮廓贴边（说明模型仍在画布外）就继续缩小，直到完整进入画布，
  // 然后按真实轮廓放大到 90% 并居中。校正结果按「模型 + 站点变换 + 画布尺寸」
  // 缓存，预览每帧只需套用缓存值，不做昂贵的渲染测量。
  let fitActive = 0;
  let fitCache = { sig: '', acc: 1, panX: 0, panY: 0 };

  function fitModelsToStage(app, state, force) {
    const models = state && state.handle && state.handle.getModels ? state.handle.getModels() : [];
    const list = (models || []).filter((m) => m && m.scale && m.position && typeof m.getBounds === 'function');
    if (!list.length) return null;
    const screen = (app && (app.screen || (app.renderer && app.renderer.screen))) || { width: 400, height: 400 };
    const W = Number(screen.width) || 400;
    const H = Number(screen.height) || 400;
    const saved = [];
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const m of list) {
      let b = null;
      try {
        b = m.getBounds();
      } catch {
        b = null;
      }
      if (!b || !(b.width > 0) || !(b.height > 0)) continue;
      minX = Math.min(minX, b.x);
      minY = Math.min(minY, b.y);
      maxX = Math.max(maxX, b.x + b.width);
      maxY = Math.max(maxY, b.y + b.height);
      saved.push({ m, sx: m.scale.x, sy: m.scale.y, x: m.x, y: m.y });
    }
    if (!saved.length || !(maxX > minX) || !(maxY > minY)) return null;
    const bw = maxX - minX;
    const bh = maxY - minY;
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    const k0 = clamp(Math.min((W * 0.9) / bw, (H * 0.9) / bh), 0.2, 1.5);
    if (!(k0 > 0) || !Number.isFinite(k0)) return null;
    const key = state && state.selectedModel ? state.selectedModel : '';
    const sig = [
      key,
      Math.round(W),
      Math.round(H),
      Math.round(bw),
      Math.round(bh),
      saved.map((s) => `${s.sx.toFixed(3)},${s.sy.toFixed(3)},${Math.round(s.x)},${Math.round(s.y)}`).join(';'),
    ].join('#');
    // 以 bounds 中心为锚点整体缩放 + 平移（与取景无关，只负责把模型放进画布）
    const apply = (acc, panX, panY) => {
      for (const s of saved) {
        try {
          s.m.scale.set(s.sx * acc, s.sy * acc);
          s.m.position.set(cx + (s.x - cx) * acc + panX, cy + (s.y - cy) * acc + panY);
        } catch {
          /* 忽略单个模型异常 */
        }
      }
    };
    fitActive++;
    let restored = false;
    const restore = () => {
      if (restored) return;
      restored = true;
      fitActive = Math.max(0, fitActive - 1);
      for (const s of saved) {
        try {
          s.m.scale.set(s.sx, s.sy);
          s.m.position.set(s.x, s.y);
        } catch {
          /* 忽略 */
        }
      }
    };
    const dx0 = W / 2 - cx;
    const dy0 = H / 2 - cy;
    let acc = k0;
    let panX = dx0;
    let panY = dy0;
    if (!force && fitCache.sig && fitCache.sig === sig) {
      acc = fitCache.acc;
      panX = fitCache.panX;
      panY = fitCache.panY;
      apply(acc, panX, panY);
    } else {
      apply(acc, panX, panY);
      const view = app.view || app.canvas;
      let box = null;
      // 1) 绘制轮廓仍贴边 → 继续缩小，直到完整进入画布
      for (let i = 0; i < 6; i++) {
        forceRender(app);
        box = measureViewBox(view);
        if (!box || !box.clipped) break;
        acc *= 0.8;
        panX = dx0;
        panY = dy0;
        apply(acc, panX, panY);
      }
      // 2) 按真实绘制轮廓重算比例并居中（纯几何预测，无需再渲染一次）
      if (box) {
        const bcx = ((box.x0 + box.x1) / 2) * W;
        const bcy = ((box.y0 + box.y1) / 2) * H;
        const bwd = Math.max(1, (box.x1 - box.x0) * W);
        const bhd = Math.max(1, (box.y1 - box.y0) * H);
        const f = clamp(Math.min((W * 0.9) / bwd, (H * 0.9) / bhd), 0.35, 1.25);
        // 当前变换下的绘制中心换算回原坐标（缩放锚点 = bounds 中心）
        const ox = (bcx - panX - cx) / acc;
        const oy = (bcy - panY - cy) / acc;
        acc *= f;
        panX = W / 2 - cx - ox * acc;
        panY = H / 2 - cy - oy * acc;
        apply(acc, panX, panY);
        fitCache = { sig, acc, panX, panY };
      } else {
        // 读不到画面（后台/缓冲失效）：保留 bounds 估算，但同步签名，
        // 避免构图基准被误判为失效而每帧重建
        fitCache = { sig, acc, panX, panY };
      }
    }
    return restore;
  }

  // 站点查看器是否仍显示「Now Loading」遮罩（后台加载慢时用于区分"加载中"与"模型丢失"）
  function siteViewerLoading() {
    try {
      const canvas = findViewerCanvas();
      if (!canvas) return false;
      const box = canvas.closest('.relative') || canvas.parentElement;
      return !!(box && /now\s*loading/i.test(box.textContent || ''));
    } catch {
      return false;
    }
  }

  // 即使导出组件状态暂时不可读，也尽量找到当前画布的应用并重绘
  function forceRenderViewer() {
    try {
      const canvas = findViewerCanvas();
      if (!canvas) return;
      const fiber = fiberOf(canvas);
      if (!fiber) return;
      const found = findViewerHandle(fiber);
      const app = found && found.handle && found.handle.getApp && found.handle.getApp();
      forceRender(app);
    } catch {
      /* 忽略 */
    }
  }

  // X / Y 偏移与缩放统一由站点自身的「变换」面板控制，插件不再维护本地微调参数。
  // 预览与截图共用同一套取景参数，比例完全一致。

  function syncComposeUI() {
    const zoomOn = !!(ui.optZoom && ui.optZoom.checked);
    if (ui.composePanel) ui.composePanel.classList.toggle('dim', !zoomOn);
    if (ui.composeModes) {
      ui.composeModes.querySelectorAll('button').forEach((b) => {
        b.classList.toggle('on', b.getAttribute('data-mode') === composeMode);
        b.disabled = !zoomOn;
      });
    }
    if (ui.composeRatio) {
      // 未手动拖动时：显示当前模式的标准比例；拖动后显示用户值
      const r = currentRatioFor(lastSil);
      if (document.activeElement !== ui.composeRatio) ui.composeRatio.value = String(r);
      // 全身像同样允许拖动比例（往下拖按身高比例截取，100% 即完整人物）
      ui.composeRatio.disabled = !zoomOn;
      if (ui.composeRatioVal) ui.composeRatioVal.textContent = `${Math.round(r)}%`;
    }
  }

  // 预览画布：高清采样——背板分辨率 = 输出尺寸 × 设备像素比（上限 1024），
  // 在 HiDPI 屏上预览像素密度与屏幕物理像素一致，清晰度与原图匹配，无模糊/像素化；
  // 显示尺寸按屏幕高度与面板宽度自适应，宽高比严格保持不变。
  const PREVIEW_RENDER_MAX = 1024;
  let composePreview = { w: 250, h: 250, cssW: 150, cssH: 150 };
  // 最近一帧取景器里截图边框的位置（预览画布坐标），供调试/验证与后续 UI 使用
  let pvLastFrameRect = null;
  let composePreviewRaf = 0;
  // 预览取景平滑：动作/姿势/比例切换时，取景窗口用指数平滑跟随目标
  let pvSmoothSil = null;
  let pvSmoothRatio = null;
  let pvSmoothAt = 0;
  // 预览绘制节流：输入事件与实时循环可能在同一帧各触发一次，重复 fit/measure
  // 会让画面出现轻微抖动；12ms 内只画一次。
  let pvDrawAt = 0;
  // 站点变换（XY/缩放）在预览侧再做一层平滑，避免输入框步进导致画面跳动
  let pvTf = { zoom: 1, offX: 0, offY: 0 };
  let pvTfInit = false;
  // 比例拖动期间跳过高开销的测量/超采样切换，拖动结束后再统一恢复清晰度
  let ratioInputAt = 0;
  let lastMeasureAt = 0;
  // 正在进行的截图数：实时预览循环在截图期间停摆，避免与成图渲染争抢 GPU/主线程
  let captureInFlight = 0;
  let ssInFlight = 0; // 超采样互斥：并发截图时只允许一个 bump，避免恢复值被嵌套污染
  // 批量快速出图：跨帧保留超采样分辨率（同一模型/取景每帧需要的放大率一致），
  // 避免每帧「放大 → 渲染 → 还原 → 再放大」两次 canvas 尺寸切换与渲染缓冲重建。
  // 任务结束或离开快速批量时统一还原站点原始分辨率。
  let heldSS = null; // { renderer, origRes, lw, lh }
  function releaseHeldSS() {
    if (!heldSS) return;
    const h = heldSS;
    heldSS = null;
    try {
      h.renderer.resolution = h.origRes;
      h.renderer.resize(h.lw, h.lh);
    } catch {
      /* 忽略恢复异常 */
    }
    ssInFlight = 0;
  }
  // 预览超采样：取景放大时临时提升站点 WebGL 渲染分辨率并保持（预览期间画面同样变清晰），
  // 预览停止/切回全身等无放大场景立即恢复；与导出截图的 bump 通过 ssInFlight 互斥
  let pvSS = null; // { renderer, origRes, lw, lh, origW }
  let pvSSCooldownUntil = 0; // 失配恢复后冷却，避开站点换装/加载期反复重置画布的窗口
  function pvSSRestore() {
    if (!pvSS) return;
    const { renderer, origRes, lw, lh } = pvSS;
    pvSS = null;
    try {
      renderer.resolution = origRes;
      renderer.resize(lw, lh);
    } catch {
      /* 忽略 */
    }
  }
  // dwPx: 取景目标像素宽（compose 输出宽）。放大倍率必须相对"原始逻辑分辨率"计算，
  // 否则 bump 生效后基于放大画布的倍率≈1 会立即触发恢复，形成 bump/restore 振荡
  function previewSSApply(app, view, dwPx) {
    try {
      const renderer = app && app.renderer;
      if (!renderer || typeof renderer.resolution !== 'number' || typeof renderer.resize !== 'function') return;
      if (ssInFlight > 0) return; // 导出截图正在 bump/恢复，避免交叉
      const scr = app.screen || renderer.screen || null;
      if (pvSS && pvSS.renderer === renderer) {
        const expectW = Math.round(pvSS.lw * renderer.resolution);
        if (Math.abs((view.width || 0) - expectW) > 8) {
          // 站点自行重置了画布（换装/resize），bump 状态已失配：恢复干净基线并冷却，
          // 避免与站点重置逻辑互相触发形成 bump/restore 振荡
          pvSSRestore();
          pvSSCooldownUntil = Date.now() + 8000;
          return;
        }
        const needLow = dwPx > pvSS.origW * 0.9;
        if (!needLow) {
          // 只有持续 1.2s 不需要放大时才恢复，避免比例在阈值附近来回拖时
          // 反复 bump/restore，预览画面在「清晰/模糊」之间抽搐
          if (!pvSS.idleAt) pvSS.idleAt = Date.now();
          if (Date.now() - pvSS.idleAt > 1200) pvSSRestore();
          return;
        }
        pvSS.idleAt = 0;
        // 滞回区：需求不明确时保持当前分辨率，不反复切换
        if (!(dwPx > pvSS.origW * 1.12)) return;
        // 拖动比例条时放大倍率会持续变大：同步抬高渲染分辨率，
        // 否则一直沿用第一次的 bump 倍率，画面会越拖越糊
        const wantRes = Math.max(pvSS.origRes, Math.min(dwPx, 2048) / pvSS.lw);
        if (wantRes > renderer.resolution * 1.15) {
          ssInFlight = 1;
          try {
            renderer.resolution = wantRes;
            renderer.resize(pvSS.lw, pvSS.lh);
            if (Math.abs((view.width || 0) - Math.round(pvSS.lw * wantRes)) > 6) {
              renderer.resolution = pvSS.origRes;
              renderer.resize(pvSS.lw, pvSS.lh);
              pvSS = null;
              pvSSCooldownUntil = Date.now() + 4000;
              return;
            }
            forceRender(app);
          } finally {
            ssInFlight = 0;
          }
        }
        return; // 已处于放大状态且倍率足够，不重复 resize
      }
      const baseW = view.width || 400;
      // HiDPI 画布同样继续超采样：预览框也是按输出像素放大绘制的，
      // 否则 22% 头像在 1024 预览画布上会被低分辨率源图拉糊。
      if (baseW >= 2048) return;
      if (Date.now() < pvSSCooldownUntil) return; // 失配冷却期
      const sEst = dwPx > 0 ? dwPx / baseW : 1;
      // 1.2 倍以上才值得切换分辨率；与上面的保持阈值形成滞回，避免抖动
      if (!(sEst > 1.2 && sEst < 64)) return;
      const origRes = renderer.resolution;
      const lw = Math.max(1, Math.round(Number(scr && scr.width) || baseW / Math.max(1e-6, origRes)));
      const lh = Math.max(1, Math.round(Number(scr && scr.height) || (view.height || 400) / Math.max(1e-6, origRes)));
      const vw0 = baseW;
      const wantPx = Math.min(vw0 * sEst, 2048);
      const res2 = Math.max(origRes, wantPx / lw);
      if (res2 <= origRes * 1.05) return;
      ssInFlight = 1;
      try {
        renderer.resolution = res2;
        renderer.resize(lw, lh);
        if (Math.abs((view.width || 0) - Math.round(lw * res2)) > 4) {
          renderer.resolution = origRes;
          renderer.resize(lw, lh);
          return;
        }
        pvSS = { renderer, origRes, lw, lh, origW: Math.round(lw * origRes), idleAt: 0 };
        forceRender(app); // WebGL resize 会清空缓冲，立即补渲染一帧再测量
      } finally {
        ssInFlight = 0;
      }
    } catch {
      pvSS = null;
    }
  }

  // 输出尺寸/窗口尺寸未变时跳过 DOM 读写，供实时循环逐帧调用不触发布局
  let previewSizeSig = '';
  function syncComposePreviewSize() {
    if (!ui.composeCanvas) return;
    const { w, h } = getOutputSize();
    const sig = `${w}x${h}x${window.innerWidth}x${window.innerHeight}x${window.devicePixelRatio || 1}`;
    if (sig === previewSizeSig) return;
    previewSizeSig = sig;
    const dpr = clamp(window.devicePixelRatio || 1, 1, 2);
    const renderScale = Math.min(dpr, PREVIEW_RENDER_MAX / Math.max(1, w, h));
    const bw = Math.max(1, Math.round(w * renderScale));
    const bh = Math.max(1, Math.round(h * renderScale));
    const maxCss = window.innerHeight >= 900 ? 210 : window.innerHeight >= 800 ? 185 : 150;
    const box = ui.composeCanvas.parentElement;
    const availW = Math.max(80, ((box && box.clientWidth) || 276) - 10);
    const cssScale = Math.min(availW / Math.max(1, w), maxCss / Math.max(1, h), 1);
    const cw = Math.max(1, Math.round(w * cssScale));
    const ch = Math.max(1, Math.round(h * cssScale));
    if (ui.composeCanvas.width !== bw) ui.composeCanvas.width = bw;
    if (ui.composeCanvas.height !== bh) ui.composeCanvas.height = bh;
    if (ui.composeCanvas.style.width !== cw + 'px') ui.composeCanvas.style.width = cw + 'px';
    if (ui.composeCanvas.style.height !== ch + 'px') ui.composeCanvas.style.height = ch + 'px';
    composePreview = { w: bw, h: bh, cssW: cw, cssH: ch };
  }

  // 预览调度：requestAnimationFrame 合帧，天然节流到显示器刷新率；
  // 连续拖动时每帧最多渲染一次，且始终使用最新参数，避免重复渲染与卡顿。
  function scheduleComposePreview() {
    if (composePreviewRaf) return;
    const raf = typeof window.requestAnimationFrame === 'function' ? window.requestAnimationFrame.bind(window) : (cb) => setTimeout(cb, 16);
    composePreviewRaf = raf(() => {
      composePreviewRaf = 0;
      drawComposePreview();
    });
  }

  // 预览状态缓存：readPageState 需要遍历 React fiber 树，实时循环逐帧全扫会占主线程。
  // 500ms 内复用最近结果；画布被重建（模型重载/切换）时自动回退重扫。
  let previewStateCache = { ts: 0, state: null };
  function previewPageState() {
    const now = performance.now();
    const c = previewStateCache;
    if (c.state && now - c.ts < 500) {
      const app = c.state.handle && c.state.handle.getApp ? c.state.handle.getApp() : null;
      const view = app && (app.view || app.canvas);
      if (view && view.isConnected) return c.state;
    }
    const state = readPageState();
    if (state) previewStateCache = { ts: now, state };
    return state || c.state;
  }

  // 实时预览循环：面板展开且自动构图开启时逐帧刷新——站点上的任何变化
  // （变换面板拖动、表情/动作切换、角色服装切换、背景色）都在下一帧（约16ms）
  // 同步到预览；收起、关闭自动构图、批量生成/截图期间与页面隐藏时自动停摆，不浪费资源。
  let previewLoopLast = 0;
  function previewLoopShouldRun() {
    if (!ui.panel || ui.panel.classList.contains('collapsed')) return false;
    if (!ui.optZoom || !ui.optZoom.checked) return false;
    if (run.active || captureInFlight > 0) return false;
    if (document.hidden) return false;
    return true;
  }
  function startPreviewLoop() {
    const raf = typeof window.requestAnimationFrame === 'function' ? window.requestAnimationFrame.bind(window) : null;
    const step = () => {
      if (previewLoopShouldRun()) {
        const now = performance.now();
        if (now - previewLoopLast >= 16) {
          previewLoopLast = now;
          drawComposePreview();
        }
      } else if (pvSS) {
        pvSSRestore(); // 预览停摆（收起/生成中/后台）时恢复站点原渲染分辨率
      }
      if (raf) raf(step);
      else setTimeout(step, 33);
    };
    if (raf) raf(step);
    else setTimeout(step, 33);
  }

  // 实时构图预览：与截图共用 renderFrameTo（背景 / 镜像 / 取景 / 缩放完全一致）
  function drawComposePreview() {
    if (!ui.composeCanvas) return;
    const nowGate = performance.now();
    if (nowGate - pvDrawAt < 12) return;
    pvDrawAt = nowGate;
    syncComposePreviewSize();
    const { w: W, h: H, cssW } = composePreview;
    const ctx = ui.composeCanvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const fontPx = Math.max(9, Math.round((11 * W) / Math.max(1, cssW)));
    const centerText = (text) => {
      ctx.fillStyle = 'rgba(127,127,127,.75)';
      // 画布文字同样使用简体中文字体（与面板一致），避免回退到日文字形
      ctx.font = `${fontPx}px "HarmonyOS Sans SC", "Source Han Sans SC", "Noto Sans SC", "PingFang SC", "Microsoft YaHei", sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      try {
        ctx.fillText(text, W / 2, H / 2);
      } catch {
        /* 忽略 */
      }
    };
    const state = previewPageState();
    const app = state && state.handle && state.handle.getApp && state.handle.getApp();
    const view = app && (app.view || app.canvas);
    if (!view) return centerText('暂无模型');
    if (!ui.optZoom || !ui.optZoom.checked) return centerText('自动构图已关闭');
    // 站点自身渲染循环被保活泵接管（后台限频）时，预览强制渲染最新一帧，
    // 保证拖动变换面板时预览与成图同步刷新
    if (keepAlive && keepAlive.tickerStopped) forceRender(app);
    // 固定构图：先把模型整体放入舞台，避免站点当前缩放/偏移导致肢体被画布裁掉
    // （先读取站点变换量：适配会临时改模型缩放，之后再读会被污染）
    readTfState(state);
    const fit = fitModelsToStage(app, state);
    try {
      // WebGL 画布 preserveDrawingBuffer=false 时，本帧合成后缓冲即失效；
      // 预览 rAF 可能早于站点 ticker 渲染，测量/取景前强制渲染（含 fit 后的舞台）保证读到有效帧
      forceRender(app);
      // 比例拖动期间：复用最近测量、跳过高开销的超采样切换，保证拖动丝滑
      const nowPv = performance.now();
      const ratioActive = nowPv - ratioInputAt < 320;
      const modelKey = state && state.selectedModel ? state.selectedModel : '';
      if (!composeRefFresh(modelKey)) composeRef = null;
      let sil = null;
      if (ratioActive && composeRef) {
        sil = composeRefSil(view.width || 400, view.height || 400);
      } else if (ratioActive && lastSil && nowPv - lastMeasureAt < 120) {
        sil = lastSil;
      } else {
        sil = measureHeadRect(view);
        lastMeasureAt = nowPv;
        // 轮廓贴边＝适配没把模型完整放进画布（换了姿势/大动作）：作废缓存，
        // 下一帧按当前绘制范围重新适配；同时不拿被裁的测量值建立构图基准
        if (sil && sil.clipped) fitCache.sig = '';
        // 只在发顶可信时建立基准；已有可信基准则不再被动作姿势改写
        if (modelKey && sil && sil.trusted && !sil.clipped && (!composeRef || !composeRef.sil.trusted)) {
          setComposeRef(modelKey, sil, view.width, view.height, true);
        }
      }
      let refSil = composeRef ? composeRefSil(view.width || 400, view.height || 400) : sil;
      lastSil = refSil;
      const vw0 = view.width || 400;
      const vh0 = view.height || 400;
      // 取景放大时先把站点渲染分辨率提上来，预览与成图同样走最清晰缩放
      const fd0 = buildFrameDraw(view, vw0, vh0, refSil, W, H, composeMode, currentRatioFor(refSil));
      // 传入"等效目标像素宽"=画布宽×局部放大率，局部小范围取景也能正确提升分辨率。
      // 拖动比例条期间及其后 600ms 内不做分辨率切换，避免大幅快速拖动时
      // 画面在「清晰/模糊」之间来回跳，看起来像抽搐。
      if (nowPv - ratioInputAt > 600) previewSSApply(app, view, fd0 ? vw0 * (fd0.dw / Math.max(1, fd0.sw)) : 0);
      const vw = view.width || 400;
      const vh = view.height || 400;
      if (vw !== vw0 || vh !== vh0) {
        if (composeRef) {
          refSil = composeRefSil(vw, vh);
        } else {
          sil = measureHeadRect(view);
          if (modelKey && sil && sil.trusted && !sil.clipped) {
            setComposeRef(modelKey, sil, vw, vh, true);
            refSil = composeRefSil(vw, vh);
          } else {
            refSil = sil;
          }
        }
        lastSil = refSil;
      }
      // 切换模型/服装：滑条重置为新模型的标准值，避免沿用上一个模型的数值
      let modelChanged = false;
      if (modelKey && modelKey !== lastPresetModel) {
        lastPresetModel = modelKey;
        ratioUserSet = false;
        composeRatioState = presetRatioForMode(composeMode, refSil);
        modelChanged = true;
      }
      // 比例由滑条/档位直接决定，永远立即跟随：大幅快速拖动时若做指数缓动，
      // 预览会追着滑条来回摆动，看起来像抽搐。缓动只保留给「比例不变、
      // 纯动作/姿势漂移」时的轮廓，且一旦比例变化就立即对齐。
      const targetRatio = currentRatioFor(refSil);
      const nowTs = performance.now();
      const dtMs = pvSmoothAt ? Math.min(80, Math.max(8, nowTs - pvSmoothAt)) : 16;
      pvSmoothAt = nowTs;
      const ratioChanged = pvSmoothRatio == null || Math.abs(targetRatio - pvSmoothRatio) > 0.01;
      const snapSil = modelChanged || ratioActive || ratioUserSet || ratioChanged;
      if (!pvSmoothSil || !refSil) {
        pvSmoothSil = refSil;
      } else if (snapSil) {
        pvSmoothSil = { ...refSil };
      } else {
        const k = 1 - Math.exp(-dtMs / 110);
        const lerp = (a, b) => a + (b - a) * k;
        pvSmoothSil = {
          ...refSil,
          top: lerp(pvSmoothSil.top, refSil.top),
          bottom: lerp(pvSmoothSil.bottom, refSil.bottom),
          h: lerp(pvSmoothSil.h, refSil.h),
          left: lerp(pvSmoothSil.left, refSil.left),
          right: lerp(pvSmoothSil.right, refSil.right),
          cx: lerp(pvSmoothSil.cx, refSil.cx),
          headCx: lerp(pvSmoothSil.headCx, refSil.headCx),
        };
      }
      pvSmoothRatio = targetRatio;
      // 站点 XY/缩放变换同样平滑一层，输入框步进时预览不跳
      const tfTarget = { zoom: tfState.zoom, offX: tfState.offX, offY: tfState.offY };
      if (modelChanged || !pvTfInit) {
        pvTf = { ...tfTarget };
        pvTfInit = true;
      } else {
        const kTf = 1 - Math.exp(-dtMs / 90);
        pvTf = {
          zoom: pvTf.zoom + (tfTarget.zoom - pvTf.zoom) * kTf,
          offX: pvTf.offX + (tfTarget.offX - pvTf.offX) * kTf,
          offY: pvTf.offY + (tfTarget.offY - pvTf.offY) * kTf,
        };
      }
      const drawSil = pvSmoothSil || sil;
      const draw = renderPreviewViewfinder(ctx, view, vw, vh, drawSil, W, H, composeMode, pvSmoothRatio, state.backgroundColor, pvTf);
      if (!draw) return centerText('无法测量构图');
      // 非用户拖动时滑条跟随当前模型的标准值（换模型自动更新）
      if (!ratioUserSet) {
        const cur = currentRatioFor(refSil);
        if (ui.composeRatio && document.activeElement !== ui.composeRatio) ui.composeRatio.value = String(cur);
        if (ui.composeRatioVal) ui.composeRatioVal.textContent = `${Math.round(cur)}%`;
      }
    } finally {
      if (fit) {
        fit();
        forceRender(app);
      }
    }
  }

  async function captureFrame(state, W, H) {
    const app = state.handle.getApp ? state.handle.getApp() : null;
    if (!app || !app.renderer) return null;
    const view = app.view || app.canvas;
    if (!view) return null;

    // 固定构图：先把模型整体放入舞台，保证全身/半身取景不被站点当前缩放裁切
    const mode = composeMode;
    const autoZoom = !!(ui.optZoom && ui.optZoom.checked);
    // 固定构图：先把模型整体放入舞台，保证全身/半身取景不被站点当前缩放裁切
    // （先读取站点变换量：适配会临时改模型缩放，之后再读会被污染）
    readTfState(state);
    // 快速模式出图：每帧随后都会按取景重新渲染，适配收尾无需再把站点原姿势重绘一遍
    const fastMode = !!(ui.optFast && ui.optFast.checked && keepAlive);
    // 仅在真正的批量任务中跨帧保留超采样分辨率（任务 finally 里统一还原）
    const fastBatch = fastMode && run.active;
    // 适配结果按「模型 + 站点变换 + 画布尺寸 + bounds」缓存：同一动作下切换表情时姿态不变，
    // 直接复用上次的适配参数，省掉每帧的试渲染 + 画布读回轮廓测量。
    const fit = autoZoom ? fitModelsToStage(app, state, false) : null;
    let fitRestored = false;
    const restoreFit = () => {
      if (fit && !fitRestored) {
        fitRestored = true;
        fit();
        if (!fastMode) forceRender(app);
      }
    };

    // 截图期间暂停保活泵，避免它持续渲染与截图争抢 GPU/主线程
    const ka = keepAlive;
    const resume = !!(ka && !ka.paused);
    if (resume) ka.paused = true;
    // 先干净还原预览超采样，导出在自己的 try/finally 里重新 bump，
    // 避免嵌套记录到放大后的 origRes 导致恢复污染（画布永久卡在高分辨率）
    pvSSRestore();
    // 超采样句柄只在快速批量内跨帧保留；离开快速批量或渲染器变化时先还原
    if (heldSS && (!fastBatch || heldSS.renderer !== app.renderer)) releaseHeldSS();
    captureInFlight++;
    try {
      let rendered = false; // 当前画布是否已按本次取景渲染过，避免重复整帧重绘
      const out = document.createElement('canvas');
      out.width = W;
      out.height = H;
      const ctx = out.getContext('2d', { willReadFrequently: true });
      if (!ctx) return null;

      const vw0 = view.width || app.renderer.width || 400;
      const vh0 = view.height || app.renderer.height || 400;
      if (vw0 <= 0 || vh0 <= 0) return null;

      // 超采样截图：头像/半身取景会把站点画布像素放大 4-6 倍直接 blit 必然发糊。
      // 先估算取景放大率 s，临时把 WebGL 渲染分辨率提升到 s×（上限 4× 原分辨率、画布 2048px），
      // 让输出像素尽量对应真实源像素，截完立即恢复原分辨率与画布尺寸。
      let vw = vw0;
      let vh = vh0;
      // 构图基准：同一模型复用可信基准，动作姿势不会改变输出大小
      const modelKey = state && state.selectedModel ? state.selectedModel : '';
      if (!composeRefFresh(modelKey)) composeRef = null;
      // 已有可信基准时无需读画面测量轮廓；缺少基准时才先渲染一帧供采样
      let sil = null;
      if (autoZoom && (!composeRef || !composeRef.sil.trusted)) {
        forceRender(app);
        rendered = true;
        sil = measureHeadRect(view);
      }
      if (autoZoom && modelKey && sil && sil.trusted && !sil.clipped && (!composeRef || !composeRef.sil.trusted)) {
        setComposeRef(modelKey, sil, vw0, vh0, true);
      }
      let refSil = composeRef ? composeRefSil(vw0, vh0) : sil;
      // 切换模型/服装：用户未拖动过滑块时重置为新模型的标准值，批量生成逐模型自适应
      if (modelKey && modelKey !== lastPresetModel) {
        lastPresetModel = modelKey;
        ratioUserSet = false;
        composeRatioState = presetRatioForMode(mode, refSil);
      }
      const ratio = currentRatioFor(refSil);
      const renderer = app.renderer;
      let restoreSS = null;
      if (ssInFlight === 0 && renderer && typeof renderer.resolution === 'number' && typeof renderer.resize === 'function') {
        try {
          const fd0 = buildFrameDraw(view, vw0, vh0, refSil, W, H, mode, ratio);
          // 放大率=输出像素/源像素：局部取景只截取源画面的一小块，必须按局部放大率
          // 提升渲染分辨率，否则截取范围越小越糊（与头像/半身同等清晰）。
          // HiDPI 屏的画布 backing 虽然已大于 768px，但头像/胸像取景仍需按输出像素
          // 继续超采样，否则 22% 头像会把一百多像素的源区域硬拉大到 400px 发糊。
          const sEst = fd0 ? fd0.dw / Math.max(1, fd0.sw) : 1;
          if (sEst > 1.05 && sEst < 64 && vw0 < 4096) {
            // resize 参数是逻辑尺寸（autoDensity 与否都适用），必须用 screen 尺寸而非 clientWidth
            const scr = app.screen || renderer.screen || null;
            const lw = Math.max(1, Math.round(Number(scr && scr.width) || vw0 / Math.max(1e-6, renderer.resolution)));
            const lh = Math.max(1, Math.round(Number(scr && scr.height) || vh0 / Math.max(1e-6, renderer.resolution)));
            if (lw > 0 && lh > 0) {
              const origRes = renderer.resolution;
              // 目标像素 = 实际需要的源像素，上限 4096px（GPU 安全范围），
              // 让 400/1000px 导出尽量一比一取自渲染画布，而不是放大低分辨率截图。
              const wantPx = Math.min(vw0 * sEst, 4096);
              const res2 = Math.max(origRes, wantPx / lw);
              if (res2 > origRes * 1.05) {
                ssInFlight = 1;
                const restoreNow = () => {
                  try {
                    renderer.resolution = origRes;
                    renderer.resize(lw, lh);
                  } catch {
                    /* 忽略恢复异常 */
                  }
                  ssInFlight = 0;
                };
                restoreSS = (immediate) => {
                  if (fastBatch && !immediate) {
                    // 快速批量：保留当前放大分辨率供下一帧直接复用，省掉每帧还原再放大
                    heldSS = { renderer, origRes, lw, lh };
                    return;
                  }
                  restoreNow();
                };
                renderer.resolution = res2;
                renderer.resize(lw, lh);
                if (Math.abs((view.width || 0) - Math.round(lw * res2)) > 4) {
                  // bump 未按预期生效（渲染器行为异常），放弃超采样并还原
                  restoreNow();
                  restoreSS = null;
                } else {
                  forceRender(app);
                  rendered = true;
                  vw = view.width || vw0;
                  vh = view.height || vh0;
                  if (autoZoom) {
                    if (composeRef) {
                      refSil = composeRefSil(vw, vh);
                    } else {
                      sil = measureHeadRect(view);
                      if (modelKey && sil && sil.trusted && !sil.clipped) {
                        setComposeRef(modelKey, sil, vw, vh, true);
                        refSil = composeRefSil(vw, vh);
                      } else {
                        refSil = sil;
                      }
                    }
                  }
                }
              }
            }
          }
        } catch {
          /* 超采样失败不影响截图；若已 bump 则由 finally 恢复 */
          if (restoreSS) {
            restoreSS(true);
            restoreSS = null;
          }
        }
      }
      // 非超采样路径（或 bump 失败回退）补一次渲染；bump 成功时已在目标分辨率渲染过
      if (!rendered) {
        forceRender(app);
        rendered = true;
      }
      let fdOut = null;
      try {
        fdOut = renderFrameTo(ctx, view, vw, vh, refSil, W, H, mode, ratio, state.backgroundColor, tfState);
      } finally {
        if (restoreSS) {
          restoreSS();
          restoreSS = null;
        }
      }
      // 最清晰缩放：1:1 直出；需要放大时用高质量插值后再补一层锐化。
      // 放大越多，锐化越明显；缩小/1:1 用较轻的锐化，避免边缘过冲。
      const upScale = fdOut ? fdOut.dw / Math.max(1, fdOut.sw) : 1;
      sharpenExportCanvas(ctx, W, H, upScale > 1.08 ? 0.24 : 0.15);

      restoreFit();
      return await new Promise((resolve) => {
        out.toBlob((b) => resolve(b), 'image/png');
      });
    } finally {
      captureInFlight--;
      restoreFit();
      if (resume && keepAlive === ka) ka.paused = false;
    }
  }

  /* ============================ 批量执行 ============================ */

  const run = { active: false, ac: null, paused: false, currentModel: '', currentStep: '' };

  // 打包队列：批量生成有失败/跳过时先暂存结果，由用户选择重试失败项或直接打包
  const packQueue = { zip: null, count: 0, name: '勾选角色服装差分', source: null, mode: 'smart' };
  // 最近一次勾选批量的未完成项（供单项重试/自动重试时合并更新）
  let batchResult = { failed: [], skipped: [], attempts: new Map(), source: null, mode: 'smart' };
  // 当前结果清单实际展示的条目（用于判断「一键重试」是否适用）
  let displayedResult = { failed: [], skipped: [] };
  let autoRetryActive = false; // 自动重试进行中标记，避免重入

  // 自动重试是否开启（实时读取开关，无需重启）
  function autoRetryEnabled() {
    return !ui.optAutoRetry || ui.optAutoRetry.checked;
  }

  // 判断某条未完成项是否仍存在于清单中（角色级条目匹配该角色任意条目）
  function isItemStillFailing(item) {
    if (!item) return false;
    const list = [...batchResult.failed, ...batchResult.skipped];
    return list.some(
      (x) => x && x.char === item.char && (!item.costume || !x.costume || x.costume === item.costume)
    );
  }

  // 截图结果校验：排除空 Blob / 非图片类型等格式异常
  function isValidImageBlob(blob) {
    return !!(blob && blob.size > 0 && (!blob.type || /^image\//i.test(blob.type)));
  }

  // 卡死看门狗：长时间没有新图片时先告警，超时自动终止并导出已生成部分
  function startStallWatchdog() {
    let last = Date.now();
    let warned = false;
    const timer = setInterval(() => {
      if (!run.active) return;
      if (run.paused) {
        last = Date.now();
        warned = false;
        return;
      }
      const idle = Date.now() - last;
      if (idle >= 60000 && !warned) {
        warned = true;
        logWarn(`已 ${Math.round(idle / 1000)} 秒没有新图片，当前：${run.currentStep || '未知步骤'}，仍在等待…`);
      }
      if (idle >= 180000) {
        logWarn(`已 ${Math.round(idle / 1000)} 秒无任何进展，自动终止任务（已生成部分会打包下载）`);
        try {
          if (run.ac) run.ac.abort();
        } catch {
          /* 忽略 */
        }
      }
    }, 5000);
    return {
      touch() {
        last = Date.now();
        warned = false;
      },
      stop() {
        clearInterval(timer);
      },
    };
  }

  // 暂停闸门：任务边界处挂起循环，保留 zip/进度/上下文；终止信号可随时打断
  async function pauseGate(signal) {
    if (!run.paused) return;
    ui.progText.textContent = '已暂停，点「继续」从断点恢复';
    // 暂停时彻底释放对站点渲染的控制：停掉保活泵、恢复站点 ticker 与模型自更新，
    // 否则后台泵会持续占满主线程，导致站点下拉能展开但点选无响应。
    try {
      if (keepAlive) stopKeepAlive();
    } catch {
      /* 忽略 */
    }
    let pausedModel = null;
    try {
      pausedModel = (readPageState() || {}).selectedModel || null;
    } catch {
      pausedModel = null;
    }
    while (run.paused && !signal.aborted) await workerSleep(200);
    if (signal.aborted) throw new Error('Cancelled');
    // 暂停期间用户可能手动换装：与当前任务应处的模型不一致就终止，避免串图
    const expected = run.currentModel || pausedModel;
    try {
      const nowModel = (readPageState() || {}).selectedModel || null;
      if (expected && nowModel && nowModel !== expected) {
        logWarn(`暂停期间模型已切换（${expected} → ${nowModel}），已终止本批任务以防串图`);
        throw new Error('Cancelled');
      }
    } catch (e) {
      if (e && e.message === 'Cancelled') throw e;
      /* 读取失败则忽略 */
    }
    // 继续：重新接管渲染（快速模式依赖保活泵）
    restartKeepAliveFromPage();
  }

  // 从页面当前模型重新挂载保活泵（暂停恢复后使用）
  function restartKeepAliveFromPage() {
    try {
      const st = readPageState();
      if (!st || !st.handle) return;
      startKeepAlive(st.handle.getApp && st.handle.getApp(), () => {
        try {
          return st.handle.getModels ? st.handle.getModels() : [];
        } catch {
          return [];
        }
      });
    } catch {
      /* 忽略 */
    }
  }

  // 读取自定义输出尺寸（宽×高），默认 250×250
  function getOutputSize() {
    const w = clamp(Number.parseInt(ui.optOutW && ui.optOutW.value, 10) || 250, 16, 4096);
    const h = clamp(Number.parseInt(ui.optOutH && ui.optOutH.value, 10) || 250, 16, 4096);
    return { w, h };
  }
  let matching = false;
  let smartCache = { sig: '', matches: [] };

  const siteBatchRunning = () =>
    Array.from(document.querySelectorAll('button')).some((b) => (b.textContent || '').includes('停止生成差分'));

  async function applyExpression(state, exprName) {
    let models = [];
    try {
      models = state.handle.getModels ? state.handle.getModels() : [];
    } catch {
      models = [];
    }
    const pending = [];
    for (const m of models) {
      if (!m || typeof m.expression !== 'function') continue;
      try {
        const em = m.internalModel && m.internalModel.motionManager && m.internalModel.motionManager.expressionManager;
        if (!exprName && em && typeof em.resetExpression === 'function') {
          // 原生 resetExpression 只切换队列，不更新 currentExpression；同步它，
          // 否则“默认表情 → 同一个表情”会被误判为无需切换。
          em.currentExpression = em.defaultExpression;
          em.resetExpression();
          continue;
        }
        // 首次使用表情时需要异步加载文件；必须等它进入队列后再推进动画时间。
        const result = m.expression(exprName || null);
        if (result && typeof result.then === 'function') pending.push(result.catch(() => {}));
      } catch {
        /* 忽略单个模型的表情错误 */
      }
    }
    await Promise.all(pending);
    // 同一表情在上一张截图后已被定格时，重新启动它的保持队列，供本次动作/截图使用。
    for (const m of models) {
      const em = m && m.internalModel && m.internalModel.motionManager && m.internalModel.motionManager.expressionManager;
      if (exprName && em && em.currentExpression && em.isFinished && em.isFinished() && typeof em.restoreExpression === 'function') {
        em.restoreExpression();
      }
    }
  }

  // 表情是无限保持的动画，不会像动作一样自然结束。淡入完成后停止队列，
  // 避免加速时钟恢复时时间倒退，把已睁开的眼睛重新画成半闭的过渡帧。
  function freezeExpressionTransition(state) {
    let models = [];
    try {
      models = state.handle.getModels ? state.handle.getModels() : [];
    } catch {
      models = [];
    }
    for (const m of models) {
      const em = m && m.internalModel && m.internalModel.motionManager && m.internalModel.motionManager.expressionManager;
      try {
        if (em && typeof em.stopAllExpressions === 'function') em.stopAllExpressions();
      } catch {
        /* 忽略单个模型的表情错误 */
      }
    }
  }

  // 实时稳定检测：动作结束后等眨眼等残余动画完全停下
  const sampleCanvas = document.createElement('canvas');
  sampleCanvas.width = 64;
  sampleCanvas.height = 64;
  const sampleCtx = sampleCanvas.getContext('2d', { willReadFrequently: true });

  function sampleFrame(view) {
    sampleCtx.clearRect(0, 0, 64, 64);
    sampleCtx.drawImage(view, 0, 0, view.width, view.height, 0, 0, 64, 64);
    return sampleCtx.getImageData(0, 0, 64, 64).data;
  }

  function diffRatio(a, b) {
    let n = 0;
    let t = 0;
    for (let i = 0; i < a.length; i += 16, t++) {
      if (Math.abs(a[i] - b[i]) > 14 || Math.abs(a[i + 1] - b[i + 1]) > 14 ||
          Math.abs(a[i + 2] - b[i + 2]) > 14 || Math.abs(a[i + 3] - b[i + 3]) > 14) n++;
    }
    return t ? n / t : 0;
  }

  async function waitRealStable(state, signal, maxMs) {
    const app = state.handle.getApp && state.handle.getApp();
    const view = app && (app.view || app.canvas);
    if (!view) return;
    let prev = null;
    let stable = 0;
    const deadline = Date.now() + maxMs;
    while (Date.now() < deadline && !signal.aborted) {
      await workerSleep(60);
      forceRender(app);
      const cur = sampleFrame(view);
      if (prev && diffRatio(prev, cur) < 0.008) {
        if (++stable >= 3) return;
      } else {
        stable = 0;
      }
      prev = cur;
    }
  }

  // 快速模式的额外等待间隔（秒 → 毫秒）：面板可填 0.001–10 秒。
  // 帧已冻结（模型暂停推进、表情已定格）时输出画面已经确定，只需让出一次事件循环
  // 等待 GPU 提交，不再固定空等 120ms；未冻结（实时稳定）分支仍保留 120ms 落定时间。
  const FROZEN_DELAY_FLOOR = 24;
  const REALTIME_DELAY_FLOOR = 120;
  function fastDelayMs(frozen) {
    const user = clamp(Math.round((Number(ui.optDelay.value) || 0.01) * 1000), 1, 10000);
    return Math.max(frozen ? FROZEN_DELAY_FLOOR : REALTIME_DELAY_FLOOR, user);
  }

  // 读取动作时长：解析站点资源里的 .mtn / .motion3.json（按模型缓存）
  const motionDurCache = new Map();
  async function motionDurationMs(state, motionName) {
    const key = `${state.selectedModel}::${motionName}`;
    if (motionDurCache.has(key)) return motionDurCache.get(key);
    let ms = 0;
    try {
      const list = state.modelData && state.modelData.motions && state.modelData.motions[motionName];
      const file = list && list[0] && (list[0].file || list[0].File);
      if (file) {
        let base = null;
        try {
          const models = state.handle.getModels ? state.handle.getModels() : [];
          const im = models[0] && models[0].internalModel;
          if (im && im.settings && im.settings.url) base = new URL(im.settings.url, location.href).href;
        } catch {
          /* 忽略 */
        }
        const url = base ? new URL(file, base).href : file;
        const r = await fetch(url, { credentials: 'omit' });
        if (r.ok) {
          const text = await r.text();
          if (text.trim().startsWith('{')) {
            const j = JSON.parse(text);
            ms = (Number(j.Meta && j.Meta.Duration) || 0) * 1000;
          } else {
            const body = text.replace(/\r/g, '');
            let fps = 30;
            const fm = body.match(/\$fps\s*=\s*(\d+)/);
            if (fm) fps = Number(fm[1]) || 30;
            let maxN = 0;
            for (const line of body.split('\n')) {
              const m = line.match(/^[A-Z][A-Za-z0-9_]*=(.*)$/);
              if (!m || m[1].includes('=')) continue;
              const n = m[1].split(',').length;
              if (n > maxN) maxN = n;
            }
            ms = (maxN / fps) * 1000;
          }
        }
      }
    } catch {
      /* 解析失败时退回固定时长 */
    }
    motionDurCache.set(key, ms);
    return ms;
  }

  // 创建“加速时钟”：v2 用全局用户时间推进，v4 直接用传入时间点；每步推进指定动画时长
  function createAdvancer(state) {
    let models = [];
    try {
      models = state.handle.getModels ? state.handle.getModels() : [];
    } catch {
      models = [];
    }
    const U = window.UtSystem;
    let isV2 = false;
    for (const m of models) {
      const mm = m && m.internalModel && m.internalModel.motionManager;
      if (mm && mm.queueManager && U && typeof U.setUserTimeMSec === 'function') {
        isV2 = true;
        break;
      }
    }
    const rawCs = isV2 ? U._$CS : 0;
    const start = Date.now();
    let elapsed = 0;
    return {
      step(ms) {
        elapsed += ms;
        if (isV2) U.setUserTimeMSec(start + elapsed);
        for (const m of models) {
          if (!m) continue;
          const im = m.internalModel;
          try {
            if (im && typeof im.update === 'function') im.update(ms, start + elapsed);
            else if (typeof m.update === 'function') m.update(m.__viewerType === 'spine' ? ms / 1000 : ms);
            m.deltaTime = 0; // 防止渲染时重复叠加
          } catch {
            /* 忽略 */
          }
        }
      },
      restore() {
        try {
          if (isV2) U.setUserTimeMSec(rawCs);
        } catch {
          /* 忽略 */
        }
      },
    };
  }

  async function stabilize(state, signal, motionName, exprName, opts) {
    const app = state.handle.getApp && state.handle.getApp();
    // 批量截图调用方随后会立即在 captureFrame 内按取景重新渲染并读取画布，
    // 这里的收尾渲染会被完全覆盖，传 deferRender 可省掉每帧一次全量 WebGL 重绘。
    const deferRender = !!(opts && opts.deferRender);
    const renderIfNeeded = () => {
      if (!deferRender) forceRender(app);
    };
    // 预览/单帧下载没有保活泵：快速模式会回拨时钟，页面自己的渲染循环会把表情重置为默认值，
    // 因此这些场景统一走实时等待。
    if (ui.optFast.checked && keepAlive) {
      const view = app && (app.view || app.canvas);
      // 冻结表情后必须保持暂停直到截图：模型一旦继续更新，表情参数会被默认值覆盖，
      // 表现就是“动作结束后表情跳回默认表情”。
      const ka = keepAlive;
      const freezeForCapture = !!(exprName && ka);
      // 冻结帧只需极短让位；实时稳定分支保留较长落定时间
      const delay = fastDelayMs(freezeForCapture);
      if (!motionName || !view) {
        // 表情文件的默认淡入/淡出为 500ms。m.update() 只累计时间，不能直接等 0.1 秒就截图；
        // 与动作一样推进内部时钟，确保惊讶等表情已经完整应用，而不是停在半睁眼的过渡帧。
        const resume = !!(ka && !ka.paused);
        if (resume) ka.paused = true;
        try {
          const adv = createAdvancer(state);
          try {
            for (let elapsed = 0; elapsed < 1000 && !signal.aborted; elapsed += 100) adv.step(100);
            freezeExpressionTransition(state);
          } finally {
            adv.restore();
          }
          if (delay > 0) await workerSleep(delay);
          renderIfNeeded();
        } finally {
          if (resume && !freezeForCapture && keepAlive === ka) ka.paused = false;
        }
        return;
      }
      // 动作帧：加速推进动画时间，到动作的稳定保持段就停（既保证动完，又比实时快）
      const resume = !!(ka && !ka.paused);
      let resumed = false;
      if (resume) ka.paused = true;
      try {
        // 从头重启动作并等文件加载完成，避免截到上一动作的姿势
        let waited = false;
        let models = [];
        try {
          models = state.handle.getModels ? state.handle.getModels() : [];
        } catch {
          models = [];
        }
        for (const m of models) {
          if (!m || m.__viewerType === 'spine') continue;
          try {
            m.internalModel.motionManager.stopAllMotions();
          } catch {
            /* 忽略 */
          }
          if (typeof m.motion !== 'function') continue;
          let ok = false;
          try {
            ok = await m.motion(motionName, 0, 3);
          } catch {
            ok = false;
          }
          if (!ok) {
            await workerSleep(120);
            try {
              ok = await m.motion(motionName, 0, 3);
            } catch {
              ok = false;
            }
          }
          if (ok) waited = true;
        }
        if (!waited) await workerSleep(200);

        const adv = createAdvancer(state);
        const dur = await motionDurationMs(state, motionName);
        const maxMs = (dur > 0 ? dur : 4000) + 2000;
        let elapsed = 0;
        let sawActive = false;
        try {
          while (elapsed < maxMs && !signal.aborted) {
            adv.step(250);
            elapsed += 250;
            let finished = false;
            let any = false;
            let models2 = [];
            try {
              models2 = state.handle.getModels ? state.handle.getModels() : [];
            } catch {
              models2 = [];
            }
            for (const m of models2) {
              const mm = m && m.internalModel && m.internalModel.motionManager;
              if (!mm) continue;
              any = true;
              if (mm.isFinished && mm.isFinished()) finished = true;
            }
            if (any && !finished) sawActive = true;
            // 动作结束后仍至少推进 1000ms，让 500ms 的表情淡入/淡出完整结束
            if (any && sawActive && finished && elapsed >= 1000) break;
            // 没有状态接口（Spine 等）：同样完成表情过渡后再截图
            if (!any && elapsed >= 1000) break;
          }
          // 动作结束后站点可能把表情复位成默认值。这里重新激活表情并走完淡入，
          // 保证截到的是“动作结束 + 目标表情”，而不是默认表情。
          if (exprName) {
            await applyExpression(state, exprName);
            // 覆盖表达式文件可能设置的 1s 淡入
            for (let t = 0; t < 1200 && !signal.aborted; t += 100) adv.step(100);
          }
          freezeExpressionTransition(state);
        } finally {
          adv.restore();
        }
        if (freezeForCapture) {
          // 保持暂停，渲染当前帧后直接交给调用方截图，期间不再更新模型；
          // 但用户设置的等待秒数必须在此生效（此前该分支直接 return，delay 被跳过）
          if (delay > 0) await workerSleep(delay);
          renderIfNeeded();
          return;
        }
        // 恢复实时推进，等眨眼/余动彻底停下再截图，避免眼睛半睁等中间帧
        if (resume && keepAlive === ka) {
          ka.paused = false;
          resumed = true;
        }
        await waitRealStable(state, signal, 1200);
        if (delay > 0) await workerSleep(delay);
        renderIfNeeded();
      } finally {
        if (resume && !resumed && !freezeForCapture && keepAlive === ka) ka.paused = false;
      }
      return;
    }
    if (state.handle.waitUntilStable) {
      await Promise.race([state.handle.waitUntilStable(signal), workerSleep(15000)]);
      renderIfNeeded();
    } else {
      await sleep(1000);
    }
    // 非快速模式同样补一次表情，避免动作结束时被站点复位
    if (exprName) {
      await applyExpression(state, exprName);
      await workerSleep(1200);
      renderIfNeeded();
    }
  }

  // 文件夹内文件名：不含服装前缀（服装名即文件夹名）
  function shortFileName(task) {
    const m = task.motion ? sanitize(task.motion) : '';
    const e = task.expr ? sanitize(task.expr) : '';
    if (!m) return e ? `标准待机_${e}.png` : '标准待机.png';
    return `${m}${e ? '_' + e : ''}.png`;
  }

  function taskLabel(task) {
    if (!task.motion) return task.expr ? `标准待机 × ${task.expr}` : '标准待机';
    return task.expr ? `${task.motion} × ${task.expr}` : task.motion;
  }

  function stateSignature(state) {
    const motionKeys = state.motions ? Object.keys(state.motions) : [];
    return [state.selectedModel, motionKeys.join(','), state.expressions.map((e) => e.name).join(',')].join('|');
  }

  async function computeSmartMatches(state, onProgress) {
    const sig = stateSignature(state);
    if (smartCache.sig === sig) return smartCache.matches;
    const motionKeys = state.motions ? Object.keys(state.motions) : [];
    const scoreOf = await buildScoreMatrix(motionKeys, state.expressions, state.selectedModel, onProgress);
    const exprCats = new Map();
    await Promise.all(
      state.expressions.map(async (e) => {
        exprCats.set(e.name, categoryOf(e.name) || (await expressionCategory(e, state.selectedModel)) || 'neutral');
      })
    );
    const assign = assignWithConstraints(motionKeys, state.expressions, scoreOf, exprCats);
    const matches = motionKeys.map((mk) => {
      const a = assign.get(mk);
      if (!a) return { motion: mk, expr: null, via: '', score: 0 };
      return { motion: mk, expr: a.expr.name, via: a.via, score: Math.round(a.score) };
    });
    smartCache = { sig, matches };
    return matches;
  }

  function setSiteBatchButtonDisabled(disabled) {
    Array.from(document.querySelectorAll('button')).forEach((b) => {
      if ((b.textContent || '').includes('自动生成差分')) {
        if (disabled) {
          b.setAttribute('disabled', '');
          b.style.opacity = '0.5';
        } else {
          b.removeAttribute('disabled');
          b.style.opacity = '';
        }
      }
    });
  }

  /* ========================= 后台运行保活 ========================= */
  /* 后台标签页中 rAF 暂停、定时器被节流：这里用 Worker 定时器手动驱动 PIXI
     ticker（Worker 消息不受主线程定时器节流影响），并叠加近静音音频避免
     Chrome 的激进节流；同时暂停站点自己的 ticker 防止双重推进时间。 */

  let keepAlive = null;

  function startKeepAlive(app, models) {
    stopKeepAlive();
    if (!app || !app.ticker) return;
    const parts = { app };
    let last = 0;
    let modelScan = 0;
    let driven = [];
    const restoreModel = (d) => {
      try {
        if (d.hadAuto) d.holder.autoUpdate = d.prevAuto;
      } catch {
        /* 忽略 */
      }
    };
    // Live2D / Spine 模型默认挂在 PIXI 的共享 Ticker 上自动更新，而后台标签页的
    // rAF 会暂停。这里改为手动驱动模型更新，不受共享 Ticker 与定时器节流影响。
    // Live2D 的自动更新开关在 model.automator 上，Spine 在模型自身。
    const syncModels = (now) => {
      if (now - modelScan < 500) return;
      modelScan = now;
      let list = [];
      try {
        list = (typeof models === 'function' ? models() : models) || [];
      } catch {
        list = [];
      }
      const seen = new Set(list);
      driven = driven.filter((d) => {
        if (seen.has(d.m)) return true;
        restoreModel(d);
        return false;
      });
      const have = new Set(driven.map((d) => d.m));
      for (const m of list) {
        if (!m || have.has(m) || typeof m.update !== 'function') continue;
        try {
          const holder = m.automator && typeof m.automator === 'object' ? m.automator : m;
          const hadAuto = 'autoUpdate' in holder;
          const prevAuto = holder.autoUpdate;
          if (hadAuto) holder.autoUpdate = false;
          driven.push({ m, holder, spine: m.__viewerType === 'spine', hadAuto, prevAuto });
        } catch {
          /* 忽略 */
        }
      }
      parts.driven = driven;
    };
    let lastRender = 0;
    const tick = () => {
      const now = performance.now();
      // 截图期间暂停驱动，避免与截图渲染争抢；同时重置基准时间，防止恢复时动作跳跃
      if (keepAlive && keepAlive.paused) {
        last = now;
        return;
      }
      const rawGap = now - last;
      // 系统睡眠/页面被冻结后，时间会突然跳变；此时不推进动画，只重建计时基准，
      // 防止模型一次性跳进几秒导致动作错位。
      if (rawGap > 2000) {
        last = now;
        lastRender = now;
        logInfo(`检测到页面挂起 ${Math.round(rawGap)}ms，已重置动画时钟`);
        return;
      }
      if (rawGap < 16) return;
      const dt = rawGap;
      last = now;
      syncModels(now);
      for (const d of driven) {
        try {
          const step = clamp(dt, 0, 5000);
          d.m.update(d.spine ? step / 1000 : step);
        } catch {
          /* 忽略 */
        }
      }
      // 模型时间每 tick 都按真实时间累积，但重绘限频：截图时会强制渲染最新帧，
      // 避免后台/软件渲染环境下连续重绘积压拖慢截图。
      if (now - lastRender < 100) return;
      lastRender = now;
      try {
        if (app.ticker && app.ticker.update) app.ticker.update(now);
        else if (app.render) app.render();
      } catch {
        /* 忽略 */
      }
    };
    syncModels(performance.now());
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) {
        const actx = new AC();
        const osc = actx.createOscillator();
        const gain = actx.createGain();
        gain.gain.value = 0.0001;
        osc.frequency.value = 30;
        osc.connect(gain);
        gain.connect(actx.destination);
        osc.start();
        if (actx.state === 'suspended') actx.resume().catch(() => {});
        const onVis = () => {
          try {
            if (actx.state === 'suspended') actx.resume();
          } catch {
            /* 忽略 */
          }
        };
        document.addEventListener('visibilitychange', onVis);
        parts.onVis = onVis;
        parts.audio = { actx, osc };
        // 音频线程不受后台标签页定时器节流影响：用 AudioWorklet 驱动 tick，
        // 即使 Worker 计时被节流也能持续渲染动作，避免连续截到相同画面。
        try {
          const wcode = 'class EDPTick extends AudioWorkletProcessor{constructor(){super();this.n=0}process(){if((this.n++&7)===0)this.port.postMessage(1);return true}}registerProcessor("edp-tick",EDPTick);';
          const wurl = URL.createObjectURL(new Blob([wcode], { type: 'text/javascript' }));
          actx.audioWorklet
            .addModule(wurl)
            .then(() => {
              URL.revokeObjectURL(wurl);
              if (keepAlive !== parts) return;
              const node = new AudioWorkletNode(actx, 'edp-tick');
              node.port.onmessage = tick;
              node.connect(actx.destination);
              parts.worklet = node;
            })
            .catch(() => URL.revokeObjectURL(wurl));
        } catch {
          /* 不支持 AudioWorklet 时忽略 */
        }
      }
    } catch {
      /* 忽略 */
    }
    let pump = null;
    try {
      const code = 'let id=null;self.onmessage=e=>{if(e.data==="start"){clearInterval(id);id=setInterval(()=>postMessage(1),33);}else if(e.data==="stop"){clearInterval(id);id=null;}};';
      const w = new Worker(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })));
      w.onmessage = tick;
      w.postMessage('start');
      pump = w;
    } catch {
      /* CSP 阻止 Worker 时回退为节流定时器 */
    }
    if (!pump) {
      const timer = setInterval(tick, 120);
      parts.timer = timer;
    } else {
      parts.worker = pump;
    }
    // 后台标签页定时器会被节流（1 秒甚至 1 分钟）：放宽 PIXI 的帧间隔上限，
    // 让每次被唤醒时按真实流逝时间推进动作，避免动作只走一小步、连续截到几乎相同的画面。
    // 注意：不同 PIXI 版本分别使用 _maxElapsedMS 或 maxElapsedMS，两者都设置以兼容。
    try {
      if (app.ticker) {
        parts.prevMaxElapsed = app.ticker._maxElapsedMS;
        parts.prevMaxElapsedPub = app.ticker.maxElapsedMS;
        app.ticker._maxElapsedMS = 60000;
        app.ticker.maxElapsedMS = 60000;
      }
    } catch {
      /* 忽略 */
    }
    try {
      if (app.ticker && app.ticker.stop) {
        app.ticker.stop();
        parts.tickerStopped = true;
      }
    } catch {
      /* 忽略 */
    }
    keepAlive = parts;
    keepAlive.resync = () => {
      last = performance.now();
      lastRender = 0;
    };
  }

  function stopKeepAlive() {
    if (!keepAlive) return;
    const p = keepAlive;
    keepAlive = null;
    try {
      p.worker && (p.worker.postMessage('stop'), p.worker.terminate());
    } catch {
      /* 忽略 */
    }
    try {
      p.timer && clearInterval(p.timer);
    } catch {
      /* 忽略 */
    }
    try {
      if (p.worklet) {
        p.worklet.port.onmessage = null;
        p.worklet.disconnect();
      }
    } catch {
      /* 忽略 */
    }
    try {
      if (p.onVis) document.removeEventListener('visibilitychange', p.onVis);
    } catch {
      /* 忽略 */
    }
    try {
      (p.driven || []).forEach((d) => {
        try {
          if (d.hadAuto) d.holder.autoUpdate = d.prevAuto;
        } catch {
          /* 忽略 */
        }
      });
    } catch {
      /* 忽略 */
    }
    try {
      if (p.audio) {
        p.audio.osc.stop();
        p.audio.actx.close();
      }
    } catch {
      /* 忽略 */
    }
    try {
      if (p.tickerStopped && p.app && p.app.ticker && p.app.ticker.start) p.app.ticker.start();
    } catch {
      /* 忽略 */
    }
    try {
      if (p.app && p.app.ticker) {
        if (Number.isFinite(p.prevMaxElapsed)) p.app.ticker._maxElapsedMS = p.prevMaxElapsed;
        if (Number.isFinite(p.prevMaxElapsedPub)) p.app.ticker.maxElapsedMS = p.prevMaxElapsedPub;
      }
    } catch {
      /* 忽略 */
    }
  }

  /* ===================== 系统睡眠 / 挂起兼容 ===================== */
  /* 说明：浏览器沙箱无法阻止操作系统进入睡眠(S3)，也无法在整机挂起时执行代码。
     这里用 Screen Wake Lock 尽量阻止"息屏/空闲挂起"，并在页面恢复可见时重建动画
     时钟、重新申请唤醒锁，保证唤醒后批量流程能接着跑，不产生重复截图。 */
  let wakeLock = null;

  async function ensureWakeLock() {
    if (!run.active) return;
    try {
      if (wakeLock && !wakeLock.released) return;
      if (!navigator.wakeLock || typeof navigator.wakeLock.request !== 'function') {
        logInfo('当前浏览器不支持 Screen Wake Lock，跳过'); 
        return;
      }
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => {
        wakeLock = null;
        // 系统或浏览器释放后，如果任务仍在进行则尝试重新申请
        if (run.active) setTimeout(() => ensureWakeLock(), 1500);
      });
      logInfo('已申请屏幕唤醒锁（尽量避免系统息屏/空闲挂起）');
    } catch (e) {
      logWarn('申请屏幕唤醒锁失败（不影响继续运行）：', e && e.message ? e.message : e);
    }
  }

  async function releaseWakeLock() {
    try {
      if (wakeLock) {
        await wakeLock.release();
        wakeLock = null;
      }
    } catch {
      /* 忽略 */
    }
  }

  function resumeAfterSuspend(tag) {
    if (!keepAlive && !run.active) return; // 空闲时切标签页不刷屏
    if (keepAlive && typeof keepAlive.resync === 'function') keepAlive.resync();
    try {
      forceRender(keepAlive && keepAlive.app);
    } catch {
      /* 忽略 */
    }
    ensureWakeLock();
    logInfo(`页面已恢复（${tag}），动画时钟已重建`);
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') resumeAfterSuspend('visibilitychange');
  });
  window.addEventListener('pageshow', () => resumeAfterSuspend('pageshow'));
  window.addEventListener('resume', () => resumeAfterSuspend('resume'));
  document.addEventListener('resume', () => resumeAfterSuspend('document-resume'));
  document.addEventListener('freeze', () => {
    if (run.active) logInfo('页面被系统冻结，等待恢复后继续');
  });

  // 全组合任务：标准待机 + 每个动作（可选默认表情）× 每个表情；无表情模型退化为逐姿势截图
  function buildFullTasks(state) {
    const tasks = [{ motion: null, expr: null }];
    const motionKeys = Object.keys(state.motions || {});
    if (!state.expressions.length) {
      for (const mk of motionKeys) tasks.push({ motion: mk, expr: null });
      return tasks;
    }
    const includePlain = ui.optPlain.checked;
    for (const mk of motionKeys) {
      if (includePlain) tasks.push({ motion: mk, expr: null });
      for (const e of state.expressions) tasks.push({ motion: mk, expr: e.name });
    }
    return tasks;
  }

  // 当前选中的动作/表情（下拉触发器文本即原始键名；空文本=未选=标准待机/默认表情）
  function motionSelectTrigger() {
    return findTriggerByLabel(/^(动作|动画)$/) || findTriggerByPlaceholder(/请选择.*(动作|动画)|(动作|动画)加载中/) || allSelectTriggers()[2] || null;
  }
  function exprSelectTrigger() {
    return findTriggerByLabel(/^表情$/) || findTriggerByPlaceholder(/请选择.*表情|表情加载中/) || allSelectTriggers()[3] || null;
  }
  function currentMotionName(state) {
    const t = motionSelectTrigger();
    const txt = t ? (t.textContent || '').trim() : '';
    if (!txt) return null;
    const keys = state.motions ? Object.keys(state.motions) : [];
    if (keys.includes(txt)) return txt;
    return keys.find((k) => txt.includes(k) || k.includes(txt)) || null;
  }
  function currentExpressionName(state) {
    const t = exprSelectTrigger();
    const txt = t ? (t.textContent || '').trim() : '';
    if (!txt || txt === '---') return null;
    const hit = (state.expressions || []).find((e) => e.name === txt);
    return hit ? hit.name : null;
  }

  // 共享执行循环：重置→稳定→测缩放→逐任务截图→打包/散下载
  async function runTasks(state, tasks, base, suffix, opts = {}) {
    // 一键重试时复用同一组任务与参数，无需用户重新配置
    const retryTasks = opts.retry || (() => runTasks(state, tasks, base, suffix));
    if (autoRetryActive) {
      showFailure('自动重试进行中，请等待完成。', retryTasks, '生成图片');
      return;
    }
    // 开始新任务前先导出上次未处理的打包队列，避免旧结果被覆盖
    if (packQueue.count) {
      const okFlush = await flushPackQueue('开始新任务前自动打包');
      if (!okFlush) {
        showFailure('上次打包导出失败，请重新打包。', () => packNow(), '导出打包队列');
        return;
      }
    }
    run.active = true;
    run.paused = false;
    setPauseUI(false);
    run.ac = new AbortController();
    const signal = run.ac.signal;
    ensureWakeLock();
    const zipOk = ui.optZip.checked && typeof window.JSZip !== 'undefined';
    const { w: outW, h: outH } = getOutputSize();

    setRunningUI(true);
    setSiteBatchButtonDisabled(true);
    let progTimer = setInterval(() => setSiteBatchButtonDisabled(true), 500);
    try {
      startKeepAlive(state.handle.getApp && state.handle.getApp(), () => {
        try {
          return state.handle.getModels ? state.handle.getModels() : [];
        } catch {
          return [];
        }
      });
    } catch {
      /* 忽略 */
    }
    let done = 0;
    let total = tasks.length;
    let zip = null;
    const loose = [];
    const skipped = [];
    const failed = [];
    const watchdog = startStallWatchdog();
    hideRunResult();
    run.currentModel = state.selectedModel || '';

    try {
      if (state.onReload) {
        try {
          state.onReload();
        } catch {
          /* 忽略 */
        }
      }
      await stabilize(state, signal);
      if (signal.aborted) throw new Error('Cancelled');
      if (ui.optFast.checked) {
        // 快速模式下起始等待很短，额外留一点时间让重载后的画面就绪再测缩放
        await workerSleep(500);
        forceRender(state.handle.getApp && state.handle.getApp());
      }
      // 批量开始前用稳定姿势建立构图基准，保证整批图片大小一致
      await primeComposeRef(state);

      zip = zipOk ? new window.JSZip() : null;
      const usedNames = new Set();

      // 快速模式：并行预热本批动作文件（同时缓存时长），减少逐个等待加载的时间
      if (ui.optFast.checked) {
        const needed = [...new Set(tasks.map((t) => t.motion).filter(Boolean))];
        for (let i = 0; i < needed.length; i += 8) {
          if (signal.aborted) break;
          await Promise.all(needed.slice(i, i + 8).map((k) => motionDurationMs(state, k)));
        }
      }

      for (const task of tasks) {
        await pauseGate(signal);
        if (siteBatchRunning()) throw new Error('Cancelled');
        run.currentStep = taskLabel(task);
        setProgress(done, tasks.length, taskLabel(task));

        // 每个任务独立取消信号：单帧卡死只跳过本帧，队列继续往下走
        const taskAc = new AbortController();
        const tsig = taskAc.signal;
        const onGlobalAbort = () => {
          try {
            taskAc.abort();
          } catch {
            /* 忽略 */
          }
        };
        signal.addEventListener('abort', onGlobalAbort, { once: true });
        let lastTick = Date.now();
        const stallTimer = setInterval(() => {
          if (run.paused) {
            lastTick = Date.now();
            return;
          }
          if (Date.now() - lastTick > 25000) {
            taskAc.skip = true;
            try {
              taskAc.abort();
            } catch {
              /* 忽略 */
            }
            logWarn(`「${taskLabel(task)}」25 秒无响应，已跳过该帧，继续下一项`);
          }
        }, 2000);
        try {
          // 睡眠/挂起恢复：若单帧耗时异常（>60s），说明中途被系统挂起，
          // 丢弃该帧重做一次，避免截到过期或半成品画面。
          let blob = null;
          let short = null;
          for (let attempt = 0; attempt < 2 && !blob; attempt++) {
            const t0 = Date.now();
            if (task.motion) state.handle.internalPlayMotion(task.motion);
            await applyExpression(state, task.expr);
            await stabilize(state, tsig, task.motion, task.expr, { deferRender: true });
            if (tsig.aborted) throw new Error('Cancelled');
            // 逐帧构图：每次截图都按当前画面重新测量轮廓并按比例截取
            blob = await captureFrame(state, outW, outH);
            if (blob && !isValidImageBlob(blob)) {
              logWarn(`「${taskLabel(task)}」截图格式异常（空图或非图片），重做该帧`);
              blob = null;
            }
            if (keepAlive && keepAlive.paused) keepAlive.paused = false;
            if (blob && Date.now() - t0 > 60000) {
              logWarn(`「${taskLabel(task)}」单帧耗时 ${Math.round((Date.now() - t0) / 1000)}s，疑似睡眠中断，重做该帧`);
              blob = null;
            }
            if (!blob) await workerSleep(400);
          }
          if (blob) {
            // 文件名只分配一次，重做不会产生 _2 之类的重复条目
            if (!short) {
              short = shortFileName(task);
              const stem = short.replace(/\.png$/i, '');
              for (let n = 2; usedNames.has(short); n++) short = `${stem}_${n}.png`;
              usedNames.add(short);
            }
            if (zip) zip.file(`${base}/${short}`, blob);
            else loose.push({ name: `${base}_${short}`, blob });
          } else {
            failed.push(`${taskLabel(task)}：未生成有效图片`);
            logWarn(`任务「${taskLabel(task)}」未生成有效图片`);
            setRunResult(failed, skipped);
          }
          done++;
          watchdog.touch();
          lastTick = Date.now();
          setProgress(done, tasks.length, taskLabel(task));
        } catch (e) {
          if (e && e.message === 'Cancelled' && !taskAc.skip) throw e;
          if (taskAc.skip) {
            skipped.push(taskLabel(task));
            logWarn(`任务「${taskLabel(task)}」卡顿，已跳过并继续`);
          } else {
            const msg = e && e.message ? e.message : String(e);
            failed.push(`${taskLabel(task)}：${msg}`);
            logWarn(`任务「${taskLabel(task)}」失败：${msg}`);
          }
          setRunResult(failed, skipped);
        } finally {
          clearInterval(stallTimer);
          signal.removeEventListener('abort', onGlobalAbort);
        }
      }

      if (zip) {
        setProgress(tasks.length, tasks.length, '正在打包 ZIP …');
        const out = await zip.generateAsync({ type: 'blob' });
        downloadBlob(out, `${base}_差分_${suffix}.zip`);
      } else {
        loose.forEach((f, i) => setTimeout(() => downloadBlob(f.blob, f.name), i * 300));
      }
      setProgress(tasks.length, tasks.length, '完成');
      // 统计/展示前去重：相同帧的重复失败只保留一条
      mergeResultArrays(failed, skipped);
      if (skipped.length) logWarn(`本批因卡顿跳过 ${skipped.length} 帧：`, skipped);
      if (failed.length || skipped.length) {
        const n = failed.length + skipped.length;
        showFailure(`完成，${n} 帧失败，可整批重试。`, retryTasks, '生成图片');
      } else {
        clearFailure();
      }
      setRunResult(failed, skipped);
    } catch (err) {
      const cancelled = !!(err && (err.message === 'Cancelled' || err.name === 'AbortError'));
      if (!cancelled) {
        const msg = err && err.message ? err.message : String(err);
        console.error('[表情差分助手]', err);
        showFailure('生成失败：' + msg, retryTasks, '生成图片');
      }
      // 终止时把已经截完的部分也打包下载，避免白跑
      let packaged = false;
      try {
        if (zip && Object.keys(zip.files).length) {
          setProgress(done, total, '正在打包已生成的部分…');
          const out = await zip.generateAsync({ type: 'blob' });
          downloadBlob(out, `${base}_差分_${suffix}_部分.zip`);
          packaged = true;
        } else if (loose.length) {
          loose.forEach((f, i) => setTimeout(() => downloadBlob(f.blob, f.name), i * 300));
          packaged = true;
        }
      } catch {
        /* 忽略打包失败 */
      }
      if (cancelled) setProgress(done, total, packaged ? '已终止 · 部分结果已导出' : '已终止');
      else setProgress(done, total, packaged ? '生成失败 · 部分结果已导出' : '生成失败');
      mergeResultArrays(failed, skipped);
      setRunResult(failed, skipped);
    } finally {
      clearInterval(progTimer);
      watchdog.stop();
      stopKeepAlive();
      releaseHeldSS();
      releaseWakeLock();
      try {
        state.handle.internalReset && state.handle.internalReset();
      } catch {
        /* 忽略 */
      }
      run.active = false;
      run.paused = false;
      run.currentModel = '';
      run.currentStep = '';
      run.ac = null;
      setSiteBatchButtonDisabled(false);
      refreshPackBar();
      setTimeout(() => { if (!run.active) setRunningUI(false); }, 1200);
    }
  }

  // 模型刚加载完成时 React 状态可能尚未落地：短暂重试读取，避免误报未加载
  async function waitForPageState(timeoutMs = 1200) {
    let state = readPageState();
    if (state) return state;
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      await new Promise((r) => setTimeout(r, 120));
      state = readPageState();
      if (state) return state;
    }
    return null;
  }

  async function runBatch() {
    if (run.active || matching) return;
    const retryBatch = () => runBatch();
    if (autoRetryActive) return showFailure('自动重试进行中，请等待完成。', retryBatch, '智能匹配并生成');
    const state = await waitForPageState();
    if (!state) return showFailure('未检测到模型，请先选择角色与模型。', retryBatch, '智能匹配并生成');
    const motionKeys = state.motions ? Object.keys(state.motions) : [];
    if (!motionKeys.length) return showFailure('该模型没有可用动作。', retryBatch, '智能匹配并生成');
    if (siteBatchRunning()) return showFailure('原站差分生成中，请等待完成。', retryBatch, '智能匹配并生成');
    const base = sanitize(state.customName && state.customName.trim() ? state.customName.trim() : state.selectedModel || 'model');

    if (!state.expressions.length) {
      // 无表情模型：对每个姿势各截一张
      await runTasks(state, buildFullTasks(state), base, '姿势', { retry: retryBatch });
      return;
    }

    setRunningUI(true);
    setProgLabel('正在智能匹配…');
    let matches;
    matching = true;
    // 匹配阶段也支持终止：进度回调里检查中断信号
    run.ac = new AbortController();
    try {
      matches = await computeSmartMatches(state, (i, n) => {
        if (run.ac && run.ac.signal.aborted) throw new Error('Cancelled');
        setProgLabel(`正在智能匹配 ${i}/${n} …`);
      });
    } catch (e) {
      matching = false;
      run.ac = null;
      setRunningUI(false);
      if (e && e.message !== 'Cancelled') {
        showFailure('智能匹配失败：' + (e && e.message ? e.message : e), retryBatch, '智能匹配');
      } else {
        setProgLabel('已终止');
      }
      return;
    }
    matching = false;
    const tasks = [{ motion: null, expr: null }];
    for (const m of matches) tasks.push({ motion: m.motion, expr: m.expr });
    await runTasks(state, tasks, base, '智能匹配', { retry: retryBatch });
  }

  // 按选择框范围下载：当前动作×当前表情 / ×全部表情 / 全部动作×当前表情 / 全部×全部
  async function runScope() {
    if (run.active || matching) return;
    const retryScope = () => runScope();
    if (autoRetryActive) return showFailure('自动重试进行中，请等待完成。', retryScope, '范围下载');
    const state = await waitForPageState();
    if (!state) return showFailure('未检测到模型，请先选择角色与模型。', retryScope, '范围下载');
    const motionKeys = state.motions ? Object.keys(state.motions) : [];
    if (!motionKeys.length) return showFailure('该模型没有可用动作。', retryScope, '范围下载');
    if (siteBatchRunning()) return showFailure('原站差分生成中，请等待完成。', retryScope, '范围下载');
    const scope = ui.scopeSel.value;
    const curM = currentMotionName(state);
    const curE = currentExpressionName(state);
    const base = sanitize(state.customName && state.customName.trim() ? state.customName.trim() : state.selectedModel || 'model');

    if (scope === 'cur_cur') {
      await downloadMatchFrame(state, curM, curE);
      return;
    }
    let tasks;
    let suffix;
    if (scope === 'cur_alle') {
      tasks = [];
      if (ui.optPlain.checked) tasks.push({ motion: curM, expr: null });
      if (state.expressions.length) {
        for (const e of state.expressions) tasks.push({ motion: curM, expr: e.name });
      }
      if (!tasks.length) tasks.push({ motion: curM, expr: null });
      suffix = '当前动作全部表情';
    } else if (scope === 'alle_cur') {
      tasks = [];
      if (ui.optPlain.checked) tasks.push({ motion: null, expr: null });
      for (const mk of motionKeys) tasks.push({ motion: mk, expr: curE });
      suffix = '当前表情全部动作';
    } else {
      tasks = buildFullTasks(state);
      suffix = state.expressions.length ? '全部表情组合' : '姿势';
      if (!confirm(`将生成 ${tasks.length} 张图片。\n数量较多时建议勾选「快速生成」和「打包成 ZIP」。\n确定继续吗？`)) {
        return;
      }
    }
    await runTasks(state, tasks, base, suffix);
  }

  /* ===================== 全服装 / OurNotes 一键差分 ===================== */

  // 合成一次完整的指针+鼠标事件（Radix 选项靠 pointerup/mouseup 选中，单纯 .click() 无效）
  async function clickElement(el) {
    const o = { bubbles: true, cancelable: true, composed: true, pointerId: 1, isPrimary: true, button: 0, buttons: 1 };
    el.dispatchEvent(new PointerEvent('pointerdown', o));
    el.dispatchEvent(new MouseEvent('mousedown', o));
    el.dispatchEvent(new PointerEvent('pointerup', { ...o, buttons: 0 }));
    el.dispatchEvent(new MouseEvent('mouseup', { ...o, buttons: 0 }));
    el.dispatchEvent(new MouseEvent('click', { ...o, buttons: 0 }));
    await workerSleep(150);
  }

  // 控制面板下拉分类定位：
  // 站点每个下拉都位于 .control-group 中，并由独立 <label> 标注（角色 / 服装 / 模型 / 动作 / 表情）。
  // 不再依赖 DOM 顺序或候选文本逐层筛选，直接按分类标签精确定位，避免角色与服装/模型混淆。
  function allSelectTriggers() {
    const all = Array.from(document.querySelectorAll('button[role="combobox"][data-slot="select-trigger"]'))
      .filter((b) => !/×/.test((b.textContent || '').trim()))
      // 排除弹窗 / 借用来源等浮层里的下拉，只保留主控制面板中的分类控件
      .filter((b) => {
        try {
          return !b.closest('[role="dialog"], [data-radix-popper-content-wrapper], [role="menu"]');
        } catch {
          return true;
        }
      });
    // 优先当前可见面板中的下拉，跳过隐藏图层/折叠面板中的同名控件；
    // 若面板整体不可见（例如响应式隐藏），回退到全部控件，避免完全找不到。
    let visible = [];
    try {
      visible = all.filter((b) => !!(b.offsetWidth || b.offsetHeight || b.getClientRects().length));
    } catch {
      visible = [];
    }
    return visible.length ? visible : all;
  }

  // 读取下拉所属控制组的分类标签
  function triggerLabel(trigger) {
    try {
      const group = trigger.closest('.control-group');
      if (group) {
        for (const l of Array.from(group.querySelectorAll('label'))) {
          const t = (l.textContent || '').trim();
          if (t) return t;
        }
      }
      const row = trigger.parentElement;
      const prev = row && row.previousElementSibling;
      if (prev) {
        const t = (prev.textContent || '').trim();
        if (t && t.length <= 12) return t;
      }
    } catch {
      /* 忽略 */
    }
    return '';
  }

  function findTriggerByLabel(re) {
    return allSelectTriggers().find((t) => re.test(triggerLabel(t))) || null;
  }

  function findTriggerByPlaceholder(re) {
    return allSelectTriggers().find((t) => re.test((t.textContent || '').trim())) || null;
  }

  function charSelectTrigger() {
    // 角色主体模型：只认「角色」分类
    return (
      findTriggerByLabel(/^角色$/) ||
      findTriggerByPlaceholder(/请选择.*角色|角色加载中|Our Notes 角色/) ||
      null
    );
  }

  function costumeSelectTrigger() {
    // 服装/配饰模型：GBP 为「服装」，Our Notes / Spine 为「模型」
    return (
      findTriggerByLabel(/^(服装|模型)$/) ||
      findTriggerByPlaceholder(/请选择.*(服装|模型)|(服装|模型)加载中|未找到.*(服装|模型)/) ||
      null
    );
  }

  // 打开下拉并等待选项真正渲染，避免固定 400ms 抓到空列表
  // 定位当前下拉对应的选项容器：优先用 aria-controls（Radix Select 会在 trigger 上标记），
  // 避免把页面其它（未关闭）下拉的选项误读进来——这是"角色/服装读串"的根因。
  function triggerExpanded(trigger) {
    try {
      return trigger.getAttribute('aria-expanded') === 'true';
    } catch {
      return false;
    }
  }

  function dropdownRoot(trigger) {
    if (!trigger) return document;
    const cid = trigger.getAttribute && trigger.getAttribute('aria-controls');
    if (cid) {
      try {
        const el = document.getElementById(cid);
        if (el) return el;
      } catch {
        /* 忽略 */
      }
    }
    // 没有 aria-controls 时，只有该触发器自己展开才读取最新渲染的 listbox；
    // 否则返回空根，绝不回退去读页面上其它下拉的列表。
    if (triggerExpanded(trigger)) {
      const lists = Array.from(document.querySelectorAll('[role="listbox"]'));
      if (lists.length) return lists[lists.length - 1];
    }
    return document;
  }

  async function openDropdown(trigger, waitMs = 2500) {
    if (!trigger) return { opts: [], root: document };
    // 仅当"当前触发器自己展开"时才复用已有选项；别的下拉展开时绝不复用
    let root = dropdownRoot(trigger);
    let opts = triggerExpanded(trigger) && root !== document ? Array.from(root.querySelectorAll('[role="option"]')) : [];
    if (opts.length) return { opts, root };
    // 先关闭其它可能展开的下拉，避免读到角色/模型等其它列表
    if (!triggerExpanded(trigger)) {
      closeDropdown();
      await workerSleep(120);
    }
    // 触发按钮可能在视口外：先滚动到可见，避免点空
    try {
      await scrollIntoViewSafe(trigger, 1000);
    } catch {
      /* 忽略 */
    }
    await clickElement(trigger);
    // 后台标签页渲染更慢，等待窗口放宽
    const deadline = Date.now() + (document.hidden ? Math.max(waitMs, 4000) : waitMs);
    while (Date.now() < deadline) {
      root = dropdownRoot(trigger);
      const expanded = triggerExpanded(trigger);
      opts = expanded && root !== document ? Array.from(root.querySelectorAll('[role="option"]')) : [];
      if (opts.length) break;
      // 极少数 Radix 版本不写 aria-expanded：aria-controls 容器已有选项时也接受
      if (!expanded && root !== document && trigger.getAttribute('aria-controls')) {
        opts = Array.from(root.querySelectorAll('[role="option"]'));
        if (opts.length) break;
      }
      await workerSleep(120);
    }
    if (!opts.length) {
      root = dropdownRoot(trigger);
      opts = triggerExpanded(trigger) && root !== document ? Array.from(root.querySelectorAll('[role="option"]')) : [];
    }
    return { opts, root };
  }

  const optionText = (o) => (o.textContent || '').trim();
  // 占位项：'---'、'未收录角色/模型'、加载提示等，均不属于可截取条目
  const isPlaceholderText = (t) => !t || t === '---' || /请选择|未找到|未收录|加载中|loading/i.test(t);

  // 下拉读取串行化：避免多个流程同时开关下拉、互相抢滚动导致卡顿
  let optionTaskChain = Promise.resolve();
  function withOptionLock(fn) {
    const task = optionTaskChain.then(fn, fn);
    optionTaskChain = task.then(() => {}, () => {});
    return task;
  }

  const readVisibleOptionTexts = (seen, root) => {
    const scope = root || document;
    scope.querySelectorAll('[role="option"]').forEach((o) => {
      const t = optionText(o);
      if (!isPlaceholderText(t)) seen.add(t);
    });
  };

  // 向上找到最近的可滚动祖先（下拉真正的滚动容器可能不是 listbox 本身）
  function findScrollable(el) {
    let n = el && el.parentElement;
    while (n && n !== document.body && n !== document.documentElement) {
      try {
        const view = document.defaultView || window;
        const s = view.getComputedStyle(n);
        if (/(auto|scroll|overlay)/.test(s.overflowY || '') && n.scrollHeight > n.clientHeight + 2) return n;
      } catch {
        /* 忽略 */
      }
      n = n.parentElement;
    }
    return null;
  }

  // 把元素滚动到可视区域：优先原生 scrollIntoView，再按容器分段校正，带超时与稳定检测
  async function scrollIntoViewSafe(el, timeoutMs = 1200) {
    if (!el) return false;
    try {
      el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    } catch {
      /* 忽略 */
    }
    const box = findScrollable(el);
    if (!box) return true;
    const deadline = Date.now() + timeoutMs;
    let last = -1;
    let stable = 0;
    while (Date.now() < deadline) {
      const r = el.getBoundingClientRect();
      const br = box.getBoundingClientRect();
      if (r.top >= br.top - 2 && r.bottom <= br.bottom + 2) return true;
      const step = Math.max(40, Math.floor(box.clientHeight * 0.8));
      box.scrollTop += r.top < br.top ? -step : step;
      await workerSleep(50);
      if (box.scrollTop === last) {
        if (++stable >= 3) break;
      } else {
        stable = 0;
        last = box.scrollTop;
      }
    }
    return false;
  }

  // 读取下拉所有选项，兼顾性能：
  // - 选项已全部在 DOM（列表不可滚动）时，只读一次，完全不滚动；
  // - 仅当列表可滚动（含父级滚动容器）时才按屏高分段向下步进，每段读一次，到底即停并限制步数；
  // - 结束后恢复原来的滚动位置，不干扰用户后续操作。
  async function collectOptionTexts(maxMs = 3000, root = null) {
    const scope = root || document;
    const seen = new Set();
    readVisibleOptionTexts(seen, scope);
    const listbox = scope.querySelector ? (scope.querySelector('[role="listbox"]') || scope) : scope;
    const anchor = scope.querySelector ? scope.querySelector('[role="option"]') : null;
    let box = anchor ? findScrollable(anchor) : null;
    if (!box && listbox && typeof listbox.scrollHeight === 'number' && listbox.scrollHeight > listbox.clientHeight + 2) box = listbox;
    if (!box) return Array.from(seen);

    const origTop = box.scrollTop;
    const start = Date.now();
    let steps = 0;
    let lastCount = seen.size;
    let stable = 0;
    try {
      while (Date.now() - start < maxMs && steps < 30) {
        if (box.scrollTop + box.clientHeight >= box.scrollHeight - 2) break; // 已到底
        const step = Math.max(40, Math.floor(box.clientHeight * 0.8));
        box.scrollTop = Math.min(box.scrollHeight, box.scrollTop + step);
        await workerSleep(60);
        readVisibleOptionTexts(seen, scope);
        if (seen.size === lastCount) stable += 1;
        else {
          stable = 0;
          lastCount = seen.size;
        }
        if (stable >= 4 && box.scrollTop + box.clientHeight >= box.scrollHeight - 2) break;
        steps += 1;
      }
    } finally {
      try { box.scrollTop = origTop; } catch { /* 忽略 */ }
    }
    return Array.from(seen);
  }

  function closeDropdown() {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  }

  // 名称严格比较：服装名存在前缀包含关系（例如
  // 001_casual_winter_01 与 001_casual_winter_01_outer），
  // 绝不能用 includes 判断“已是当前模型”，否则会把第一套服装当成第二套重复生成。
  function sameName(a, b) {
    const x = String(a || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const y = String(b || '').replace(/\s+/g, ' ').trim().toLowerCase();
    return !!x && x === y;
  }

  async function readOptionsUnlocked(trigger, opts = {}) {
    if (!trigger) return [];
    const { root } = await openDropdown(trigger);
    // 未成功定位到该触发器自己的列表时直接返回空，绝不读取页面上的其它下拉
    const texts = root === document ? [] : await collectOptionTexts(opts.maxMs || 3000, root);
    closeDropdown();
    await workerSleep(160);
    return texts;
  }

  // 选中指定文本的选项；列表可能还在加载，支持多次重试（循环重试，避免嵌套加锁）
  async function selectOptionUnlocked(trigger, text, opts = {}) {
    const tries = Math.max(1, opts.tries || 1);
    for (let i = 0; i < tries; i++) {
      // 已经是目标名称：直接成功，避免重复打开下拉、也避免从其它候选列表中绕行查找
      if (sameName(trigger.textContent, text)) return;
      const { opts: list, root } = await openDropdown(trigger, opts.waitMs || 2500);
      let opt = list.find((o) => optionText(o) === text);
      if (!opt && root !== document) {
        await collectOptionTexts(2000, root);
        opt = Array.from(root.querySelectorAll('[role="option"]')).find((o) => optionText(o) === text);
      }
      if (opt) {
        // 选项可能在滚动容器外：先滚到可见再点击，并校验是否真的选中
        try {
          const okScroll = await scrollIntoViewSafe(opt, 1000);
          if (!okScroll) logWarn(`选项「${text}」未能滚动到可视区域，继续尝试点击`);
        } catch {
          /* 忽略 */
        }
        await clickElement(opt);
        // 等待下拉关闭即视为选择成功；后台标签页 setTimeout 会被节流，
        // 这里用 workerSleep 精确计时并轮询，避免因文本更新滞后而误判未选中、重复点击。
        let closed = false;
        const waitDeadline = Date.now() + 2000;
        while (Date.now() < waitDeadline) {
          if (!root.querySelector('[role="option"]')) {
            closed = true;
            break;
          }
          await workerSleep(60);
        }
        if (closed) return;
        // 下拉仍未关：以触发器文本是否更新为兜底判断（必须严格相等，不能用前缀包含）
        const txt = (trigger.textContent || '').trim();
        if (sameName(txt, text)) return;
        logWarn(`选择「${text}」未生效，重试 ${i + 1}/${tries}`);
        closeDropdown();
        if (i < tries - 1) await workerSleep(opts.retryDelay || 600);
        continue;
      }
      closeDropdown();
      if (i < tries - 1) await workerSleep(opts.retryDelay || 600);
    }
    throw Error(`未找到选项：${text}`);
  }

  // 读取下拉的全部选项文本（角色/服装），过滤占位项并去重
  async function readDropdownOptions(trigger, opts = {}) {
    return withOptionLock(() => readOptionsUnlocked(trigger, opts));
  }

  // 选中下拉选项（串行执行，避免与其它读列表流程交错）
  async function selectDropdownOption(trigger, text, opts = {}) {
    return withOptionLock(() => selectOptionUnlocked(trigger, text, opts));
  }

  // 等待指定模型加载完成；无表情模型同样返回（按姿势截图），超时抛错
  // 站点「Now Loading」遮罩未消失前不算就绪：后台标签页加载明显更慢，避免截到半成品
  async function waitForModel(costumeText, signal, timeoutMs = 10000, opts = {}) {
    const start = Date.now();
    const deadline = start + timeoutMs;
    let nullSince = 0;
    let logged = false;
    let lastLoadingLog = 0;
    while (Date.now() < deadline) {
      if (signal.aborted) throw Error('Cancelled');
      try {
        if (opts.onTick) opts.onTick();
      } catch {
        /* 忽略 */
      }
      const loading = siteViewerLoading();
      const st = readPageState();
      // 触发器文本也算切换成功的信号：部分静态/无动作模型不会写 selectedModel
      let trigTxt = '';
      try {
        trigTxt = (costumeSelectTrigger()?.textContent || '').trim();
      } catch {
        trigTxt = '';
      }
      const nameMatched = sameName(st && st.selectedModel, costumeText) || sameName(trigTxt, costumeText);
      // 注意：不再要求 motions/expressions 非空——无表情/无动作模型也要能截一张
      if (st && nameMatched && !loading) return st;
      if (loading) {
        // 站点仍在加载：重置"模型丢失"计时，主动重绘并定期提示，避免被看门狗误判
        nullSince = 0;
        forceRenderViewer();
        if (Date.now() - lastLoadingLog > 8000) {
          lastLoadingLog = Date.now();
          const sec = Math.round((Date.now() - start) / 1000);
          logInfo(`模型仍在加载（${sec} 秒）：${costumeText}${document.hidden ? '｜后台标签页加载较慢，继续等待' : ''}`);
        }
      } else if (!st) {
        if (!nullSince) nullSince = Date.now();
        if (Date.now() - nullSince > (document.hidden ? 15000 : 8000)) {
          throw Error('页面模型已丢失（舞台为空）');
        }
        forceRenderViewer();
      } else {
        nullSince = 0;
        // 后台/最小化时 rAF 暂停：主动渲染，确保模型加载与状态落地
        try {
          forceRender(st.handle && st.handle.getApp && st.handle.getApp());
        } catch {
          /* 忽略 */
        }
      }
      if (!logged) {
        logged = true;
        logInfo(`等待模型加载：${costumeText}${document.hidden ? '（后台）' : ''}`);
      }
      // 后台标签页 setTimeout 被节流：用 workerSleep 精确轮询，避免检测滞后误判超时
      await workerSleep(300);
    }
    throw Error(`模型未切换（等待 ${Math.round(timeoutMs / 1000)} 秒）`);
  }

  /* ===================== 角色/服装勾选下载 ===================== */

  function sourceButton(src) {
    const re = src === 'ournotes' ? /our\s*notes/i : /girls\s*band\s*party|gbp/i;
    return Array.from(document.querySelectorAll('button')).find((b) => re.test((b.textContent || '').trim()));
  }

  async function ensureSource(src) {
    const btn = sourceButton(src);
    if (!btn) return;
    // 已经是当前来源就不再点击，避免无意义地重载模型造成页面卡顿
    const selected =
      btn.getAttribute('aria-pressed') === 'true' ||
      btn.getAttribute('aria-selected') === 'true' ||
      /(^|\s)(active|selected|on)(\s|$)/.test(btn.className || '');
    if (selected) return;
    await clickElement(btn);
    await workerSleep(1000);
  }

  function closePicker() {
    ui.picker.classList.remove('open');
  }

  async function openPicker() {
    if (run.active || matching || ui.pkPick.loading) return;
    const retryOpen = () => openPicker();
    if (autoRetryActive) return showFailure('自动重试进行中，请等待完成。', retryOpen, '选择角色 / 服装');
    if (siteBatchRunning()) return showFailure('原站差分生成中，请等待完成。', retryOpen, '选择角色 / 服装');
    clearFailure();
    ui.picker.classList.add('open');
    // 已有来源且加载过：保留上次勾选，直接展示
    if (ui.pkPick.source && ui.pkPick.chars.length) {
      renderPicker();
      return;
    }
    // 不自动选择来源：同时展示 GBP / Our Notes，等用户确认后再加载，避免无感的后台选源与卡顿
    ui.pkPick.source = null;
    ui.pkPick.chars = [];
    ui.pkSrc.querySelectorAll('button').forEach((b) => b.classList.remove('on'));
    ui.pkList.innerHTML = '<div class="pk-loading">请选择来源：Girls Band Party 或 Our Notes</div>';
    ui.pkOk.disabled = true;
    if (ui.pkSum) ui.pkSum.textContent = '未选择角色';
  }

  // 选择器内的失败提示 + 重试（与错误文案相邻）
  function renderPickerError(message, retryFn) {
    ui.pkList.textContent = '';
    const box = document.createElement('div');
    box.className = 'pk-error';
    const span = document.createElement('span');
    span.textContent = message;
    const btn = document.createElement('button');
    btn.className = 'mini wide';
    btn.textContent = '重试';
    btn.addEventListener('click', () => {
      btn.disabled = true;
      btn.textContent = '加载中…';
      Promise.resolve(retryFn()).catch((e) => {
        renderPickerError('加载失败：' + (e && e.message ? e.message : e), retryFn);
      });
    });
    box.appendChild(span);
    box.appendChild(btn);
    ui.pkList.appendChild(box);
  }

  async function loadPickerChars(src) {
    if (ui.pkPick.loading) return;
    const sameSource = ui.pkPick.source === src;
    ui.pkPick.loading = true;
    ui.pkPick.source = src;
    // 同来源刷新保留勾选与已加载服装；切换来源则清空，避免跨来源串选
    const prev = sameSource ? new Map(ui.pkPick.chars.map((c) => [c.name, c])) : new Map();
    if (!sameSource) {
      ui.pkPick.chars = [];
      pkExpanded.clear();
    }
    ui.pkSrc.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.getAttribute('data-src') === src));
    ui.pkList.innerHTML = '<div class="pk-loading">正在加载角色列表…</div>';
    ui.pkOk.disabled = true;
    try {
      await ensureSource(src);
      const charTrigger = charSelectTrigger();
      if (!charTrigger) throw Error('未找到角色下拉框');
      // 动态加载/分页：空列表时重试，避免只读到占位项
      let names = [];
      for (let attempt = 0; attempt < 3 && !names.length; attempt++) {
        if (attempt) await workerSleep(700);
        names = await readDropdownOptions(charTrigger, { maxMs: 6000 });
      }
      names = [...new Set(names)];
      if (!names.length) throw Error('角色列表为空（下拉未加载出选项）');
      // 重新加载时保留已有勾选/已加载的服装，避免刷新丢失选择
      ui.pkPick.chars = names.map((n) => prev.get(n) || { name: n, checked: false, costumes: null });
      logInfo(`角色列表加载完成：${names.length} 个角色`);
      clearFailure();
      renderPicker();
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      logWarn('加载角色列表失败：', msg);
      renderPickerError('加载失败：' + msg, () => loadPickerChars(src));
    } finally {
      ui.pkPick.loading = false;
    }
  }

  async function loadCostumesFor(c) {
    c.costumeError = '';
    try {
      const charTrigger = charSelectTrigger();
      if (!charTrigger) throw Error('未找到角色下拉框');
      // 角色主体模型名称集合：用于识别"服装/模型下拉"是否误读成了角色列表
      const knownChars = new Set((ui.pkPick.chars || []).map((x) => x.name));
      await selectDropdownOption(charTrigger, c.name, { tries: 3 });
      // 服装列表随角色异步加载：多轮读取，直到拿到非空且不混入角色名的结果
      let list = [];
      let sawPollution = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt) await workerSleep(700);
        const costTrigger = costumeSelectTrigger();
        if (!costTrigger) continue;
        let raw = await readDropdownOptions(costTrigger, { maxMs: 6000 });
        const polluted = raw.filter((n) => knownChars.has(n));
        if (polluted.length) {
          sawPollution = true;
          logWarn(`角色「${c.name}」的服装列表混入 ${polluted.length} 个角色名（疑似读错下拉），已剔除`);
          raw = raw.filter((n) => !knownChars.has(n));
        }
        list = raw;
        if (list.length) break;
      }
      if (!list.length && sawPollution) {
        // 读到的全是角色名：说明定位到了错误的列表，提示用户重试而不是缓存成"无服装"
        throw Error('服装/模型列表混入角色名（疑似读错下拉）');
      }
      c.costumes = [...new Set(list)].map((n) => ({ name: n, checked: c.checked }));
      if (c.costumes.length) logInfo(`角色「${c.name}」读取到 ${c.costumes.length} 套服装`);
      else logWarn(`角色「${c.name}」未读取到服装（可能是无服装模型）`);
    } catch (e) {
      c.costumes = [];
      c.costumeError = e && e.message ? e.message : String(e);
      logWarn(`读取角色「${c.name}」服装失败：${c.costumeError}`);
    }
  }

  function updatePkOk() {
    let chars = 0;
    let costumes = 0;
    for (const c of ui.pkPick.chars) {
      if (!c.checked) continue;
      if (c.costumes) {
        const on = c.costumes.filter((x) => x.checked).length;
        if (on > 0) {
          chars++;
          costumes += on;
        }
      } else {
        chars++;
      }
    }
    if (ui.pkOk) ui.pkOk.disabled = chars === 0;
    if (ui.pkSum) ui.pkSum.textContent = chars ? `已选 ${chars} 个角色${costumes ? ` · ${costumes} 套服装` : ''}` : '未选择角色';
  }

  const pkExpanded = new Set(); // 已展开服装的角色名，重渲染时保持

  function renderPicker() {
    ui.pkList.textContent = '';
    const costLabel = ui.pkPick.source === 'ournotes' ? '模型' : '服装';
    for (const c of ui.pkPick.chars) {
      const row = document.createElement('div');
      row.className = 'pk-char';
      const hd = document.createElement('div');
      hd.className = 'pk-char-hd';
      const lab = document.createElement('label');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = c.checked;
      if (c.costumes && c.costumes.length) {
        const on = c.costumes.filter((x) => x.checked).length;
        cb.indeterminate = on > 0 && on < c.costumes.length;
      }
      cb.addEventListener('change', () => {
        c.checked = cb.checked;
        cb.indeterminate = false;
        // 父项勾选状态同步到全部子项
        if (c.costumes) {
          for (const co of c.costumes) co.checked = cb.checked;
          row.querySelectorAll('.pk-cos input').forEach((el) => {
            el.checked = cb.checked;
            el.indeterminate = false;
          });
        }
        updatePkOk();
      });
      const nm = document.createElement('span');
      nm.className = 'nm';
      nm.textContent = c.name;
      lab.appendChild(cb);
      lab.appendChild(nm);
      const exp = document.createElement('button');
      exp.className = 'pk-exp';
      exp.textContent = pkExpanded.has(c.name) ? '▾' : '▸';
      exp.title = `展开/收起${costLabel}`;
      exp.addEventListener('click', async () => {
        if (pkExpanded.has(c.name)) {
          pkExpanded.delete(c.name);
          renderPicker();
          return;
        }
        pkExpanded.add(c.name);
        if (!c.costumes) {
          renderPicker(); // 先显示加载中（展开不改变父项勾选）
          await loadCostumesFor(c);
        }
        renderPicker(); // 已加载过的直接展开，保留原有勾选状态
      });
      hd.appendChild(lab);
      hd.appendChild(exp);
      row.appendChild(hd);
      if (pkExpanded.has(c.name)) {
        if (c.costumeError) {
          const err = document.createElement('div');
          err.className = 'pk-error';
          const span = document.createElement('span');
          span.textContent = `读取${costLabel}失败：${c.costumeError}`;
          const btn = document.createElement('button');
          btn.className = 'mini wide';
          btn.textContent = '重试';
          btn.addEventListener('click', async () => {
            btn.disabled = true;
            btn.textContent = '加载中…';
            c.costumeError = '';
            c.costumes = null;
            renderPicker();
            await loadCostumesFor(c);
            renderPicker();
          });
          err.appendChild(span);
          err.appendChild(btn);
          row.appendChild(err);
        } else if (c.costumes === null) {
          const ld = document.createElement('div');
          ld.className = 'pk-loading';
          ld.textContent = `正在加载${costLabel}…`;
          row.appendChild(ld);
        } else if (!c.costumes.length) {
          const ld = document.createElement('div');
          ld.className = 'pk-loading';
          ld.textContent = `无${costLabel}`;
          row.appendChild(ld);
        } else {
          const box = document.createElement('div');
          box.className = 'pk-cos open';
          for (const co of c.costumes) {
            const l2 = document.createElement('label');
            const cb2 = document.createElement('input');
            cb2.type = 'checkbox';
            cb2.checked = co.checked;
            cb2.addEventListener('change', () => {
              co.checked = cb2.checked;
              // 子项变化后回写父项：全选/全不选/部分
              if (c.costumes) {
                const on = c.costumes.filter((x) => x.checked).length;
                c.checked = on > 0;
                cb.checked = on > 0;
                cb.indeterminate = on > 0 && on < c.costumes.length;
                updatePkOk();
              }
            });
            l2.appendChild(cb2);
            l2.appendChild(document.createTextNode(co.name));
            box.appendChild(l2);
          }
          row.appendChild(box);
        }
      }
      ui.pkList.appendChild(row);
    }
    updatePkOk();
  }

  function pickerSelectAll(on) {
    if (ui.pkPick.loading) return;
    for (const c of ui.pkPick.chars) {
      c.checked = on;
      if (c.costumes) for (const co of c.costumes) co.checked = on;
    }
    renderPicker();
    logInfo(`全选操作：${ui.pkPick.chars.filter((c) => c.checked).length}/${ui.pkPick.chars.length} 个角色`);
  }

  async function startPickerDownload() {
    const chars = ui.pkPick.chars.filter((c) => c.checked);
    const src = ui.pkPick.source;
    if (!chars.length || !src) return;
    const mode = ui.pkPick.mode || 'smart';
    const snapshot = snapshotSelection(chars);
    closePicker();
    clearFailure();
    try {
      await runSelectionFlow(src, snapshot, mode);
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      logWarn('批量生成异常：' + msg);
      showFailure('批量生成失败：' + msg, () => runSelectionFlow(src, snapshot, mode), '批量生成');
    }
  }

  // 勾选信息快照：一键重试时复用，无需用户重新勾选
  function snapshotSelection(chars) {
    return (chars || []).map((c) => ({
      name: c.name,
      checked: !!c.checked,
      costumes: Array.isArray(c.costumes) ? c.costumes.map((x) => ({ name: x.name, checked: !!x.checked })) : null,
    }));
  }

  // 批量生成完整流程：生成 + 按开关自动重试未完成项
  async function runSelectionFlow(source, charSelections, mode) {
    const res = await runSelection(source, charSelections, mode);
    if (res && res.started && !res.cancelled) {
      try {
        await autoRetryFailed(source, mode);
      } catch (e) {
        logWarn('自动重试异常：' + (e && e.message ? e.message : e));
      }
    }
    return res;
  }

  // 按勾选的角色×服装导出（未展开服装的角色=其全部服装）
  // opts.zip：追加写入已有 ZIP（失败项重试入包）；opts.result：复用的未完成清单
  async function runSelection(source, charSelections, mode = 'smart', opts = {}) {
    if (run.active) return { started: false, cancelled: false };
    if (autoRetryActive && !opts.retrying) {
      logWarn('自动重试进行中，请等待完成后再开始新的批量任务');
      return { started: false, cancelled: false };
    }
    // 未勾选的模型直接跳过，不进入等待/生成队列
    const pending = [];
    for (const c of charSelections || []) {
      if (!c || !c.checked) continue;
      if (Array.isArray(c.costumes) && c.costumes.length && !c.costumes.some((x) => x.checked)) {
        logInfo(`角色「${c.name}」未勾选任何服装，已跳过等待与生成`);
        continue;
      }
      pending.push(c);
    }
    if (!pending.length) {
      logWarn('没有勾选任何可生成的模型 / 服装，已取消本次任务');
      return { started: false, cancelled: false };
    }
    const retrySelections = snapshotSelection(pending);
    const retryRun = () => runSelectionFlow(source, retrySelections, mode);
    if (siteBatchRunning()) {
      showFailure('原站差分生成中，完成后再重试。', retryRun, '批量生成');
      return { started: false, cancelled: false };
    }
    if (typeof window.JSZip === 'undefined') {
      showFailure('JSZip 未加载，无法打包。', retryRun, '批量生成');
      return { started: false, cancelled: false };
    }
    // 开始新任务前先导出上次未处理的打包队列，避免旧结果被覆盖
    if (!opts.zip && packQueue.count) {
      const okFlush = await flushPackQueue('开始新任务前自动打包');
      if (!okFlush) {
        showFailure('上次打包导出失败，请重新打包。', () => packNow(), '导出打包队列');
        return { started: false, cancelled: false };
      }
    }
    const { w: outW, h: outH } = getOutputSize();
    const zip = opts.zip || new window.JSZip();
    run.active = true;
    run.paused = false;
    setPauseUI(false);
    run.ac = new AbortController();
    const signal = run.ac.signal;
    ensureWakeLock();
    setRunningUI(true);
    setSiteBatchButtonDisabled(true);
    const progTimer = setInterval(() => setSiteBatchButtonDisabled(true), 500);
    let done = 0;
    const failed = opts.result ? opts.result.failed : [];
    const skipped = opts.result ? opts.result.skipped : [];
    if (!opts.result) batchResult = { failed, skipped, attempts: new Map(), source, mode };
    const watchdog = startStallWatchdog();
    if (!opts.retrying) hideRunResult();

    try {
      await ensureSource(source);
      const charTrigger = charSelectTrigger();
      const costTrigger = costumeSelectTrigger();
      if (!charTrigger || !costTrigger) throw Error('未找到角色/服装下拉框');
      const usedNames = new Set(Object.keys(zip.files));
      // 角色 / 服装 两级目录：每个角色一个一级文件夹，每套服装一个子文件夹
      const charFolderMap = new Map(); // 角色名 -> 一级目录名
      const usedCharFolders = new Set();
      const usedCostumeFolders = new Set();
      // 追加写入已有 ZIP 时继承已有目录，避免重试结果落进 Name_2
      for (const k of Object.keys(zip.files)) {
        if (zip.files[k].dir) continue;
        const parts = k.split('/');
        if (parts.length >= 2) usedCharFolders.add(parts[0]);
        if (parts.length >= 3) usedCostumeFolders.add(`${parts[0]}/${parts[1]}`);
      }
      const charFolderFor = (name) => {
        if (charFolderMap.has(name)) return charFolderMap.get(name);
        const base = sanitize(name) || 'unknown';
        let f = base;
        if (usedCharFolders.has(f) && opts.zip) {
          // 重试入包：沿用原角色目录
          charFolderMap.set(name, f);
          return f;
        }
        for (let n = 2; usedCharFolders.has(f); n++) f = `${base}_${n}`;
        if (f !== base) logWarn(`角色目录重名，已改用「${f}」（原「${base}」）`);
        usedCharFolders.add(f);
        charFolderMap.set(name, f);
        return f;
      };
      let costumeAdded = zipFileCount(zip); // ZIP 内图片总数（用于归类校验；重试时为含旧图的总数）
      // 角色主体模型名称集合：严格区分角色列表与服装/模型列表，防止两类读串
      const knownCharNames = new Set((ui.pkPick.chars || []).map((x) => x.name));
      if (!knownCharNames.size) {
        try {
          const ctForNames = charSelectTrigger();
          if (ctForNames) {
            for (const n of await readDropdownOptions(ctForNames, { maxMs: 4000 })) knownCharNames.add(n);
          }
        } catch {
          /* 忽略 */
        }
      }

      for (const c of pending) {
        await pauseGate(signal);
        let costumes = []; // 提到 try 外：角色级失败时记录已确定的勾选服装，供重试使用
        try {
          // 每次迭代都重新定位角色下拉：切后台/DOM 重建后旧引用会失效
          const charTrig = charSelectTrigger() || charTrigger;
          if (!charTrig) throw Error('角色下拉框丢失');
          // 已经是当前角色时不再重复点选，避免打断正在进行的模型加载
          const curCharTxt = (charTrig.textContent || '').trim();
          const charAlready = sameName(curCharTxt, c.name);
          if (charAlready) {
            logInfo(`角色「${c.name}」已是当前角色，跳过重复切换`);
          } else {
            await selectDropdownOption(charTrig, c.name, { tries: 3 });
            await workerSleep(600);
          }
          // 已展开并加载过：用勾选结果；若缓存列表混入角色名，视为读取异常并重新读取
          let sawCostumePollution = false;
          if (c.costumes && c.costumes.length) {
            const selected = c.costumes.filter((x) => x.checked).map((x) => x.name);
            const pollutedCached = [...new Set(selected)].filter((n) => knownCharNames.has(n));
            if (pollutedCached.length) {
              sawCostumePollution = true;
              logWarn(`角色「${c.name}」缓存的服装列表混入 ${pollutedCached.length} 个角色名（疑似读错下拉），改为重新读取`);
            } else {
              costumes = selected;
            }
          }
          if (!costumes.length) {
            for (let attempt = 0; attempt < 3; attempt++) {
              if (attempt) await workerSleep(800);
              const ct = costumeSelectTrigger() || costTrigger;
              let raw = ct ? await readDropdownOptions(ct, { maxMs: 6000 }) : [];
              // 严格剔除角色名：服装/模型列表里不应出现角色主体名称
              const polluted = raw.filter((n) => knownCharNames.has(n));
              if (polluted.length) {
                sawCostumePollution = true;
                logWarn(`角色「${c.name}」的服装列表混入 ${polluted.length} 个角色名（疑似读错下拉），已剔除`);
                raw = raw.filter((n) => !knownCharNames.has(n));
              }
              costumes = raw;
              if (costumes.length) break;
            }
          }
          costumes = [...new Set(costumes)];
          if (!costumes.length) {
            logWarn(`角色「${c.name}」没有可截取的服装，已跳过`);
            const msg = sawCostumePollution ? '服装列表混入角色名（疑似读错下拉）' : '未发现服装';
            failed.push({ char: c.name, costume: null, msg, kind: 'fail', retryable: true, wanted: null });
            setRunResult(failed, skipped);
            continue;
          }
          logInfo(`角色「${c.name}」：准备截取 ${costumes.length} 套服装`);
          let charSwitchFails = 0; // 该角色连续"模型切不过去"的次数
          let charImages = 0; // 该角色已生成图片数
          for (let ci = 0; ci < costumes.length; ci++) {
            const cname = costumes[ci];
            await pauseGate(signal);
            run.currentModel = cname;
            run.currentStep = cname;
            setProgress(done, 0, `${opts.progressPrefix ? opts.progressPrefix + ' · ' : ''}等待模型：${cname}`);
            watchdog.touch();
            // 单套服装独立的取消信号：卡顿时只跳过当前服装，不中断整批队列
            const taskAc = new AbortController();
            const tsig = taskAc.signal;
            const onGlobalAbort = () => {
              try {
                taskAc.abort();
              } catch {
                /* 忽略 */
              }
            };
            signal.addEventListener('abort', onGlobalAbort, { once: true });
            let lastTick = Date.now();
            const stallTimer = setInterval(() => {
              if (run.paused) {
                lastTick = Date.now();
                return;
              }
              // 站点显示 Now Loading 时属于正常加载（后台可能很慢），不计入卡死
              if (siteViewerLoading()) {
                lastTick = Date.now();
                return;
              }
              if (Date.now() - lastTick > 25000) {
                taskAc.skip = true;
                try {
                  taskAc.abort();
                } catch {
                  /* 忽略 */
                }
                logWarn(`「${cname}」25 秒无响应，已跳过该任务，自动继续下一套`);
              }
            }, 2000);
            let costumeFiles = 0; // 本套服装已生成图片数（供跳过判定使用）
            try {
              const ctNow = costumeSelectTrigger() || costTrigger;
              // 已经是目标服装时不再重复点选，避免打断仍在进行的加载（后台尤其明显）
              const curCostTxt = (ctNow?.textContent || '').trim();
              const costAlready = sameName(curCostTxt, cname);
              if (costAlready) {
                logInfo(`服装「${cname}」已是当前模型，跳过重复切换，直接等待加载完成`);
              } else {
                await selectDropdownOption(ctNow, cname, { tries: 2, retryDelay: 400, waitMs: 1200 });
              }
              // 后台标签页模型/贴图加载明显更慢：放宽等待，并通过 onTick 续期卡死看门狗
              const waitMs = document.hidden ? 45000 : 15000;
              const state = await waitForModel(cname, tsig, waitMs, {
                onTick: () => {
                  lastTick = Date.now();
                  watchdog.touch();
                },
              });
              lastTick = Date.now();
              // 每套服装加载后重新挂载保活泵：换模型会销毁旧的 PIXI app，
              // 只在开始时启动一次会导致 keepAlive 挂在失效的 app 上（或根本没启动），
              // 快速模式因此整批退化成慢速实时等待。
              try {
                startKeepAlive(state.handle.getApp && state.handle.getApp(), () => {
                  try {
                    return state.handle.getModels ? state.handle.getModels() : [];
                  } catch {
                    return [];
                  }
                });
              } catch {
                /* 忽略 */
              }
              const app = state.handle.getApp && state.handle.getApp();
              // 刚加载完先渲染一帧再截图，避免截到加载中的空白/半成品画面
              await workerSleep(500);
              forceRender(app);
              // 每套服装加载完成后用稳定姿势建立构图基准，整批同款尺寸一致
              await primeComposeRef(state);
              const tasks = [];
              if (mode === 'full' || !state.expressions.length) {
                tasks.push(...buildFullTasks(state));
              } else {
                tasks.push({ motion: null, expr: null });
                const matches = await computeSmartMatches(state, () => {});
                for (const m of matches) tasks.push({ motion: m.motion, expr: m.expr });
              }
              // 无动作、无表情的静态模型也至少截一张，不做整体跳过
              if (!tasks.length) tasks.push({ motion: null, expr: null });
              // 一级：角色文件夹；二级：服装文件夹；图片放在服装文件夹内
              const charFolder = charFolderFor(c.name);
              const costumeBase = sanitize(cname) || 'costume';
              let costumeFolder = costumeBase;
              const preferred = `${charFolder}/${costumeBase}`;
              if (opts.retrying && usedCostumeFolders.has(preferred)) {
                // 重试：清理该服装上次未完成的部分图片，结果写回同一目录
                for (const k of Object.keys(zip.files)) {
                  if (!zip.files[k].dir && k.startsWith(`${preferred}/`)) {
                    zip.remove(k);
                    usedNames.delete(k);
                    costumeAdded -= 1;
                  }
                }
              } else {
                for (let n = 2; usedCostumeFolders.has(`${charFolder}/${costumeFolder}`); n++) {
                  costumeFolder = `${costumeBase}_${n}`;
                }
              }
              usedCostumeFolders.add(`${charFolder}/${costumeFolder}`);
              const folder = `${charFolder}/${costumeFolder}`;
              let incompleteFrames = 0; // 本套服装中未生成有效图片的帧数
              for (const task of tasks) {
                await pauseGate(signal);
                if (siteBatchRunning()) throw Error('Cancelled');
                // 睡眠/挂起恢复：异常耗时的帧丢弃重做一次
                let blob = null;
                let short = null;
                for (let attempt = 0; attempt < 2 && !blob; attempt++) {
                  const t0 = Date.now();
                  if (task.motion) state.handle.internalPlayMotion(task.motion);
                  await applyExpression(state, task.expr);
                  await stabilize(state, tsig, task.motion, task.expr, { deferRender: true });
                  if (tsig.aborted) throw Error('Cancelled');
                  blob = await captureFrame(state, outW, outH);
                  if (blob && !isValidImageBlob(blob)) {
                    logWarn(`「${cname} / ${taskLabel(task)}」截图格式异常（空图或非图片），重做该帧`);
                    blob = null;
                  }
                  if (keepAlive && keepAlive.paused) keepAlive.paused = false;
                  if (blob && Date.now() - t0 > 60000) {
                    logWarn(`「${cname} / ${taskLabel(task)}」单帧耗时 ${Math.round((Date.now() - t0) / 1000)}s，疑似睡眠中断，重做该帧`);
                    blob = null;
                  }
                  if (!blob) await workerSleep(400);
                }
                if (blob) {
                  // 文件名只分配一次，重做不会产生重复条目
                  if (!short) {
                    short = shortFileName(task);
                    const stem = short.replace(/\.png$/i, '');
                    for (let n = 2; usedNames.has(`${folder}/${short}`); n++) short = `${stem}_${n}.png`;
                    usedNames.add(`${folder}/${short}`);
                  }
                  zip.file(`${folder}/${short}`, blob);
                  costumeFiles += 1;
                  costumeAdded += 1;
                } else {
                  incompleteFrames += 1;
                }
                setProgress(++done, 0, `${opts.progressPrefix ? opts.progressPrefix + ' · ' : ''}${folder}`);
                watchdog.touch();
                lastTick = Date.now();
              }
              logInfo(`角色「${c.name}」/ 服装「${cname}」：${costumeFiles} 张`);
              if (incompleteFrames) {
                // 标记为不完整，交给自动重试/手动重试补齐（重试会清理本服装的部分图片后重做）
                throw Error(`有 ${incompleteFrames} 张未生成有效图片`);
              }
              if (!costumeFiles) logWarn(`服装「${cname}」未生成任何图片`);
              watchdog.touch();
            } catch (e) {
              if (e && e.message === 'Cancelled' && !taskAc.skip) throw e;
              const msg = e && e.message ? e.message : String(e);
              const switchFailed = /模型未切换|模型已丢失|仍在加载/.test(msg);
              if (taskAc.skip) {
                skipped.push({ char: c.name, costume: cname, msg: '卡顿无响应，已跳过', kind: 'skip', retryable: true });
                logWarn(`服装「${cname}」卡顿，已跳过并继续后续任务`);
              } else {
                if (switchFailed) charSwitchFails += 1;
                failed.push({ char: c.name, costume: cname, msg, kind: 'fail', retryable: true });
                logWarn(`服装「${cname}」截取失败：${msg}`);
              }
              setRunResult(failed, skipped);
            } finally {
              clearInterval(stallTimer);
              signal.removeEventListener('abort', onGlobalAbort);
            }
            charImages += costumeFiles > 0 ? 1 : 0;
            // 同一角色连续多套切不过去且一张都没生成：直接跳到下一个角色，避免长时间卡在同一角色
            if (charSwitchFails >= 2 && charImages === 0) {
              logWarn(`角色「${c.name}」连续 ${charSwitchFails} 套模型无法切换，跳过其余服装，继续下一个角色`);
              // 逐套记录剩余服装，便于之后单独重试
              for (const rest of costumes.slice(ci + 1)) {
                skipped.push({ char: c.name, costume: rest, msg: '连续切换失败，已跳过', kind: 'skip', retryable: true });
              }
              setRunResult(failed, skipped);
              break;
            }
          }
        } catch (e) {
          if (e && e.message === 'Cancelled') throw e;
          const msg = e && e.message ? e.message : String(e);
          failed.push({ char: c.name, costume: null, msg, kind: 'fail', retryable: true, wanted: costumes.length ? costumes : null });
          logWarn(`角色「${c.name}」处理失败：${msg}`);
          setRunResult(failed, skipped);
        }
      }

      // 归类校验：对比写入计数与 ZIP 实际文件数，可发现覆盖/遗漏
      const zipImageCount = Object.keys(zip.files).filter((k) => !zip.files[k].dir).length;
      logInfo(`归类校验：角色 ${charFolderMap.size} 个，服装 ${usedCostumeFolders.size} 套，ZIP 图片 ${zipImageCount} 张，采集 ${costumeAdded} 张`);
      if (zipImageCount !== costumeAdded) logWarn('ZIP 图片数与采集计数不一致，可能存在重复覆盖或遗漏');

      const notes = [];
      // 统计前先去重：同一模型的多条失败记录合并，未完成项不重复计数
      mergeResultArrays(failed, skipped);
      if (failed.length) notes.push(`失败 ${failed.length} 项`);
      if (skipped.length) notes.push(`跳过 ${skipped.length} 项`);

      // 失败项重试：结果加入打包队列，不自动下载，由用户决定何时直接打包
      if (opts.retrying) {
        const queued = adoptPackQueue(zip, source, mode);
        setProgress(done, 0, queued ? `重试完成 · 打包队列共 ${packQueue.count} 张` : '重试失败 · 暂无可打包内容');
        logInfo(`重试结束：本次生成 ${done} 张，剩余失败 ${failed.length} 项，跳过 ${skipped.length} 项${queued ? '；结果已在打包队列中' : ''}`);
        setRunResult(failed, skipped);
        return { started: true, cancelled: false };
      }

      // 有未完成项：不自动下载，结果暂存打包队列，等待用户重试或「直接打包」
      if (failed.length || skipped.length) {
        clearFailure(); // 操作本身已成功完成，关闭旧的失败提示
        const queued = adoptPackQueue(zip, source, mode);
        const tail = `完成${notes.length ? '（' + notes.join('，') + '）' : ''}`;
        setProgress(done, 0, queued ? `${tail} · 结果待打包` : `${tail} · 暂无可打包内容，请重试失败项`);
        logInfo(`批量完成：共生成 ${done} 张，角色 ${pending.length} 个，失败 ${failed.length} 项，卡顿跳过 ${skipped.length} 项${queued ? '；结果已加入打包队列' : '；暂无可打包内容'}`);
        if (failed.length) console.warn('[表情差分助手] 失败项：', failed);
        if (skipped.length) console.warn('[表情差分助手] 因卡顿跳过的服装：', skipped);
        setRunResult(failed, skipped);
        return { started: true, cancelled: false };
      }

      setProgress(done, 0, '正在打包 ZIP …');
      const out = await zip.generateAsync({ type: 'blob' });
      downloadBlob(out, '勾选角色服装差分.zip');
      setProgress(done, 0, '完成');
      logInfo(`批量完成：共生成 ${done} 张，角色 ${pending.length} 个，全部成功`);
      clearFailure();
      setRunResult(failed, skipped);
      return { started: true, cancelled: false };
    } catch (err) {
      const cancelled = !!(err && (err.message === 'Cancelled' || err.name === 'AbortError'));
      if (!cancelled) {
        const msg = err && err.message ? err.message : String(err);
        console.error('[表情差分助手]', err);
        // 失败提示与「重试」按钮相邻展示；单项重试由清单自身负责
        if (!opts.retrying) showFailure('批量生成失败：' + msg, retryRun, '批量生成');
      }
      if (opts.retrying) {
        // 重试被终止：已新增的部分仍保留在打包队列
        adoptPackQueue(zip, source, mode);
        setProgress(done, 0, '重试已终止');
      } else {
        // 终止时把已生成的部分也打包下载
        let packaged = false;
        try {
          if (Object.keys(zip.files).length) {
            setProgress(done, 0, '正在打包已生成的部分…');
            const out = await zip.generateAsync({ type: 'blob' });
            downloadBlob(out, '勾选角色服装差分_部分.zip');
            packaged = true;
          }
        } catch {
          /* 忽略打包失败 */
        }
        setProgress(done, 0, packaged ? '已终止 · 部分结果已导出' : '已终止');
      }
      setRunResult(failed, skipped);
      return { started: true, cancelled: !!(err && (err.message === 'Cancelled' || err.name === 'AbortError')) };
    } finally {
      clearInterval(progTimer);
      watchdog.stop();
      stopKeepAlive();
      releaseHeldSS();
      releaseWakeLock();
      try { readPageState()?.handle?.internalReset?.(); } catch { /* 忽略 */ }
      run.active = false;
      run.paused = false;
      run.currentModel = '';
      run.currentStep = '';
      run.ac = null;
      setSiteBatchButtonDisabled(false);
      // 运行中渲染的重试按钮是禁用态，结束后重新渲染以恢复可点
      if (failed.length || skipped.length) setRunResult(failed, skipped);
      refreshPackBar();
      setTimeout(() => { if (!run.active) setRunningUI(false); }, 1200);
    }
  }

  /* ============================ 面板 UI ============================ */

  const ui = {};
  const LS_KEY = 'edp.panel.v3';

  function loadPrefs() {
    try {
      return JSON.parse(localStorage.getItem(LS_KEY)) || {};
    } catch {
      return {};
    }
  }

  function savePrefs() {
    try {
      const rect = ui.host.getBoundingClientRect();
      localStorage.setItem(
        LS_KEY,
        JSON.stringify({
          zip: ui.optZip.checked,
          fast: ui.optFast.checked,
          delay: Number(ui.optDelay.value) || 0.01,
          plain: ui.optPlain.checked,
          zoom: ui.optZoom.checked,
          autoRetry: ui.optAutoRetry.checked,
          composeMode,
          mirrorH: !!(ui.mirrorH && ui.mirrorH.checked),
          mirrorV: !!(ui.mirrorV && ui.mirrorV.checked),
          outW: ui.optOutW.value,
          outH: ui.optOutH.value,
          scope: ui.scopeSel.value,
          collapsed: ui.panel.classList.contains('collapsed'),
          x: Math.round(rect.left),
          y: Math.round(rect.top),
          pv: pvPos,
          mb: mbPos,
          mbHidden: !!(ui.motionBar && ui.motionBar.classList.contains('hidden')),
          mbCollapsed: !!(ui.motionBar && ui.motionBar.classList.contains('collapsed')),
        })
      );
    } catch {
      /* 忽略 */
    }
  }

  const SCOPE_VALUES = ['cur_cur', 'cur_alle', 'alle_cur', 'all'];

  // 范围选择改为四个常驻按钮；隐藏的 select 继续作为唯一状态源，兼容旧逻辑与偏好存储。
  function syncScopeUI() {
    if (!ui.scopeSel || !ui.scopeBtns) return;
    const v = ui.scopeSel.value;
    const disabled = !!ui.scopeSel.disabled;
    ui.scopeBtns.forEach((b) => {
      b.classList.toggle('on', b.dataset.scope === v);
      b.disabled = disabled;
    });
  }

  function selectScope(v) {
    if (!ui.scopeSel || ui.scopeSel.disabled || !SCOPE_VALUES.includes(v)) return;
    ui.scopeSel.value = v;
    syncScopeUI();
    ui.scopeSel.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function mountPanel() {
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483000;';
    // 跟随站点明暗主题
    const syncTheme = () => {
      try {
        const de = document.documentElement;
        const dark = de.classList.contains('dark') || document.body.classList.contains('dark') || de.getAttribute('data-theme') === 'dark';
        host.classList.toggle('dark', dark);
      } catch {
        /* 忽略 */
      }
    };
    syncTheme();
    try {
      const themeObs = new MutationObserver(syncTheme);
      themeObs.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme'] });
      themeObs.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    } catch {
      /* 忽略 */
    }
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>
        :host {
          all: initial;
          --edp-accent: #E5004F;
          --edp-accent-soft: rgba(229,0,79,.08);
          --edp-accent-line: rgba(229,0,79,.24);
          --edp-bg: rgba(255,255,255,.94);
          --edp-card: #ffffff;
          --edp-text: #2b2b33;
          --edp-muted: #6b7280;
          --edp-line: rgba(0,0,0,.07);
          --edp-soft: rgba(0,0,0,.04);
          --edp-shadow: 0 12px 32px rgba(31,28,37,.14), 0 2px 8px rgba(31,28,37,.06);
        }
        :host(.dark) {
          --edp-accent: #ff76a7;
          --edp-accent-soft: rgba(255,118,167,.13);
          --edp-accent-line: rgba(255,118,167,.32);
          --edp-bg: rgba(31,28,37,.95);
          --edp-card: #2a2732;
          --edp-text: #e8e6ee;
          --edp-muted: #a8a4b3;
          --edp-line: rgba(255,255,255,.1);
          --edp-soft: rgba(255,255,255,.06);
          --edp-shadow: 0 14px 38px rgba(0,0,0,.5), 0 2px 8px rgba(0,0,0,.3);
        }
        * { box-sizing: border-box; font-family: 'HarmonyOS Sans SC', 'Source Han Sans SC', 'Noto Sans SC', 'PingFang SC', 'Microsoft YaHei', system-ui, -apple-system, sans-serif; }
        .panel { width: min(300px, calc(100vw - 32px)); max-height: calc(100vh - 32px); display:flex; flex-direction:column;
          border-radius: 16px; background: var(--edp-bg); color: var(--edp-text);
          border:1px solid var(--edp-line); box-shadow: var(--edp-shadow); overflow:hidden; backdrop-filter: blur(10px); }
        .hd { display:flex; align-items:center; gap:8px; padding:11px 12px; cursor:move; user-select:none;
          background: var(--edp-accent-soft); border-bottom:1px solid var(--edp-line); }
        .hd b { font-size:13px; color:var(--edp-accent); font-weight:700; letter-spacing:.02em; }
        .dot { width:8px; height:8px; border-radius:50%; background:var(--edp-accent); flex:none; box-shadow:0 0 0 3px var(--edp-accent-soft); }
        .sp { flex:1; }
        .mini { border:none; background:var(--edp-soft); color:var(--edp-accent); width:22px; height:22px; border-radius:7px;
          cursor:pointer; font-size:13px; line-height:1; transition:background .15s ease; }
        .mini:hover { background:var(--edp-accent-soft); }
        .mini.wide { width:auto; padding:0 8px; font-size:10px; font-weight:700; }
        .bd { padding:12px; display:flex; flex-direction:column; gap:7px; min-height:0; overflow-y:auto; overflow-x:hidden; }
        .collapsed .bd { display:none; }
        .bd::-webkit-scrollbar { width:6px; }
        .bd::-webkit-scrollbar-thumb { background:var(--edp-accent-line); border-radius:999px; }
        .status { font-size:11px; line-height:1.5; color:var(--edp-muted); background:var(--edp-soft); border:1px solid var(--edp-line);
          border-radius:10px; padding:7px 9px; word-break:break-all; }
        .opts { display:flex; flex-direction:column; gap:5px; font-size:12px; color:var(--edp-text); }
        .opts label { display:flex; align-items:center; gap:8px; min-height:28px; cursor:pointer; }
        .opts input[type=checkbox] { width:15px; height:15px; margin:0; flex:none; accent-color: var(--edp-accent); cursor:pointer; }
        .field-row { display:grid; grid-template-columns:auto minmax(0,1fr); align-items:center; gap:8px; color:var(--edp-muted); }
        .field-label { white-space:nowrap; }
        .size-inputs { display:grid; grid-template-columns:minmax(0,1fr) auto minmax(0,1fr) auto; align-items:center; gap:6px; }
        .size-inputs .num { width:100%; }
        .size-inputs .u { color:var(--edp-muted); font-size:11px; }
        .size-presets { display:grid; grid-template-columns:repeat(4, minmax(0,1fr)); gap:6px; }
        .size-presets button { width:100%; height:28px; border:1px solid var(--edp-accent-line); background:var(--edp-card);
          color:var(--edp-muted); border-radius:8px; font-size:11px; font-weight:600; cursor:pointer; transition:all .15s ease; }
        .size-presets button:hover { color:var(--edp-accent); background:var(--edp-accent-soft); }
        .size-presets button.on { color:#fff; background:#E5004F; border-color:#E5004F; }
        .num { width:56px; height:28px; border:1px solid var(--edp-accent-line); border-radius:8px; padding:0 7px;
          font-size:12px; color:var(--edp-text); background:var(--edp-card); transition:border-color .15s ease, box-shadow .15s ease; }
        .num.sm { width:100%; height:28px; font-size:11px; padding:0 6px; }
        .check-grid { display:grid; grid-template-columns:repeat(2, minmax(0,1fr)); gap:6px 10px; }
        .opts .check-grid label { min-height:24px; }
        .opts .check-wide { min-height:28px; }
        .num::-webkit-outer-spin-button, .num::-webkit-inner-spin-button { -webkit-appearance:none; margin:0; }
        .num { appearance:textfield; -moz-appearance:textfield; }
        .num:focus { outline:none; border-color:var(--edp-accent); box-shadow:0 0 0 3px var(--edp-accent-soft); }
        .compose-panel { display:flex; flex-direction:column; gap:6px; border:1px solid var(--edp-line); border-radius:11px;
          padding:8px; background:var(--edp-soft); }
        .compose-panel.dim { opacity:.65; }
        .compose-modes { display:grid; grid-template-columns:repeat(4, minmax(0,1fr)); gap:5px; }
        .compose-modes button { width:100%; height:28px; border:1px solid var(--edp-accent-line); background:var(--edp-card);
          color:var(--edp-muted); border-radius:8px; padding:0 2px; font-size:11px; cursor:pointer; transition:all .15s ease; }
        .compose-modes button.on { background:var(--edp-accent); color:#fff; border-color:var(--edp-accent); font-weight:700; }
        .compose-modes button:disabled { opacity:.45; cursor:not-allowed; }
        .compose-range { display:flex; flex-direction:column; gap:4px; font-size:11px; color:var(--edp-text); }
        .compose-range span { display:flex; justify-content:space-between; align-items:center; }
        .compose-range input[type=range] { width:100%; margin:0; accent-color:var(--edp-accent); cursor:pointer; }
        .compose-range input[type=range]:disabled { opacity:.45; cursor:not-allowed; }
        .compose-mirror { display:grid; grid-template-columns:repeat(2, minmax(0,1fr)); gap:8px; font-size:11px; color:var(--edp-text); }
        .compose-mirror label { display:flex; align-items:center; gap:5px; cursor:pointer; }
        .compose-mirror input { width:14px; height:14px; margin:0; flex:none; accent-color:var(--edp-accent); cursor:pointer; }
        .compose-preview { display:flex; justify-content:center; align-items:center; width:100%; min-height:72px; padding:4px;
          border:1px dashed var(--edp-line); border-radius:9px;
          background: repeating-conic-gradient(rgba(127,127,127,.12) 0% 25%, transparent 0% 50%) 50% / 12px 12px; }
        .compose-preview canvas { display:block; max-width:100%; max-height:210px; border-radius:6px; }
        .act { border:none; border-radius:999px; height:38px; padding:0 14px; font-size:13px; font-weight:700; cursor:pointer;
          transition: transform .12s ease, box-shadow .12s ease; }
        .act:active { transform: scale(.975); }
        .act:disabled { opacity:.45; cursor:not-allowed; }
        .primary { background:#E5004F; color:#fff; box-shadow:0 6px 16px rgba(229,0,79,.28); }
        .primary:hover:not(:disabled) { box-shadow:0 9px 22px rgba(229,0,79,.4); }
        .secondary { background:transparent; color:var(--edp-accent); border:1.5px dashed var(--edp-accent-line); }
        .secondary:hover:not(:disabled) { background:var(--edp-accent-soft); }
        .ghost { background:var(--edp-card); color:var(--edp-muted); border:1px solid var(--edp-line); border-radius:12px; height:32px;
          font-size:12px; font-weight:600; }
        .ghost:hover:not(:disabled) { color:var(--edp-accent); border-color:var(--edp-accent-line); background:var(--edp-accent-soft); }
        .scope-row { display:flex; gap:8px; align-items:stretch; }
        .scope-grid { flex:1; min-width:0; display:grid; grid-template-columns:repeat(2, minmax(0,1fr)); gap:5px; }
        .scope-grid button { min-width:0; height:32px; padding:2px; border:1px solid var(--edp-line); border-radius:9px;
          background:var(--edp-card); color:var(--edp-muted); cursor:pointer; display:flex; flex-direction:column;
          align-items:center; justify-content:center; line-height:1.1; transition:all .15s ease; }
        .scope-grid button b { font-size:10px; font-weight:700; white-space:nowrap; }
        .scope-grid button small { font-size:9px; opacity:.75; }
        .scope-grid button:hover:not(:disabled) { border-color:var(--edp-accent-line); background:var(--edp-accent-soft); color:var(--edp-text); }
        .scope-grid button.on { background:var(--edp-accent); color:#fff; border-color:var(--edp-accent); }
        .scope-grid button.on small { opacity:.9; }
        .scope-grid button:disabled { opacity:.45; cursor:not-allowed; }
        .scope-row .act { flex:none; width:64px; }
        .danger { background:rgba(220,38,38,.1); color:#dc2626; font-size:12px; height:32px; border-radius:10px; }
        .btn-row { display:flex; gap:8px; }
        .btn-row .act { flex:1; }
        .warn { background:rgba(217,119,6,.12); color:#d97706; font-size:12px; height:32px; border-radius:10px; }
        .warn.paused { background:rgba(22,163,74,.14); color:#16a34a; }
        .preview-layer { position:fixed; left:16px; top:16px; bottom:16px; width:min(420px, calc(100vw - 32px));
          display:none; z-index:2147483001; }
        .preview-layer.open { display:block; }
        .preview-layer.right { left:auto; right:16px; }
        .pv-card { width:100%; height:100%; display:flex; flex-direction:column; background:var(--edp-bg);
          border:1px solid var(--edp-line); border-radius:16px; box-shadow:var(--edp-shadow);
          overflow:hidden; color:var(--edp-text); }
        .pv-hd { display:flex; align-items:center; gap:8px; padding:11px 14px; font-weight:700; color:var(--edp-accent);
          font-size:13px; background:var(--edp-accent-soft); border-bottom:1px solid var(--edp-line); }
        .preview { flex:1; min-height:0; overflow:auto; padding:10px; font-size:11px; color:var(--edp-muted); background:var(--edp-card); }
        @media (max-width: 760px) {
          .preview-layer, .preview-layer.right { left:8px; right:8px; width:auto; }
        }
        .pv-head { font-weight:700; color:var(--edp-accent); margin-bottom:8px; font-size:11px; }
        .pv-grid { display:grid; grid-template-columns:repeat(auto-fill, minmax(96px, 1fr)); gap:8px; }
        .pv-card { position:relative; display:flex; flex-direction:column; background:#f7efe4; border:1px solid rgba(0,0,0,.08);
          border-radius:9px; overflow:hidden; cursor:pointer; transition:box-shadow .12s ease, transform .12s ease; }
        .pv-card:hover { box-shadow:0 4px 14px rgba(0,0,0,.14); transform:translateY(-1px); }
        .pv-card.active { box-shadow:0 0 0 2px var(--edp-accent); }
        .pv-thumb { width:100%; aspect-ratio:1/1; display:flex; align-items:center; justify-content:center; background:#ffffff; overflow:hidden; }
        .pv-thumb img { width:100%; height:100%; object-fit:contain; display:block; }
        .pv-ph { color:#b9b0a0; font-size:12px; }
        .pv-label { padding:4px 3px; text-align:center; font-size:9px; line-height:1.25; color:#2b2b33; word-break:break-all;
          background:#f7efe4; }
        .pv-dl { position:absolute; top:4px; right:4px; border:none; background:rgba(255,255,255,.9); color:#6b7280; width:22px; height:22px;
          border-radius:7px; cursor:pointer; font-size:12px; line-height:1; padding:0; opacity:0; transition:opacity .12s ease, background .12s ease, color .12s ease; }
        .pv-card:hover .pv-dl { opacity:1; }
        .pv-dl:hover { background:var(--edp-accent); color:#fff; }
        .picker { position:fixed; inset:0; display:none; align-items:center; justify-content:center;
          background:rgba(15,12,20,.5); backdrop-filter: blur(3px); z-index:2; }
        .picker.open { display:flex; }
        .pk-card { width:380px; max-width:92vw; max-height:78vh; background:var(--edp-bg); border-radius:16px; display:flex; flex-direction:column;
          border:1px solid var(--edp-line); box-shadow:0 24px 56px rgba(0,0,0,.35); overflow:hidden; color:var(--edp-text); }
        .pk-hd { display:flex; align-items:center; gap:8px; padding:12px 14px; border-bottom:1px solid var(--edp-line);
          font-weight:700; color:var(--edp-accent); font-size:13px; background:var(--edp-accent-soft); }
        .pk-src { display:flex; gap:6px; padding:8px 12px; border-bottom:1px solid var(--edp-line); }
        .pk-src button { flex:1; border:1px solid var(--edp-accent-line); background:var(--edp-card); color:var(--edp-muted);
          border-radius:9px; padding:6px; font-size:12px; cursor:pointer; transition:all .15s ease; }
        .pk-src button.on { background:#E5004F; color:#fff; border-color:#E5004F; font-weight:600; }
        .pk-tools { display:flex; gap:6px; padding:6px 12px; border-bottom:1px solid var(--edp-line); }
        .pk-tools button { flex:1; border:none; background:var(--edp-soft); color:var(--edp-muted); border-radius:7px; padding:5px;
          font-size:11px; cursor:pointer; transition:color .15s ease, background .15s ease; }
        .pk-tools button:hover { color:var(--edp-accent); background:var(--edp-accent-soft); }
        .pk-list { flex:1; overflow:auto; padding:6px 12px; font-size:12px; }
        .pk-char { padding:5px 0; border-bottom:1px dashed var(--edp-line); }
        .pk-char-hd { display:flex; align-items:center; gap:6px; padding:3px 4px; margin:0 -4px; border-radius:8px;
          transition:background .12s ease; }
        .pk-char-hd:hover { background:var(--edp-accent-soft); }
        .pk-char-hd label { flex:1; display:flex; align-items:center; gap:7px; cursor:pointer; min-width:0; }
        .pk-char-hd input { width:14px; height:14px; margin:0; accent-color:var(--edp-accent); }
        .pk-char-hd .nm { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
        .pk-exp { border:none; background:var(--edp-soft); color:var(--edp-muted); border-radius:6px; padding:2px 7px; font-size:11px; cursor:pointer; }
        .pk-exp:hover { color:var(--edp-accent); background:var(--edp-accent-soft); }
        .pk-cos { display:none; padding:4px 0 3px 22px; flex-wrap:wrap; gap:4px 10px; }
        .pk-cos.open { display:flex; }
        .pk-cos label { display:flex; align-items:center; gap:4px; font-size:11px; color:var(--edp-muted); cursor:pointer;
          padding:2px 7px; border-radius:999px; background:var(--edp-soft); transition:background .12s ease, color .12s ease; }
        .pk-cos label:hover { background:var(--edp-accent-soft); color:var(--edp-accent); }
        .pk-cos input { width:13px; height:13px; margin:0; accent-color:var(--edp-accent); }
        .pk-sum { padding:6px 14px; font-size:11px; color:var(--edp-muted); border-top:1px solid var(--edp-line); text-align:right; }
        .pk-loading { color:var(--edp-muted); font-size:11px; padding:3px 0 3px 22px; }
        .pk-ft { display:flex; gap:8px; padding:10px 12px; border-top:1px solid var(--edp-line); }
        .pk-ft button { flex:1; border:none; border-radius:11px; height:38px; font-size:13px; font-weight:700; cursor:pointer; transition:filter .15s ease; }
        .pk-ok { background:#E5004F; color:#fff; box-shadow:0 4px 12px rgba(229,0,79,.3); }
        .pk-ok:hover:not(:disabled) { filter:brightness(1.06); }
        .pk-ok:disabled { opacity:.45; cursor:not-allowed; box-shadow:none; }
        .pk-cc { background:var(--edp-soft); color:var(--edp-muted); }
        .prog { display:none; flex-direction:column; gap:6px; border:1px solid var(--edp-accent-line); border-radius:11px; padding:9px; background:var(--edp-accent-soft); }
        .prog.open { display:flex; }
        .fail-bar { display:none; align-items:center; gap:8px; border:1px solid rgba(220,38,38,.35); border-radius:11px;
          padding:8px 9px; background:rgba(220,38,38,.06); }
        .fail-bar.open { display:flex; }
        .fb-main { flex:1; min-width:0; }
        .fb-title { font-size:10px; font-weight:700; color:#dc2626; letter-spacing:.02em; }
        .fb-text { margin-top:1px; font-size:11px; line-height:1.5; color:var(--edp-text); word-break:break-all; }
        .fb-retry { flex:none; border:none; border-radius:8px; background:#dc2626; color:#fff; font-size:11px; font-weight:700;
          padding:6px 12px; cursor:pointer; transition:filter .15s ease; }
        .fb-retry:hover:not(:disabled) { filter:brightness(1.06); }
        .fb-retry:disabled { opacity:.55; cursor:not-allowed; }
        .fb-retry.loading::before { content:''; display:inline-block; width:9px; height:9px; margin-right:5px;
          border:2px solid rgba(255,255,255,.45); border-top-color:#fff; border-radius:50%;
          animation:edp-spin .7s linear infinite; vertical-align:-1px; }
        @keyframes edp-spin { to { transform:rotate(360deg); } }
        .pk-error, .pv-error { display:flex; align-items:center; gap:8px; color:#dc2626; font-size:11px; line-height:1.5; }
        .pk-error { padding:6px 0 6px 2px; }
        .pv-error { padding:2px 0; }
        .pk-error span, .pv-error span { flex:1; min-width:0; word-break:break-all; }
        .result-detail { display:none; border:1px solid var(--edp-line); border-radius:11px; background:var(--edp-card); overflow:hidden; }
        .result-detail.open { display:block; }
        .rd-head { display:flex; align-items:center; gap:6px; padding:6px 9px; font-size:11px; font-weight:700;
          color:var(--edp-accent); background:var(--edp-accent-soft); border-bottom:1px solid var(--edp-line); }
        .rd-head .sp { flex:1; }
        .rd-body { max-height:170px; overflow:auto; padding:6px 9px; font-size:11px; line-height:1.6; color:var(--edp-muted); }
        .rd-foot { display:flex; padding:6px 9px; border-top:1px solid var(--edp-line); }
        .rd-all { flex:1; border:none; border-radius:8px; background:var(--edp-accent); color:#fff; font-size:11px;
          font-weight:700; height:26px; cursor:pointer; transition:filter .15s ease; }
        .rd-all:hover:not(:disabled) { filter:brightness(1.06); }
        .rd-all:disabled { opacity:.45; cursor:not-allowed; }
        .rd-sec { margin:2px 0 6px; }
        .rd-sec b { color:var(--edp-text); }
        .rd-item { display:flex; align-items:flex-start; gap:6px; word-break:break-all; }
        .rd-item .tx { flex:1; }
        .rd-item.bad { color:#dc2626; }
        .rd-item.skip { color:#d97706; }
        .rd-retry { flex:none; border:1px solid currentColor; background:transparent; color:inherit; border-radius:6px;
          padding:1px 6px; font-size:10px; line-height:1.4; cursor:pointer; opacity:.9; }
        .rd-retry:hover:not(:disabled) { background:var(--edp-accent-soft); }
        .rd-retry:disabled { opacity:.45; cursor:not-allowed; }
        .pack-bar { display:none; align-items:center; gap:8px; border:1px solid var(--edp-accent-line); border-radius:11px;
          padding:7px 9px; background:var(--edp-accent-soft); font-size:11px; font-weight:700; color:var(--edp-accent); }
        .pack-bar.open { display:flex; }
        .pack-bar .sp { flex:1; }
        .pack-btn { border:none; border-radius:8px; background:var(--edp-accent); color:#fff; font-size:11px; font-weight:700;
          padding:5px 10px; cursor:pointer; transition:filter .15s ease; }
        .pack-btn:hover:not(:disabled) { filter:brightness(1.06); }
        .pack-btn:disabled { opacity:.5; cursor:not-allowed; }
        .rd-body::-webkit-scrollbar { width:6px; }
        .rd-body::-webkit-scrollbar-thumb { background:var(--edp-accent-line); border-radius:999px; }
        .bar { height:6px; border-radius:999px; background:var(--edp-soft); overflow:hidden; }
        .fill { height:100%; width:0%; background:var(--edp-accent); border-radius:999px; transition:width .3s ease; }
        .prog.indet .fill { width:40%; transition:none; animation:edpindet 1.2s ease-in-out infinite; }
        @keyframes edpindet { 0% { transform:translateX(-110%); } 100% { transform:translateX(360%); } }
        .ptext { font-size:11px; color:var(--edp-accent); font-weight:700; text-align:center; word-break:break-all; }
        .hint { font-size:10px; color:var(--edp-muted); text-align:left; }
        .pk-list::-webkit-scrollbar, .preview::-webkit-scrollbar { width:6px; }
        .pk-list::-webkit-scrollbar-thumb, .preview::-webkit-scrollbar-thumb { background:var(--edp-accent-line); border-radius:999px; }
        .panel-ft { flex:none; display:flex; align-items:center; justify-content:center; gap:6px;
          padding:7px 10px; border-top:1px solid var(--edp-line); background:var(--edp-card);
          font-size:10px; color:var(--edp-muted); }
        .collapsed .panel-ft { display:none; }
        .panel-ft a { color:var(--edp-muted); text-decoration:none; font-weight:700; letter-spacing:.01em; }
        .panel-ft a:hover { color:var(--edp-accent); text-decoration:underline; }
        .panel-ft .sep { opacity:.45; }
        .motion-bar { position:fixed; right:330px; bottom:16px; width:270px; z-index:2147483002; display:flex; flex-direction:column;
          border-radius:14px; background:var(--edp-bg); color:var(--edp-text); border:1px solid var(--edp-line);
          box-shadow:var(--edp-shadow); overflow:hidden; backdrop-filter:blur(10px); }
        .motion-bar.hidden { display:none; }
        .motion-bar .mb-hd { display:flex; align-items:center; gap:8px; padding:8px 10px; cursor:move; user-select:none;
          background:var(--edp-accent-soft); border-bottom:1px solid var(--edp-line); }
        .motion-bar .mb-hd b { font-size:12px; color:var(--edp-accent); font-weight:700; }
        .motion-bar .mb-bd { display:flex; flex-direction:column; gap:6px; padding:9px; }
        .motion-bar.collapsed .mb-bd { display:none; }
        .motion-bar .mb-sel { width:100%; height:30px; border:1px solid var(--edp-accent-line); border-radius:8px;
          background:var(--edp-card); color:var(--edp-text); font-size:11px; padding:0 6px; }
        .motion-bar .mb-btns { display:grid; grid-template-columns:1fr 1fr; gap:6px; }
        .motion-bar .mb-btns .act { height:30px; padding:0 8px; font-size:11px; border-radius:9px; }
        .motion-bar .mb-btns #mbPlay { grid-column:1 / -1; }
        @media (max-width:760px) { .motion-bar { right:16px; bottom:16px; width:min(270px, calc(100vw - 32px)); } }
      </style>
      <div class="panel" id="panel">
        <div class="hd" id="hd">
          <span class="dot"></span><b>表情差分助手</b><span class="sp"></span>
          <button class="mini" id="btnCollapse" title="收起/展开">–</button>
        </div>
        <div class="bd">
          <div class="status" id="status">正在检测模型…</div>
          <div class="opts">
            <div class="field-row">
              <span class="field-label">图片尺寸</span>
              <div class="size-inputs">
                <input type="number" id="optOutW" class="num" value="250" min="16" max="4096">
                <span class="op">×</span>
                <input type="number" id="optOutH" class="num" value="250" min="16" max="4096">
                <span class="u">px</span>
              </div>
            </div>
            <div class="size-presets" id="sizePresets">
              <button type="button" data-size="200">200×200</button>
              <button type="button" data-size="250">250×250</button>
              <button type="button" data-size="300">300×300</button>
              <button type="button" data-size="400">400×400</button>
            </div>
            <div class="check-grid">
              <label><input type="checkbox" id="optZip" checked> 打包成 ZIP</label>
              <label><input type="checkbox" id="optPlain" checked> 默认表情</label>
              <label><input type="checkbox" id="optZoom" checked> 自动构图</label>
              <label title="失败/卡顿/不完整项自动重试，最多 3 次"><input type="checkbox" id="optAutoRetry" checked> 自动重试失败</label>
            </div>
            <label class="check-wide"><input type="checkbox" id="optFast" checked> 快速生成（等待 <input type="number" id="optDelay" class="num" value="0.01" min="0.001" max="10" step="any"> 秒）</label>
          </div>
          <div class="compose-panel" id="composePanel">
            <div class="compose-modes" id="composeModes">
              <button type="button" data-mode="avatar" title="头部特写：发顶到下巴，约 22% 全身高；帽子可超出画框">头像</button>
              <button type="button" data-mode="half" class="on" title="胸像：发顶到胸下缘，按当前模型身高比例实测；帽子可超出画框">胸像</button>
              <button type="button" data-mode="halfbody" title="半身像：发顶到腰胯，固定 50% 截取比例；可用滑块微调">半身像</button>
              <button type="button" data-mode="full" title="全身像：完整人物，100% 截取；滑块往下拖可裁剪">全身像</button>
            </div>
            <label class="compose-range" title="可见身高占全身高（头顶→脚底）的百分比；默认位置即标准取景">
              <span>截取比例 <b id="composeRatioVal">50%</b></span>
              <input type="range" id="composeRatio" min="0" max="100" step="1" value="50">
            </label>
            <div class="compose-mirror">
              <label><input type="checkbox" id="mirrorH"> 水平左右镜像</label>
              <label><input type="checkbox" id="mirrorV"> 垂直上下镜像</label>
            </div>
            <div class="compose-preview"><canvas id="composeCanvas" width="120" height="120"></canvas></div>
          </div>
          <button class="act primary" id="btnSmart">智能匹配并生成</button>
          <button class="act secondary" id="btnPickChars">选择角色 / 服装</button>
          <div class="scope-row">
            <div class="scope-grid" id="scopeBtns" role="group" aria-label="生成范围（快捷键 1-4）">
              <button type="button" data-scope="cur_cur" title="当前动作 × 当前表情（快捷键 1）"><b>当前×当前</b><small></small></button>
              <button type="button" data-scope="cur_alle" title="当前动作 × 全部表情（快捷键 2）"><b>当前×全部</b><small></small></button>
              <button type="button" data-scope="alle_cur" title="全部动作 × 当前表情（快捷键 3）"><b>全部×当前</b><small></small></button>
              <button type="button" data-scope="all" title="全部动作 × 全部表情（快捷键 4）"><b>全部×全部</b><small></small></button>
            </div>
            <select id="scopeSel" class="sel" hidden tabindex="-1">
              <option value="cur_cur" selected>当前动作 × 当前表情</option>
              <option value="cur_alle">当前动作 × 全部表情</option>
              <option value="alle_cur">全部动作 × 当前表情</option>
              <option value="all">全部动作 × 全部表情</option>
            </select>
            <button class="act ghost" id="btnScope">下载</button>
          </div>
          <button class="act ghost" id="btnPreview">预览匹配效果</button>
          <div class="prog" id="prog">
            <div class="bar"><div class="fill" id="progFill"></div></div>
            <div class="ptext" id="progText"></div>
            <div class="btn-row">
              <button class="act warn" id="btnPause">暂停</button>
              <button class="act danger" id="btnCancel">终止</button>
            </div>
          </div>
          <div class="fail-bar" id="failBar">
            <div class="fb-main">
              <div class="fb-title" id="failTitle">操作失败</div>
              <div class="fb-text" id="failText"></div>
            </div>
            <button class="fb-retry" id="failRetry" title="以相同参数重试">重试</button>
          </div>
          <div class="result-detail" id="resultDetail">
            <div class="rd-head">本次未完成项<span class="sp"></span>
              <button class="mini" id="rdCopy" title="复制清单">⧉</button>
              <button class="mini" id="rdClose" title="关闭">×</button>
            </div>
            <div class="rd-body" id="rdBody"></div>
            <div class="rd-foot">
              <button class="rd-all" id="rdRetryAll">↻ 重试全部未完成项</button>
            </div>
          </div>
          <div class="pack-bar" id="packBar">
            <span id="packInfo">待打包 0 张</span>
            <span class="sp"></span>
            <button class="pack-btn" id="packBtn" title="下载队列全部结果为 ZIP">直接打包</button>
          </div>
        </div>
        <div class="panel-ft" id="panelFt">
          <a href="https://github.com/kvassjuice/bandori-live2d-expression-diff" target="_blank" rel="noopener noreferrer" title="GitHub 仓库">GitHub</a>
          <span class="sep">·</span>
          <a href="https://greasyfork.org/zh-CN/scripts/609232" target="_blank" rel="noopener noreferrer" title="Greasy Fork 分发页">Greasy Fork</a>
          <span class="sep">·</span>
          <a href="https://openuserjs.org/scripts/kvassjuice/BanG_Dream!_Live2D_%E5%B7%AE%E5%88%86%E5%8A%A9%E6%89%8B%EF%BC%9A%E5%8A%A8%E4%BD%9C%C3%97%E8%A1%A8%E6%83%85%E6%89%B9%E9%87%8F%E5%8C%B9%E9%85%8D" target="_blank" rel="noopener noreferrer" title="OpenUserJS 分发页">OpenUserJS</a>
        </div>
      </div>
      <div class="motion-bar" id="motionBar">
        <div class="mb-hd" id="mbHd">
          <span class="dot"></span><b>动作控制</b><span class="sp"></span>
          <button class="mini" id="mbRefresh" title="刷新动作列表并跟随当前动作">↻</button>
          <button class="mini" id="mbToggle" title="收起/展开">–</button>
        </div>
        <div class="mb-bd" id="mbBd">
          <select class="mb-sel" id="mbMotion" title="选择要播放的模型动作"></select>
          <div class="mb-btns">
            <button type="button" class="act primary" id="mbPlay" data-tip="播放选中的模型动作">▶ 播放动作</button>
            <button type="button" class="act secondary" id="mbPause" data-tip="暂停/继续模型动作">⏸ 暂停</button>
            <button type="button" class="act secondary" id="mbShot" data-tip="按当前构图截取模型当前帧并下载 PNG">📷 截当前帧</button>
          </div>
        </div>
      </div>
      <div class="picker" id="picker">
        <div class="pk-card">
          <div class="pk-hd">选择角色 / 服装<span class="sp" style="flex:1"></span>
            <button class="mini" id="pkClose" title="关闭">×</button>
          </div>
          <div class="pk-src" id="pkSrc">
            <button data-src="gbp">Girls Band Party</button>
            <button data-src="ournotes">Our Notes</button>
          </div>
          <div class="pk-src" id="pkMode">
            <button data-mode="smart" class="on">智能匹配</button>
            <button data-mode="full">全部表情</button>
          </div>
          <div class="pk-tools">
            <button id="pkAll">全选</button>
            <button id="pkNone">清空</button>
            <button id="pkRefresh">刷新列表</button>
          </div>
          <div class="pk-list" id="pkList"></div>
          <div class="pk-sum" id="pkSum"></div>
          <div class="pk-ft">
            <button class="pk-cc" id="pkCancel">取消</button>
            <button class="pk-ok" id="pkOk">开始下载</button>
          </div>
        </div>
      </div>
      <div class="preview-layer" id="previewLayer">
        <div class="pv-card">
          <div class="pv-hd">预览匹配效果<span class="sp"></span>
            <button class="mini" id="pvClose" title="关闭">×</button>
          </div>
          <div class="preview" id="preview"></div>
        </div>
      </div>`;
    document.body.appendChild(host);

    ui.host = host;
    ui.panel = root.getElementById('panel');
    ui.status = root.getElementById('status');
    ui.btnSmart = root.getElementById('btnSmart');
    ui.scopeSel = root.getElementById('scopeSel');
    ui.scopeBtns = Array.from(root.querySelectorAll('#scopeBtns button'));
    ui.btnScope = root.getElementById('btnScope');
    ui.btnPreview = root.getElementById('btnPreview');
    ui.btnPickChars = root.getElementById('btnPickChars');
    ui.picker = root.getElementById('picker');
    ui.pkList = root.getElementById('pkList');
    ui.pkSum = root.getElementById('pkSum');
    ui.pkSrc = root.getElementById('pkSrc');
    ui.pkMode = root.getElementById('pkMode');
    ui.pkOk = root.getElementById('pkOk');
    ui.pkPick = { source: null, chars: [], loading: false, mode: 'smart' };
    document.addEventListener('keydown', (ev) => {
      // 只响应真实按键：内部关闭下拉时会派发合成的 Escape，不能误关选择器
      if (ev.isTrusted && ev.key === 'Escape' && ui.picker.classList.contains('open')) closePicker();
      // 数字键 1-4 快速切换范围：仅在面板可见且焦点不在输入控件时生效
      if (!ev.isTrusted || ev.ctrlKey || ev.metaKey || ev.altKey) return;
      if (!ui.panel || ui.panel.classList.contains('collapsed')) return;
      const target = ev.target;
      const tag = target && target.tagName ? target.tagName.toLowerCase() : '';
      if (['input', 'textarea', 'select'].includes(tag) || (target && target.isContentEditable)) return;
      if (!ui.panel.contains(target) && target !== document.body && target !== document.documentElement) return;
      const idx = ['1', '2', '3', '4'].indexOf(ev.key);
      if (idx >= 0 && ui.scopeSel && !ui.scopeSel.disabled) {
        selectScope(SCOPE_VALUES[idx]);
        ev.preventDefault();
      }
    });
    ui.preview = root.getElementById('preview');
    ui.previewLayer = root.getElementById('previewLayer');
    ui.prog = root.getElementById('prog');
    ui.progFill = root.getElementById('progFill');
    ui.progText = root.getElementById('progText');
    ui.btnCancel = root.getElementById('btnCancel');
    ui.btnPause = root.getElementById('btnPause');
    ui.resultDetail = root.getElementById('resultDetail');
    ui.rdBody = root.getElementById('rdBody');
    ui.rdRetryAll = root.getElementById('rdRetryAll');
    ui.failBar = root.getElementById('failBar');
    ui.failText = root.getElementById('failText');
    ui.failBtn = root.getElementById('failRetry');
    ui.packBar = root.getElementById('packBar');
    ui.packInfo = root.getElementById('packInfo');
    ui.packBtn = root.getElementById('packBtn');
    ui.optZip = root.getElementById('optZip');
    ui.optFast = root.getElementById('optFast');
    ui.optDelay = root.getElementById('optDelay');
    ui.optPlain = root.getElementById('optPlain');
    ui.optZoom = root.getElementById('optZoom');
    ui.optAutoRetry = root.getElementById('optAutoRetry');
    ui.composePanel = root.getElementById('composePanel');
    ui.composeModes = root.getElementById('composeModes');
    ui.composeRatio = root.getElementById('composeRatio');
    ui.composeRatioVal = root.getElementById('composeRatioVal');
    ui.mirrorH = root.getElementById('mirrorH');
    ui.mirrorV = root.getElementById('mirrorV');
    ui.composeCanvas = root.getElementById('composeCanvas');
    ui.optOutW = root.getElementById('optOutW');
    ui.optOutH = root.getElementById('optOutH');
    ui.sizePresets = root.getElementById('sizePresets');
    ui.motionBar = root.getElementById('motionBar');
    ui.mbHd = root.getElementById('mbHd');
    ui.mbMotion = root.getElementById('mbMotion');
    ui.mbPlay = root.getElementById('mbPlay');
    ui.mbPause = root.getElementById('mbPause');
    ui.mbShot = root.getElementById('mbShot');
    ui.mbRefresh = root.getElementById('mbRefresh');
    ui.mbToggle = root.getElementById('mbToggle');
    const syncSizePresets = () => {
      if (!ui.sizePresets) return;
      const w = ui.optOutW.value;
      const h = ui.optOutH.value;
      Array.from(ui.sizePresets.querySelectorAll('button')).forEach((b) => {
        const s = b.getAttribute('data-size');
        b.classList.toggle('on', s === w && s === h);
      });
    };

    // 恢复偏好
    const prefs = loadPrefs();
    if (typeof prefs.zip === 'boolean') ui.optZip.checked = prefs.zip;
    if (typeof prefs.fast === 'boolean') ui.optFast.checked = prefs.fast;
    if (prefs.delay) {
      let d = prefs.delay > 20 ? prefs.delay / 1000 : Number(prefs.delay);
      if (!Number.isFinite(d)) d = 0.01;
      ui.optDelay.value = String(clamp(d, 0.001, 10));
    }
    if (typeof prefs.plain === 'boolean') ui.optPlain.checked = prefs.plain;
    if (typeof prefs.zoom === 'boolean') ui.optZoom.checked = prefs.zoom;
    if (typeof prefs.autoRetry === 'boolean') ui.optAutoRetry.checked = prefs.autoRetry;
    if (['avatar', 'half', 'halfbody', 'full'].includes(prefs.composeMode)) composeMode = prefs.composeMode;
    if (typeof prefs.mirrorH === 'boolean') ui.mirrorH.checked = prefs.mirrorH;
    if (typeof prefs.mirrorV === 'boolean') ui.mirrorV.checked = prefs.mirrorV;
    if (prefs.outW) ui.optOutW.value = prefs.outW;
    if (prefs.outH) ui.optOutH.value = prefs.outH;
    if (SCOPE_VALUES.includes(prefs.scope)) ui.scopeSel.value = prefs.scope;
    syncScopeUI();
    syncSizePresets();
    syncComposeUI();
    syncComposePreviewSize();
    scheduleComposePreview();
    if (Number.isFinite(prefs.x) && Number.isFinite(prefs.y)) {
      host.style.right = 'auto';
      host.style.bottom = 'auto';
      host.style.left = `${clamp(prefs.x, 0, window.innerWidth - 60)}px`;
      host.style.top = `${clamp(prefs.y, 0, window.innerHeight - 40)}px`;
    }
    if (prefs.pv && Number.isFinite(prefs.pv.x) && Number.isFinite(prefs.pv.y) && Number.isFinite(prefs.pv.w) && Number.isFinite(prefs.pv.h)) {
      pvPos = { x: prefs.pv.x, y: prefs.pv.y, w: prefs.pv.w, h: prefs.pv.h };
    }
    if (prefs.mb && Number.isFinite(prefs.mb.x) && Number.isFinite(prefs.mb.y)) {
      mbPos = { x: prefs.mb.x, y: prefs.mb.y, w: prefs.mb.w || 270 };
    }
    if (prefs.mbHidden) ui.motionBar.classList.add('hidden');
    if (prefs.mbCollapsed) ui.motionBar.classList.add('collapsed');
    if (prefs.collapsed) {
      ui.panel.classList.add('collapsed');
      root.getElementById('btnCollapse').textContent = '+';
    }
    if (typeof window.JSZip === 'undefined') {
      ui.optZip.checked = false;
      ui.optZip.disabled = true;
      ui.optZip.parentElement.title = 'JSZip 加载失败，将逐张下载';
    }

    // 事件
    ui.btnSmart.addEventListener('click', () => {
      runBatch().catch((e) => {
        const msg = e && e.message ? e.message : String(e);
        logWarn('智能匹配并生成异常：' + msg);
        showFailure('生成失败：' + msg, () => runBatch(), '智能匹配并生成');
      });
    });
    ui.btnScope.addEventListener('click', () => {
      runScope().catch((e) => {
        const msg = e && e.message ? e.message : String(e);
        logWarn('范围下载异常：' + msg);
        showFailure('下载失败：' + msg, () => runScope(), '范围下载');
      });
    });
    ui.btnCancel.addEventListener('click', () => run.ac && run.ac.abort());
    ui.btnPause.addEventListener('click', () => {
      if (!run.active) return;
      run.paused = !run.paused;
      setPauseUI(run.paused);
      if (run.paused) ui.progText.textContent = '已暂停，点「继续」从断点恢复';
    });
    ui.btnPreview.addEventListener('click', () => {
      togglePreview().catch((e) => setPreviewError('预览失败：' + (e && e.message ? e.message : e)));
    });
    // 预览浮层：关闭按钮
    root.getElementById('pvClose').addEventListener('click', () => closePreview());
    ui.btnPickChars.addEventListener('click', () => {
      openPicker().catch((e) => logWarn('打开选择器异常：' + (e && e.message ? e.message : e)));
    });
    // 未完成项清单：关闭 / 复制
    root.getElementById('rdClose').addEventListener('click', () => hideRunResult());
    root.getElementById('rdCopy').addEventListener('click', async () => {
      const btn = root.getElementById('rdCopy');
      if (!ui.rdBody) return;
      const lines = [];
      ui.rdBody.querySelectorAll('.rd-sec').forEach((sec) => {
        const head = sec.querySelector('b');
        if (head) lines.push(head.textContent);
        sec.querySelectorAll('.rd-item').forEach((it) => {
          const tx = it.querySelector('.tx');
          lines.push((tx || it).textContent);
        });
      });
      const text = lines.join('\n');
      if (!text) return;
      let ok = false;
      try {
        await navigator.clipboard.writeText(text);
        ok = true;
      } catch {
        try {
          const ta = document.createElement('textarea');
          ta.value = text;
          ta.style.cssText = 'position:fixed;opacity:0;pointer-events:none;';
          document.body.appendChild(ta);
          ta.select();
          ok = document.execCommand('copy');
          ta.remove();
        } catch {
          ok = false;
        }
      }
      btn.textContent = ok ? '✓' : '×';
      btn.title = ok ? '已复制' : '复制失败，请手动选择';
      setTimeout(() => {
        btn.textContent = '⧉';
        btn.title = '复制清单';
      }, 1500);
    });
    // 打包队列：直接打包当前队列（失败项重试后会自动加入该队列）
    ui.packBtn.addEventListener('click', () => {
      packNow().catch((e) => {
        const msg = e && e.message ? e.message : String(e);
        logWarn('打包异常：' + msg);
        showFailure('打包失败：' + msg, () => packNow(), '直接打包');
      });
    });
    // 一键重试：相邻失败提示的重试按钮 + 结果清单的全部重试
    ui.failBtn.addEventListener('click', () => retryFailure());
    ui.rdRetryAll.addEventListener('click', () => {
      retryAllFailed().catch((e) => logWarn('一键重试异常：' + (e && e.message ? e.message : e)));
    });
    ui.sizePresets.querySelectorAll('button').forEach((b) => {
      b.addEventListener('click', () => {
        const s = b.getAttribute('data-size');
        ui.optOutW.value = s;
        ui.optOutH.value = s;
        syncSizePresets();
        syncComposePreviewSize();
        scheduleComposePreview();
        savePrefs();
      });
    });
    // 选择器事件
    root.getElementById('pkClose').addEventListener('click', closePicker);
    root.getElementById('pkCancel').addEventListener('click', closePicker);
    ui.picker.addEventListener('click', (ev) => {
      if (ev.target === ui.picker) closePicker();
    });
    ui.pkOk.addEventListener('click', () => startPickerDownload());
    ui.pkSrc.querySelectorAll('button').forEach((b) => {
      b.addEventListener('click', () => loadPickerChars(b.getAttribute('data-src')));
    });
    ui.pkMode.querySelectorAll('button').forEach((b) => {
      b.addEventListener('click', () => {
        ui.pkPick.mode = b.getAttribute('data-mode');
        ui.pkMode.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
      });
    });
    root.getElementById('pkAll').addEventListener('click', () => pickerSelectAll(true));
    root.getElementById('pkNone').addEventListener('click', () => pickerSelectAll(false));
    root.getElementById('pkRefresh').addEventListener('click', () => {
      if (ui.pkPick.loading) return;
      if (!ui.pkPick.source) {
        ui.pkList.innerHTML = '<div class="pk-loading">请选择来源：Girls Band Party 或 Our Notes</div>';
        return;
      }
      loadPickerChars(ui.pkPick.source);
    });
    root.getElementById('btnCollapse').addEventListener('click', () => {
      ui.panel.classList.toggle('collapsed');
      root.getElementById('btnCollapse').textContent = ui.panel.classList.contains('collapsed') ? '+' : '–';
      savePrefs();
      // 展开后立即刷新一次状态（收起期间跳过了重树扫描）
      if (!ui.panel.classList.contains('collapsed')) {
        refreshStatus();
        scheduleComposePreview();
      }
    });
    [ui.optZip, ui.optFast, ui.optDelay, ui.optPlain, ui.optZoom, ui.optAutoRetry, ui.optOutW, ui.optOutH, ui.scopeSel].forEach((el) => el.addEventListener('change', savePrefs));
    ui.scopeBtns.forEach((b) => b.addEventListener('click', () => selectScope(b.dataset.scope)));
    [ui.optOutW, ui.optOutH].forEach((el) =>
      el.addEventListener('change', () => {
        syncSizePresets();
        syncComposeUI();
        syncComposePreviewSize();
        scheduleComposePreview();
      })
    );
    // 构图模式 / 截取比例 / 镜像：即时生效并刷新预览
    ui.composeModes.querySelectorAll('button').forEach((b) => {
      b.addEventListener('click', () => {
        if (!ui.optZoom.checked) return;
        composeMode = b.getAttribute('data-mode') || 'half';
        // 点选模式：滑条立即重置为该模式在当前模型下的标准值，不记忆上次拖动
        ratioUserSet = false;
        composeRatioState = presetRatioForMode(composeMode, lastSil);
        syncComposeUI();
        savePrefs();
        scheduleComposePreview();
      });
    });
    ui.composeRatio.addEventListener('input', () => {
      if (ui.composeRatio.disabled) return;
      const v = clamp(parseFloat(ui.composeRatio.value) || 0, 0, 100);
      composeRatioState = v;
      ratioUserSet = true;
      ratioInputAt = performance.now();
      // 拖动过程中即时刷新读数（syncComposeUI 在滑块聚焦时不回写，避免打断拖动）
      if (ui.composeRatioVal) ui.composeRatioVal.textContent = `${Math.round(v)}%`;
      // 实时预览循环逐帧读取当前值，拖动过程零延迟同步
      scheduleComposePreview();
    });
    ui.composeRatio.addEventListener('change', savePrefs);
    [ui.mirrorH, ui.mirrorV].forEach((el) =>
      el.addEventListener('change', () => {
        savePrefs();
        scheduleComposePreview();
      })
    );
    ui.optZoom.addEventListener('change', () => {
      syncComposeUI();
      scheduleComposePreview();
    });
    [ui.optOutW, ui.optOutH].forEach((el) => el.addEventListener('change', syncSizePresets));
    // 自动重试开关：实时生效；开启时若存在上次遗留的未完成项，立即开始重试
    ui.optAutoRetry.addEventListener('change', () => {
      const on = ui.optAutoRetry.checked;
      logInfo(`自动重试生成失败内容已${on ? '开启' : '关闭'}（立即生效）`);
      if (on) maybeAutoRetryNow();
      else if (autoRetryActive) logInfo('自动重试将在当前模型处理完成后停止');
    });

    // 窗口尺寸变化：重算构图预览尺寸，保证面板内容始终完整可见
    window.addEventListener('resize', () => {
      syncComposePreviewSize();
      scheduleComposePreview();
    });
    // 拖拽
    const hd = root.getElementById('hd');
    let drag = null;
    hd.addEventListener('pointerdown', (ev) => {
      if (ev.target.closest('.mini')) return;
      if (!host.style.left) {
        const r = host.getBoundingClientRect();
        host.style.left = `${r.left}px`;
        host.style.top = `${r.top}px`;
        host.style.right = 'auto';
        host.style.bottom = 'auto';
      }
      drag = { dx: ev.clientX - host.offsetLeft, dy: ev.clientY - host.offsetTop };
      hd.setPointerCapture(ev.pointerId);
    });
    hd.addEventListener('pointermove', (ev) => {
      if (!drag) return;
      host.style.left = `${clamp(ev.clientX - drag.dx, 0, window.innerWidth - 60)}px`;
      host.style.top = `${clamp(ev.clientY - drag.dy, 0, window.innerHeight - 40)}px`;
    });
    hd.addEventListener('pointerup', () => {
      drag = null;
      savePrefs();
    });

    // 预览匹配浮层：按住标题栏可自由拖动，位置随偏好持久化
    const pvHd = root.querySelector('.pv-hd');
    if (pvHd) {
      pvHd.style.cursor = 'move';
      pvHd.style.userSelect = 'none';
      let pvDrag = null;
      pvHd.addEventListener('pointerdown', (ev) => {
        if (ev.target.closest('.mini')) return;
        const layer = ui.previewLayer;
        const r = layer.getBoundingClientRect();
        layer.style.left = `${r.left}px`;
        layer.style.top = `${r.top}px`;
        layer.style.right = 'auto';
        layer.style.bottom = 'auto';
        layer.style.width = `${r.width}px`;
        layer.style.height = `${r.height}px`;
        pvDrag = { dx: ev.clientX - r.left, dy: ev.clientY - r.top };
        pvHd.setPointerCapture(ev.pointerId);
      });
      pvHd.addEventListener('pointermove', (ev) => {
        if (!pvDrag) return;
        const nx = clamp(ev.clientX - pvDrag.dx, 0, window.innerWidth - 80);
        const ny = clamp(ev.clientY - pvDrag.dy, 0, window.innerHeight - 40);
        ui.previewLayer.style.left = `${nx}px`;
        ui.previewLayer.style.top = `${ny}px`;
      });
      pvHd.addEventListener('pointerup', () => {
        if (!pvDrag) return;
        pvDrag = null;
        const r = ui.previewLayer.getBoundingClientRect();
        pvPos = { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
        savePrefs();
      });
    }

    // 可拖拽动作控制条：按住标题栏自由拖动，位置随偏好持久化
    if (ui.mbHd) {
      ui.mbHd.style.cursor = 'move';
      ui.mbHd.style.userSelect = 'none';
      let mbDrag = null;
      ui.mbHd.addEventListener('pointerdown', (ev) => {
        if (ev.target.closest('.mini')) return;
        const bar = ui.motionBar;
        const r = bar.getBoundingClientRect();
        bar.style.left = `${r.left}px`;
        bar.style.top = `${r.top}px`;
        bar.style.right = 'auto';
        bar.style.bottom = 'auto';
        bar.style.width = `${r.width}px`;
        mbDrag = { dx: ev.clientX - r.left, dy: ev.clientY - r.top };
        ui.mbHd.setPointerCapture(ev.pointerId);
      });
      ui.mbHd.addEventListener('pointermove', (ev) => {
        if (!mbDrag) return;
        ui.motionBar.style.left = `${clamp(ev.clientX - mbDrag.dx, 0, window.innerWidth - 80)}px`;
        ui.motionBar.style.top = `${clamp(ev.clientY - mbDrag.dy, 0, window.innerHeight - 40)}px`;
      });
      ui.mbHd.addEventListener('pointerup', () => {
        if (!mbDrag) return;
        mbDrag = null;
        const r = ui.motionBar.getBoundingClientRect();
        mbPos = { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width) };
        savePrefs();
      });
    }
    if (ui.mbPlay) ui.mbPlay.addEventListener('click', () => playMotionBar());
    if (ui.mbPause) ui.mbPause.addEventListener('click', () => toggleMotionBarPause());
    if (ui.mbShot) ui.mbShot.addEventListener('click', () => captureMotionBarFrame());
    if (ui.mbRefresh) ui.mbRefresh.addEventListener('click', () => {
      mbState.modelKey = '';
      syncMotionBar();
    });
    if (ui.mbToggle) ui.mbToggle.addEventListener('click', () => {
      ui.motionBar.classList.toggle('collapsed');
      ui.mbToggle.textContent = ui.motionBar.classList.contains('collapsed') ? '+' : '–';
      savePrefs();
    });
  }

  // 预览匹配浮层位置：默认在主面板另一侧；用户拖动过则恢复拖动位置（可自由拖动）
  let pvPos = null;
  let mbPos = null;
  const mbState = { modelKey: '' };

  function motionBarBusy() {
    return !!(run.active || matching || previewBusy);
  }

  function syncMotionBar(stateArg) {
    if (!ui.motionBar || !ui.mbMotion) return null;
    const busy = motionBarBusy();
    let state = stateArg || null;
    if (!state) {
      try { state = readPageState(); } catch { state = null; }
    }
    for (const b of [ui.mbPlay, ui.mbPause, ui.mbShot]) {
      if (!b) continue;
      b.disabled = busy || !state;
      b.title = busy ? '批量生成中暂不可用' : (!state ? '模型未就绪' : (b.dataset.tip || ''));
    }
    if (ui.mbPause) {
      const label = (keepAlive && keepAlive.paused) ? '▶ 继续' : '⏸ 暂停';
      if (ui.mbPause.textContent !== label) ui.mbPause.textContent = label;
    }
    if (!state) return null;
    const names = Object.keys(state.motions || {});
    const key = `${state.selectedModel || ''}::${names.length}`;
    if (mbState.modelKey !== key || !ui.mbMotion.options.length) {
      const cur = currentMotionName(state) || '';
      ui.mbMotion.textContent = '';
      const idle = document.createElement('option');
      idle.value = '';
      idle.textContent = '标准待机（停止动作）';
      ui.mbMotion.appendChild(idle);
      for (const n of names) {
        const o = document.createElement('option');
        o.value = n;
        o.textContent = n;
        ui.mbMotion.appendChild(o);
      }
      ui.mbMotion.value = names.includes(cur) ? cur : '';
      mbState.modelKey = key;
    }
    return state;
  }

  function ensureMotionKeepAlive(state, resume = true) {
    if (!state || !state.handle) return null;
    if (!keepAlive) {
      startKeepAlive(
        state.handle.getApp && state.handle.getApp(),
        () => {
          try { return state.handle.getModels ? state.handle.getModels() : []; }
          catch { return []; }
        }
      );
      if (keepAlive) keepAlive.paused = !resume;
    } else if (resume) {
      keepAlive.paused = false;
    }
    return keepAlive;
  }

  async function playMotionBar() {
    if (motionBarBusy()) return;
    const state = syncMotionBar();
    if (!state) {
      showFailure('模型未就绪，无法播放动作', playMotionBar, '播放动作');
      return;
    }
    try {
      const ka = ensureMotionKeepAlive(state);
      const name = ui.mbMotion ? ui.mbMotion.value : '';
      if (name && typeof state.handle.internalPlayMotion === 'function') {
        state.handle.internalPlayMotion(name);
      } else {
        const models = state.handle.getModels ? state.handle.getModels() : [];
        for (const m of models) {
          const mm = m && m.internalModel && m.internalModel.motionManager;
          if (mm && typeof mm.stopAllMotions === 'function') mm.stopAllMotions();
        }
      }
      if (ka) ka.paused = false;
      forceRenderViewer();
      clearFailure();
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      showFailure('播放动作失败：' + msg, playMotionBar, '播放动作');
    }
    syncMotionBar(state);
  }

  function toggleMotionBarPause() {
    if (motionBarBusy()) return;
    const state = syncMotionBar();
    if (!state) return;
    const ka = ensureMotionKeepAlive(state, false);
    if (!ka) return;
    ka.paused = !ka.paused;
    if (!ka.paused) forceRenderViewer();
    syncMotionBar(state);
  }

  async function captureMotionBarFrame() {
    if (motionBarBusy()) return;
    const state = syncMotionBar();
    if (!state) return;
    if (ui.mbShot) ui.mbShot.disabled = true;
    try {
      const { w, h } = getOutputSize();
      const blob = await captureFrame(state, w, h);
      if (!blob) throw new Error('当前帧截图为空');
      const motion = ui.mbMotion ? ui.mbMotion.value : '';
      const tag = motion ? `_${sanitize(motion)}` : '_待机';
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      downloadBlob(blob, `${sanitize(state.selectedModel)}_当前帧${tag}_${stamp}`);
      clearFailure();
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      showFailure('截取当前帧失败：' + msg, captureMotionBarFrame, '截取当前帧');
    } finally {
      syncMotionBar(state);
    }
  }

  function positionMotionBar() {
    if (!ui.motionBar || !mbPos) return;
    const st = ui.motionBar.style;
    st.left = `${clamp(mbPos.x, 0, window.innerWidth - 80)}px`;
    st.top = `${clamp(mbPos.y, 0, window.innerHeight - 40)}px`;
    st.right = 'auto';
    st.bottom = 'auto';
    st.width = `${clamp(mbPos.w || 270, 220, Math.max(220, window.innerWidth - 16))}px`;
  }

  function positionPreviewLayer() {
    if (!ui.previewLayer || !ui.host) return;
    if (pvPos) {
      const s = ui.previewLayer.style;
      s.left = `${clamp(pvPos.x, 0, window.innerWidth - 80)}px`;
      s.top = `${clamp(pvPos.y, 0, window.innerHeight - 40)}px`;
      s.right = 'auto';
      s.bottom = 'auto';
      s.width = `${pvPos.w}px`;
      s.height = `${pvPos.h}px`;
      return;
    }
    const s = ui.previewLayer.style;
    s.left = s.top = s.right = s.bottom = s.width = s.height = '';
    let rect = null;
    try {
      rect = ui.host.getBoundingClientRect();
    } catch {
      rect = null;
    }
    const onLeft = !!rect && rect.left < window.innerWidth / 2;
    ui.previewLayer.classList.toggle('right', onLeft);
  }

  // 预览失败提示 + 相邻重试按钮（预览结果在独立浮层中展示，不占用主面板高度）
  function setPreviewError(text) {
    if (ui.previewLayer) ui.previewLayer.classList.add('open');
    ui.preview.textContent = '';
    const box = document.createElement('div');
    box.className = 'pv-error';
    const span = document.createElement('span');
    span.textContent = text;
    const btn = document.createElement('button');
    btn.className = 'fb-retry';
    btn.textContent = '重试';
    btn.addEventListener('click', () => {
      btn.disabled = true;
      closePreview();
      togglePreview();
    });
    box.appendChild(span);
    box.appendChild(btn);
    ui.preview.appendChild(box);
  }

  async function togglePreview() {
    if (ui.previewLayer && ui.previewLayer.classList.contains('open')) {
      closePreview();
      return;
    }
    if (ui.previewLayer) {
      positionPreviewLayer();
      ui.previewLayer.classList.add('open');
    }
    const state = readPageState();
    if (!state) {
      const loaded = !!findViewerCanvas();
      setPreviewError(loaded ? '模型已加载，正在读取动作 / 表情…' : '未检测到模型，请先选择角色与模型。');
      return;
    }
    if (!state.expressions.length) {
      // 无表情模型：列出全部姿势，同样可预览和下载单帧
      const motionKeys = state.motions ? Object.keys(state.motions) : [];
      if (!motionKeys.length) {
        setPreviewError('该模型没有可用动作。');
        return;
      }
      renderPreview(motionKeys.map((mk) => ({ motion: mk, expr: null, via: '', score: 0 })), 0, state);
      return;
    }
    ui.preview.textContent = '正在分析…';
    matching = true;
    try {
      const matches = await computeSmartMatches(state, (i, n) => {
        ui.preview.textContent = `正在智能匹配 ${i}/${n} …`;
      });
      renderPreview(matches, state.expressions.length, state);
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      setPreviewError('预览失败：' + msg);
    } finally {
      matching = false;
    }
  }

  let previewActiveRow = null;
  let previewBusy = false;
  let previewAutoRetry = false;
  let previewThumbAbort = null;
  const previewThumbUrls = [];

  function closePreview() {
    if (previewThumbAbort) { try { previewThumbAbort.abort(); } catch { /* 忽略 */ } previewThumbAbort = null; }
    previewThumbUrls.forEach((u) => { try { URL.revokeObjectURL(u); } catch { /* 忽略 */ } });
    previewThumbUrls.length = 0;
    if (ui.previewLayer) ui.previewLayer.classList.remove('open');
    ui.preview.textContent = '';
  }

  // 把某个动作×表情应用到画布上（供预览点击）
  async function applyMatchFrame(state, motion, expr) {
    if (run.active || matching || previewBusy) return;
    previewBusy = true;
    try {
      if (motion) state.handle.internalPlayMotion(motion);
      await applyExpression(state, expr);
      await stabilize(state, new AbortController().signal, motion, expr);
    } catch {
      /* 忽略单帧预览错误 */
    } finally {
      previewBusy = false;
    }
  }

  // 下载单个动作×表情的差分
  async function downloadMatchFrame(state, motion, expr) {
    if (run.active || matching || previewBusy) return;
    previewBusy = true;
    const retryFrame = () => downloadMatchFrame(state, motion, expr);
    try {
      if (motion) state.handle.internalPlayMotion(motion);
      await applyExpression(state, expr);
      await stabilize(state, new AbortController().signal, motion, expr);
      const { w: outW, h: outH } = getOutputSize();
      const blob = await captureFrame(state, outW, outH);
      if (!blob) throw Error('截图未生成有效图片');
      downloadBlob(blob, `${sanitize(state.selectedModel)}_${shortFileName({ motion, expr })}`);
      clearFailure();
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      console.warn('[表情差分助手] 单帧下载失败', e);
      showFailure('单帧下载失败：' + msg, retryFrame, '单帧下载');
    } finally {
      previewBusy = false;
    }
  }

  function renderPreview(matches, totalExprs, state) {
    ui.preview.textContent = '';
    previewActiveRow = null;
    if (previewThumbAbort) { try { previewThumbAbort.abort(); } catch { /* 忽略 */ } }
    const usedExprs = new Set(matches.filter((m) => m.expr).map((m) => m.expr));
    const assigned = matches.filter((m) => m.expr).length;
    const counts = {};
    matches.forEach((m) => {
      if (m.expr) counts[m.expr] = (counts[m.expr] || 0) + 1;
    });
    const maxReuse = usedExprs.size ? Math.max(...Object.values(counts)) : 0;
    const head = document.createElement('div');
    head.className = 'pv-head';
    head.textContent = totalExprs
      ? `已匹配 ${assigned}/${matches.length} · 用到表情 ${usedExprs.size}/${totalExprs} · 最多重复 ${maxReuse} 次`
      : `姿势 ${matches.length} 个 · 点击缩略图预览 · ⤓ 下载单帧`;
    ui.preview.appendChild(head);

    const grid = document.createElement('div');
    grid.className = 'pv-grid';
    ui.preview.appendChild(grid);

    // 先渲染网格骨架：文件名标签立即可见，缩略图异步逐帧填充
    const pending = [];
    for (const m of matches) {
      const name = shortFileName({ motion: m.motion, expr: m.expr });
      const card = document.createElement('div');
      card.className = 'pv-card';
      card.title = m.via ? `${m.via} · ${Math.round(m.score)}分` : '点击在画布预览';
      const thumb = document.createElement('div');
      thumb.className = 'pv-thumb';
      const ph = document.createElement('span');
      ph.className = 'pv-ph';
      ph.textContent = '…';
      thumb.appendChild(ph);
      const label = document.createElement('div');
      label.className = 'pv-label';
      label.textContent = name;
      const dl = document.createElement('button');
      dl.className = 'pv-dl';
      dl.textContent = '⤓';
      dl.title = '下载单帧';
      dl.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const st = readPageState() || state;
        downloadMatchFrame(st, m.motion, m.expr);
      });
      card.appendChild(thumb);
      card.appendChild(label);
      card.appendChild(dl);
      card.addEventListener('click', () => {
        if (previewActiveRow) previewActiveRow.classList.remove('active');
        previewActiveRow = card;
        card.classList.add('active');
        const st = readPageState() || state;
        applyMatchFrame(st, m.motion, m.expr);
      });
      grid.appendChild(card);
      pending.push({ m, card, thumb });
    }

    renderThumbsSequential(pending, state);
  }

  // 逐帧渲染缩略图并填入网格（串行，避免争抢模型；渲染完恢复标准待机）
  async function renderThumbsSequential(pending, state) {
    const ac = new AbortController();
    previewThumbAbort = ac;
    const signal = ac.signal;
    let ownKa = false;
    if (!keepAlive) {
      try {
        startKeepAlive(state.handle.getApp && state.handle.getApp(), () => {
          try { return state.handle.getModels ? state.handle.getModels() : []; } catch { return []; }
        });
        ownKa = true;
      } catch { /* 忽略 */ }
    }
    const tw = 120;
    const th = 120;
    try {
      for (const p of pending) {
        if (signal.aborted) break;
        while (previewBusy && !signal.aborted) await workerSleep(50);
        if (signal.aborted) break;
        try {
          if (p.m.motion) state.handle.internalPlayMotion(p.m.motion);
          await applyExpression(state, p.m.expr);
          await stabilize(state, signal, p.m.motion, p.m.expr, { deferRender: true });
          if (signal.aborted) break;
          const blob = await captureFrame(state, tw, th);
          if (keepAlive && keepAlive.paused) keepAlive.paused = false;
          if (blob && !signal.aborted) {
            const url = URL.createObjectURL(blob);
            previewThumbUrls.push(url);
            const img = document.createElement('img');
            img.src = url;
            img.alt = shortFileName({ motion: p.m.motion, expr: p.m.expr });
            p.thumb.textContent = '';
            p.thumb.appendChild(img);
            p.card.classList.add('done');
          }
        } catch {
          /* 单张缩略图失败则跳过，继续下一张 */
        }
      }
    } finally {
      releaseHeldSS();
      try { if (state.handle.internalReset) state.handle.internalReset(); } catch { /* 忽略 */ }
      if (ownKa) stopKeepAlive();
    }
  }

  function setProgress(done, total, label) {
    if (total > 0) {
      ui.prog.classList.remove('indet');
      ui.progFill.style.width = `${Math.round((done / total) * 100)}%`;
      ui.progText.textContent = `${done}/${total} · ${label || ''}`;
    } else {
      // 多角色批量生成时总数无法预先知道：用滚动动画 + 已生成计数，避免 "N/0"
      ui.prog.classList.add('indet');
      ui.progFill.style.width = '';
      ui.progText.textContent = `已生成 ${done} 张${label ? ' · ' + label : ''}`;
    }
  }

  function setProgLabel(text) {
    ui.prog.classList.add('open');
    ui.prog.classList.remove('indet');
    ui.progFill.style.width = '0%';
    ui.progText.textContent = text;
  }

  // 隐藏「本次未完成项」清单
  function hideRunResult() {
    displayedResult = { failed: [], skipped: [] };
    if (!ui.resultDetail) return;
    ui.resultDetail.classList.remove('open');
    if (ui.rdBody) ui.rdBody.textContent = '';
  }

  // 未完成项统一文本：兼容字符串与结构化记录
  function resultItemText(item) {
    if (typeof item === 'string') return item;
    if (!item) return '';
    const who = item.costume ? `${item.char} / ${item.costume}` : item.char || '';
    return `${who}：${item.msg || '生成失败'}`;
  }

  // 唯一键：同一角色+服装（同一模型）只保留一条；字符串按完整文本去重
  function resultKey(item) {
    if (typeof item === 'string') return 'txt:' + item;
    if (!item) return 'txt:';
    return `${item.char || ''}|${item.costume || ''}`;
  }

  // 同一清单内去重，保留最新一次记录
  function dedupeResultList(list) {
    const map = new Map();
    for (const it of Array.isArray(list) ? list : []) {
      if (!it) continue;
      const key = resultKey(it);
      if (map.has(key)) map.delete(key); // 删除后重插，保证保留最新且顺序稳定
      map.set(key, it);
    }
    return [...map.values()];
  }

  // 合并失败/跳过：各自去重；同一模型同时存在两种状态时只保留"失败"（更严重）
  function mergeResultArrays(failed, skipped) {
    const f = dedupeResultList(failed);
    const seen = new Set(f.map(resultKey));
    const s = dedupeResultList(skipped).filter((it) => !seen.has(resultKey(it)));
    // 原地更新，保证调用方数组（batchResult / 批次局部数组）与展示、统计一致
    if (Array.isArray(failed)) {
      failed.length = 0;
      failed.push(...f);
    }
    if (Array.isArray(skipped)) {
      skipped.length = 0;
      skipped.push(...s);
    }
    return { failed: f, skipped: s };
  }

  // 展示失败 / 卡顿跳过清单；结构化记录会带「重试并入包」按钮
  function setRunResult(failed, skipped) {
    if (!ui.resultDetail || !ui.rdBody) return;
    // 严格去重：同一模型、同一状态只保留一条，避免重试后重复累加展示
    const merged = mergeResultArrays(failed, skipped);
    const bad = merged.failed;
    const skip = merged.skipped;
    displayedResult = { failed: bad, skipped: skip };
    const retryableCount = [...bad, ...skip].filter((x) => x && x.retryable).length;
    ui.rdBody.textContent = '';
    if (!bad.length && !skip.length) {
      ui.resultDetail.classList.remove('open');
      if (ui.rdRetryAll) ui.rdRetryAll.disabled = true;
      return;
    }
    const addSection = (title, items, cls) => {
      if (!items.length) return;
      const sec = document.createElement('div');
      sec.className = 'rd-sec';
      const head = document.createElement('b');
      head.textContent = `${title}（${items.length}）`;
      sec.appendChild(head);
      items.forEach((item) => {
        const row = document.createElement('div');
        row.className = `rd-item ${cls}`;
        const tx = document.createElement('span');
        tx.className = 'tx';
        tx.textContent = `· ${resultItemText(item)}`;
        row.appendChild(tx);
        if (item && item.retryable) {
          const btn = document.createElement('button');
          btn.className = 'rd-retry';
          btn.textContent = '重试并入包';
          btn.title = '重新生成并入包';
          btn.disabled = !!run.active || autoRetryActive;
          btn.addEventListener('click', () => {
            Promise.resolve(retryResultItem(item)).catch((e) => {
              const msg = e && e.message ? e.message : String(e);
              logWarn('重试并入包异常：' + msg);
              showFailure('重试失败：' + msg, () => retryResultItem(item), '重试并入包');
            });
          });
          row.appendChild(btn);
        }
        sec.appendChild(row);
      });
      ui.rdBody.appendChild(sec);
    };
    addSection('生成失败', bad, 'bad');
    addSection('卡顿跳过', skip, 'skip');
    ui.resultDetail.classList.add('open');
    if (ui.rdRetryAll) {
      ui.rdRetryAll.disabled = !retryableCount || !!run.active || autoRetryActive;
      ui.rdRetryAll.title = retryableCount
        ? '重试全部未完成项'
        : '单模型结果，请用失败提示中的重试';
    }
  }

  function zipFileCount(zip) {
    if (!zip) return 0;
    return Object.keys(zip.files).filter((k) => !zip.files[k].dir).length;
  }

  /* ---------------- 失败提示 + 一键重试 ---------------- */

  let failureState = null; // { message, retryFn, label }
  let retryBusy = false;

  // 显示/更新失败提示（按钮与错误文案相邻）
  function showFailure(message, retryFn, label = '上一次操作') {
    failureState = { message: String(message || '操作失败'), retryFn, label };
    if (!ui.failBar) return;
    if (ui.failText) ui.failText.textContent = failureState.message;
    ui.failBar.classList.add('open');
    if (ui.failBtn) {
      ui.failBtn.disabled = false;
      ui.failBtn.classList.remove('loading');
      ui.failBtn.textContent = '重试';
      ui.failBtn.title = `重新执行：${label}`;
    }
  }

  // 操作成功：自动关闭失败提示，回到正常流程界面
  function clearFailure() {
    failureState = null;
    if (!ui.failBar) return;
    ui.failBar.classList.remove('open');
    if (ui.failText) ui.failText.textContent = '';
    if (ui.failBtn) {
      ui.failBtn.disabled = false;
      ui.failBtn.classList.remove('loading');
      ui.failBtn.textContent = '重试';
    }
  }

  // 点击重试：重新执行上次失败的完整操作（参数已保存在 retryFn 中）
  async function retryFailure() {
    if (retryBusy || !failureState) return;
    if (run.active || matching || autoRetryActive) {
      logWarn('当前有任务进行中，请等待完成后再重试');
      return;
    }
    const op = failureState;
    retryBusy = true;
    if (ui.failBtn) {
      ui.failBtn.disabled = true;
      ui.failBtn.classList.add('loading');
      ui.failBtn.textContent = '重试中…';
    }
    logInfo(`一键重试：${op.label}｜${op.message}`);
    try {
      await op.retryFn();
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      logWarn(`一键重试失败：${msg}`);
      if (failureState === op) showFailure(`重试失败：${msg}`, op.retryFn, op.label);
    } finally {
      retryBusy = false;
      if (failureState && ui.failBtn) {
        ui.failBtn.disabled = false;
        ui.failBtn.classList.remove('loading');
        ui.failBtn.textContent = '重试';
      }
    }
  }

  // 清单批量重试：手动触发时不受自动重试开关限制
  async function retryAllFailed() {
    if (run.active || autoRetryActive || retryBusy) {
      logWarn('当前有任务正在生成，请稍后再一键重试');
      return;
    }
    const shown = [...displayedResult.failed, ...displayedResult.skipped].filter((x) => x && x.retryable);
    const inBatch = shown.every((it) => batchResult.failed.includes(it) || batchResult.skipped.includes(it));
    if (!shown.length || !inBatch) {
      logWarn('当前清单没有可一键重试的未完成项');
      return;
    }
    if (typeof window.JSZip === 'undefined') {
      showFailure('JSZip 未加载，无法重试入包。', () => retryAllFailed(), '重试未完成项');
      return;
    }
    mergeResultArrays(batchResult.failed, batchResult.skipped);
    batchResult.attempts = new Map(); // 手动一键重试重置上限，每项最多再试 3 次
    logInfo(`一键重试未完成项：${batchResult.failed.length + batchResult.skipped.length} 项`);
    if (ui.rdRetryAll) ui.rdRetryAll.disabled = true;
    try {
      await autoRetryFailed(batchResult.source || packQueue.source || 'gbp', batchResult.mode || 'smart', { force: true });
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      logWarn('一键重试失败：' + msg);
      showFailure('一键重试失败：' + msg, () => retryAllFailed(), '重试未完成项');
    } finally {
      if (ui.rdRetryAll) ui.rdRetryAll.disabled = false;
    }
  }

  // 刷新打包队列条（有内容时显示「直接打包」）
  function refreshPackBar() {
    if (!ui.packBar || !ui.packInfo || !ui.packBtn) return;
    const n = packQueue.count;
    ui.packBar.classList.toggle('open', n > 0);
    if (n > 0) ui.packInfo.textContent = `待打包 ${n} 张`;
    ui.packBtn.disabled = !!run.active || autoRetryActive;
  }

  // 有失败/跳过时把本次 ZIP 暂存为打包队列，交由用户决定重试还是直接打包
  function adoptPackQueue(zip, source, mode) {
    if (!zip) return false;
    const n = zipFileCount(zip);
    if (!n) return false;
    packQueue.zip = zip;
    packQueue.count = n;
    if (source) packQueue.source = source;
    if (mode) packQueue.mode = mode;
    refreshPackBar();
    return true;
  }

  // 开始新任务前导出未处理的打包队列，避免旧结果被覆盖丢失
  async function flushPackQueue(reason = '') {
    if (!packQueue.zip || !packQueue.count) {
      packQueue.zip = null;
      packQueue.count = 0;
      refreshPackBar();
      return true;
    }
    const n = packQueue.count;
    try {
      const out = await packQueue.zip.generateAsync({ type: 'blob' });
      downloadBlob(out, `${packQueue.name}.zip`);
    } catch (e) {
      logWarn('打包队列导出失败：' + (e && e.message ? e.message : e));
      return false;
    }
    logInfo(`${reason ? reason + '：' : ''}已打包 ${n} 张待处理结果`);
    packQueue.zip = null;
    packQueue.count = 0;
    refreshPackBar();
    return true;
  }

  // 直接打包：下载当前打包队列
  async function packNow() {
    if (run.active || autoRetryActive) {
      logWarn('正在生成或自动重试中，请等待完成后再打包');
      return;
    }
    if (!packQueue.zip || !packQueue.count) {
      logWarn('打包队列为空，无需打包');
      return;
    }
    const retryPack = () => packNow();
    const n = packQueue.count;
    if (ui.packBtn) {
      ui.packBtn.disabled = true;
      ui.packBtn.textContent = '打包中…';
    }
    if (ui.packInfo) ui.packInfo.textContent = `正在打包 ${n} 张…`;
    try {
      const out = await packQueue.zip.generateAsync({ type: 'blob' });
      downloadBlob(out, `${packQueue.name}.zip`);
      packQueue.zip = null;
      packQueue.count = 0;
      logInfo(`已直接打包 ${n} 张结果`);
      clearFailure();
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      logWarn('打包失败：' + msg);
      showFailure('打包失败：' + msg, retryPack, '直接打包');
    } finally {
      if (ui.packBtn) {
        ui.packBtn.textContent = '直接打包';
        ui.packBtn.disabled = !!run.active || autoRetryActive;
      }
      refreshPackBar();
    }
  }

  function removeBatchResultItem(item) {
    let hit = false;
    for (const arr of [batchResult.failed, batchResult.skipped]) {
      const i = arr.indexOf(item);
      if (i >= 0) {
        arr.splice(i, 1);
        hit = true;
      }
    }
    return hit;
  }

  // 重试单个未完成模型：生成结果直接加入打包队列
  async function retryResultItem(item, opts = {}) {
    if (!item || !item.retryable) return { skipped: true, cancelled: false };
    const retrySelf = () => retryResultItem(item, opts);
    if (run.active || (autoRetryActive && !opts.auto)) {
      logWarn('当前有任务正在生成，请稍后再重试该模型');
      showFailure('有任务生成中，完成后再重试。', retrySelf, '重试并入包');
      return { skipped: true, cancelled: false };
    }
    if (typeof window.JSZip === 'undefined') {
      showFailure('JSZip 未加载，无法加入打包队列。', retrySelf, '重试并入包');
      return { skipped: true, cancelled: false };
    }
    if (siteBatchRunning()) {
      showFailure('原站差分生成中，请等待完成。', retrySelf, '重试并入包');
      return { skipped: true, cancelled: false };
    }
    // 先从清单移除目标项；若再次失败会以新状态重新加入，避免重复条目
    removeBatchResultItem(item);
    setRunResult(batchResult.failed, batchResult.skipped);
    if (!packQueue.zip) {
      packQueue.zip = new window.JSZip();
      packQueue.count = 0;
    }
    const before = zipFileCount(packQueue.zip);
    const sel = {
      name: item.char,
      checked: true,
      costumes: item.costume
        ? [{ name: item.costume, checked: true }]
        : Array.isArray(item.wanted) && item.wanted.length
          ? item.wanted.map((n) => ({ name: n, checked: true }))
          : null,
    };
    const label = item.costume ? `${item.char} / ${item.costume}` : item.char;
    logInfo(`重试「${label}」，结果将加入打包队列`);
    const res = await runSelection(packQueue.source || 'gbp', [sel], packQueue.mode || 'smart', {
      zip: packQueue.zip,
      result: batchResult,
      retrying: true,
      progressPrefix: opts.progressPrefix || '',
    });
    // runSelection 被前置条件拦截时不会真正执行：恢复被移除的条目，避免清单丢失
    if (!isItemStillFailing(item) && zipFileCount(packQueue.zip) === before) {
      (item.kind === 'skip' ? batchResult.skipped : batchResult.failed).push(item);
    }
    setRunResult(batchResult.failed, batchResult.skipped);
    refreshPackBar();
    if (!isItemStillFailing(item)) clearFailure();
    return { skipped: false, cancelled: !!(res && res.cancelled), started: !!(res && res.started) };
  }

  // 自动重试所有未完成项：逐项执行，每项最多 3 次，开关关闭时立即停止
  // opts.force：手动「一键重试」，不受自动重试开关限制
  async function autoRetryFailed(source, mode, opts = {}) {
    const MAX = 3;
    const force = !!opts.force;
    const tag = force ? '一键重试' : '自动重试';
    const enabled = () => force || autoRetryEnabled();
    if (autoRetryActive || run.active || matching || !enabled()) return;
    if (!batchResult.failed.length && !batchResult.skipped.length) return;
    if (siteBatchRunning()) {
      logWarn('原站差分正在生成中，暂时跳过重试（未完成项仍保留在清单中）');
      return;
    }
    autoRetryActive = true;
    refreshPackBar();
    // 重试前先合并重复记录，避免同一模型被重复排队与重复统计
    mergeResultArrays(batchResult.failed, batchResult.skipped);
    setRunResult(batchResult.failed, batchResult.skipped); // 重试期间禁用清单按钮
    const attempts = batchResult.attempts || (batchResult.attempts = new Map());
    logInfo(`${tag}开始：未完成 ${batchResult.failed.length + batchResult.skipped.length} 项，单项最多 ${MAX} 次${force ? '（手动触发）' : `，开关=${autoRetryEnabled() ? '开' : '关'}`}`);
    try {
      let round = 0;
      while (round < MAX && enabled()) {
        round++;
        mergeResultArrays(batchResult.failed, batchResult.skipped);
        const seen = new Set();
        const targets = [];
        const list = [...batchResult.failed, ...batchResult.skipped];
        // 同一角色已有角色级未完成项时，优先整体重试，避免与其服装级条目重复生成
        const charWide = new Set(list.filter((x) => x && x.retryable && !x.costume).map((x) => x.char));
        for (const it of list) {
          if (!it || !it.retryable) continue;
          if (it.costume && charWide.has(it.char)) continue;
          const key = `${it.char}|${it.costume || ''}`;
          if (seen.has(key)) continue;
          seen.add(key);
          if ((attempts.get(key) || 0) >= MAX) continue;
          targets.push(it);
        }
        if (!targets.length) break;
        logInfo(`${tag}第 ${round} 轮：${targets.length} 项待处理`);
        for (let i = 0; i < targets.length; i++) {
          if (!enabled()) {
            logInfo(`${tag}已关闭，剩余未完成项保留在清单中`);
            return;
          }
          if (siteBatchRunning()) {
            logWarn('原站差分正在生成中，已暂停重试（未完成项保留在清单中）');
            return;
          }
          const it = targets[i];
          const key = `${it.char}|${it.costume || ''}`;
          const n = (attempts.get(key) || 0) + 1;
          attempts.set(key, n);
          const label = it.costume ? `${it.char} / ${it.costume}` : it.char;
          const prefix = `${tag} ${n}/${MAX}（${i + 1}/${targets.length}）`;
          setProgLabel(`${prefix}：${label}`);
          logInfo(`${prefix}：${label}${it.msg ? `｜上次原因：${it.msg}` : ''}`);
          const res = await retryResultItem(it, { auto: true, progressPrefix: `${tag} ${n}/${MAX}` });
          if (res && res.cancelled) {
            logWarn(`${tag}已终止：${label}`);
            return;
          }
          const still = isItemStillFailing(it);
          logInfo(`${prefix}：${label} ${still ? '仍未成功，稍后继续重试' : '已成功，结果已加入打包队列'}`);
        }
      }
      mergeResultArrays(batchResult.failed, batchResult.skipped);
      const remaining = [...batchResult.failed, ...batchResult.skipped].filter((x) => x && x.retryable);
      if (!remaining.length) {
        if (packQueue.count) {
          logInfo(`${tag}完成：全部未完成项已补齐，打包队列共 ${packQueue.count} 张`);
          setProgLabel(`${tag}完成 · 打包队列共 ${packQueue.count} 张，可直接打包`);
        } else {
          logInfo(`${tag}完成：未完成项已处理`);
          setProgLabel(`${tag}完成`);
        }
        return;
      }
      const exhausted = remaining.every((it) => (attempts.get(`${it.char}|${it.costume || ''}`) || 0) >= MAX);
      if (exhausted) {
        logWarn(`${tag}已达上限 ${MAX} 次：仍有 ${remaining.length} 项未完成，可手动重试`);
        setProgLabel(`${tag}已达上限 ${MAX} 次 · 仍有 ${remaining.length} 项未完成`);
      } else if (!enabled()) {
        logInfo(`${tag}已关闭，剩余未完成项保留在清单中`);
        setProgLabel(`${tag}已关闭 · 仍有 ${remaining.length} 项未完成`);
      } else {
        logWarn(`${tag}结束：仍有 ${remaining.length} 项未完成`);
        setProgLabel(`${tag}结束 · 仍有 ${remaining.length} 项未完成`);
      }
    } finally {
      autoRetryActive = false;
      // 重新渲染清单，恢复手动重试按钮
      setRunResult(batchResult.failed, batchResult.skipped);
      refreshPackBar();
    }
  }

  // 用户开启开关时：若清单里存在上次遗留的未完成项，立即开始自动重试
  function maybeAutoRetryNow() {
    if (!autoRetryEnabled() || autoRetryActive || run.active || matching) return;
    if (!batchResult.failed.length && !batchResult.skipped.length) return;
    if (!batchResult.source) return;
    logInfo('自动重试已开启：立即处理上次未完成项');
    autoRetryFailed(batchResult.source, batchResult.mode).catch((e) =>
      logWarn('自动重试异常：' + (e && e.message ? e.message : e))
    );
  }

  function setPauseUI(paused) {
    if (!ui.btnPause) return;
    ui.btnPause.textContent = paused ? '继续' : '暂停';
    ui.btnPause.classList.toggle('paused', paused);
  }

  function setRunningUI(running) {
    ui.prog.classList.toggle('open', running || ui.prog.classList.contains('open'));
    if (running) ui.prog.classList.add('open');
    ui.btnSmart.disabled = running;
    ui.scopeSel.disabled = running;
    syncScopeUI();
    ui.btnScope.disabled = running;
    ui.btnPickChars.disabled = running;
    ui.btnPreview.disabled = running;
    ui.btnPause.style.display = running ? '' : 'none';
    ui.btnCancel.style.display = running ? '' : 'none';
    if (!running) setPauseUI(false);
    refreshPackBar();
    if (!running) {
      // 保留进度文案片刻后收起
      setTimeout(() => {
        if (!run.active) ui.prog.classList.remove('open');
      }, 2500);
    }
  }

  function refreshStatus() {
    // 后台标签页 / 面板收起时跳过：避免周期性遍历 React Fiber 树造成卡顿
    if (!ui.status || run.active || document.hidden) return;
    if (ui.panel.classList.contains('collapsed')) return;
    const busy = siteBatchRunning();
    let state = null;
    try {
      state = readPageState();
    } catch {
      state = null;
    }
    if (!state) {
      // 画布已存在且不在 Now Loading：模型其实已经加载，只是动作/表情状态尚未读取到，
      // 不再误报「未检测到模型」。
      const canvas = findViewerCanvas();
      const loaded = !!canvas;
      const loading = canvas ? siteViewerLoading() : false;
      const t = loaded && !loading ? '模型已加载，正在读取动作 / 表情…' : '未检测到模型（请先选择角色与模型）';
      if (ui.status.textContent !== t) ui.status.textContent = t;
      ui.btnSmart.disabled = true;
      ui.scopeSel.disabled = true;
      syncScopeUI();
      ui.btnScope.disabled = true;
      return;
    }
    // 模型已就绪：清掉加载期间误报的「未检测到模型」失败提示 / 预览错误
    if (failureState && /未检测到.*模型|未加载.*模型/.test(failureState.message)) clearFailure();
    if (!previewAutoRetry && ui.previewLayer && ui.previewLayer.classList.contains('open') && /未检测到模型|模型已加载/.test(ui.preview.textContent)) {
      previewAutoRetry = true;
      closePreview();
      togglePreview()
        .catch(() => {})
        .finally(() => {
          previewAutoRetry = false;
        });
    }
    const motionN = state.motions ? Object.keys(state.motions).length : 0;
    const exprN = state.expressions.length;
    const statusText = `${state.selectedModel || '未知模型'} · 动作 ${motionN} · 表情 ${exprN}${busy ? ' · 原站差分进行中' : ''}`;
    if (ui.status.textContent !== statusText) ui.status.textContent = statusText;
    const disabled = busy || matching || motionN === 0;
    ui.btnSmart.disabled = disabled;
    ui.scopeSel.disabled = disabled;
    ui.btnScope.disabled = disabled;
    ui.btnPickChars.disabled = busy || matching;
    ui.btnPreview.disabled = busy || matching;
    // 按钮上直接显示数量；仅在文本变化时写 DOM，减少重排
    const counts = ['', exprN ? `${exprN}` : '无表情', `${motionN}`, exprN ? `${motionN * exprN}` : `${motionN}`];
    if (ui.scopeBtns) {
      ui.scopeBtns.forEach((b, i) => {
        const small = b.querySelector('small');
        if (small && small.textContent !== counts[i]) small.textContent = counts[i];
      });
    }
    syncScopeUI();
    // 隐藏 select 的文本也保持同步，兼容偏好存储与旧逻辑
    const opts = ui.scopeSel.options;
    const t1 = exprN ? `当前动作 × 全部表情（${exprN}）` : '当前动作（无表情）';
    const t2 = `全部动作 × 当前表情（${motionN}）`;
    const t3 = exprN ? `全部动作 × 全部表情（${motionN * exprN}）` : `全部动作（${motionN}）`;
    if (opts[1].textContent !== t1) opts[1].textContent = t1;
    if (opts[2].textContent !== t2) opts[2].textContent = t2;
    if (opts[3].textContent !== t3) opts[3].textContent = t3;
  }

  /* ============================ 启动 ============================ */

  function init() {
    if (document.getElementById('edp-host-marker')) return;
    mountPanel();
    positionMotionBar();
    syncMotionBar();
    const marker = document.createElement('div');
    marker.id = 'edp-host-marker';
    marker.style.display = 'none';
    ui.host.appendChild(marker);
    refreshStatus();
    // 实时预览循环：面板展开期间逐帧同步站点画面与构图参数变化
    startPreviewLoop();
    // 站点「变换」面板（X/Y/缩放）变化时即时刷新构图预览：
    // 插件不再提供自己的 XY/缩放控件，但预览需要反映站点当前视图（主要影响局部取景）。
    const inSiteTransform = (el) => {
      let n = el;
      for (let i = 0; i < 5 && n; i++, n = n.parentElement) {
        try {
          if (n.querySelector && n.querySelector('span[title="X 轴偏移"], span[title="Y 轴偏移"], span[title="缩放"]')) return true;
        } catch {
          /* 忽略 */
        }
      }
      return false;
    };
    document.addEventListener(
      'input',
      (ev) => {
        const el = ev.target;
        if (!el || el.tagName !== 'INPUT' || !inSiteTransform(el)) return;
        scheduleComposePreview();
      },
      true
    );
    document.addEventListener(
      'click',
      (ev) => {
        const btn = ev.target && ev.target.closest ? ev.target.closest('button[title^="重置为"]') : null;
        if (btn && inSiteTransform(btn)) scheduleComposePreview();
      },
      true
    );
    // 降低轮询频率，并在浏览器空闲时再扫描，避免页面打开时与站点渲染抢主线程
    const tickRefresh = () => {
      if (document.hidden) return;
      try {
        syncMotionBar();
      } catch {
        /* 忽略 */
      }
      try {
        ensureSquareViewer();
      } catch {
        /* 忽略 */
      }
      try {
        if (typeof window.requestIdleCallback === 'function') {
          window.requestIdleCallback(() => refreshStatus(), { timeout: 1500 });
          return;
        }
      } catch {
        /* 忽略 */
      }
      refreshStatus();
    };
    setInterval(tickRefresh, 1500);
  }

  if (document.body) init();
  else document.addEventListener('DOMContentLoaded', init);
})();
