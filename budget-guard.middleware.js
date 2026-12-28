// budget-guard.middleware.js
//
// 网关中间件：在请求被路由前拦截，三种守卫：
//   1. deny 规则（无状态，可靠）：按 agent / 精确模型 / 模型前缀 / 静默时段拒绝
//   2. maxMessages（无状态，可靠）：单请求消息条数上限
//   3. daily 每日请求上限（尽力而为）：按全局 / 模型前缀 / 精确模型 / agent 计数
//
// 关于 daily 计数的实测口径（2026-12-29，magpie 0.1.69x，moejs 运行时）：
//   模块级计数器大体上跨请求持久，但网关在并发下会出现多个运行时实例，
//   各自持有独立计数 —— 计数会静默少记（fail-open，放行多于配置）。
//   对典型痛点（单个 agent 的失控重试循环，请求是串行的）计数是准的；
//   对高并发下的精确配额，不要依赖这里，magpie 自己的 hold/usage 才是权威。
//   magpie 重载中间件（改文件或 options）时计数清零。

// ---- 内部工具（导出给测试用；moejs 和 node 都能跑，纯标准 JS） --------------

export function todayKey(now) {
  const t = new Date(now);
  return (
    t.getFullYear() +
    "-" +
    String(t.getMonth() + 1).padStart(2, "0") +
    "-" +
    String(t.getDate()).padStart(2, "0")
  );
}

// "23:00" → 分钟数；非法返回 null
function parseClock(s) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s == null ? "" : s));
  if (!m) return null;
  const h = +m[1];
  const min = +m[2];
  if (h > 24 || min > 59) return null;
  return h * 60 + min;
}

// 一条 deny 规则是否命中。规则字段：agent、model、modelPrefix、from/to（本地时间，可跨午夜）、reason。
export function matchDeny(rules, model, agent, now) {
  for (const r of Array.isArray(rules) ? rules : []) {
    if (!r || typeof r !== "object") continue;
    if (r.agent != null && String(r.agent) !== String(agent || "")) continue;
    if (r.model != null && String(r.model) !== String(model || "")) continue;
    if (r.modelPrefix != null && !String(model || "").startsWith(String(r.modelPrefix))) continue;
    if (r.model == null && r.modelPrefix == null && r.agent == null) continue; // 全空规则不认
    if (r.from != null || r.to != null) {
      const a = parseClock(r.from);
      const b = parseClock(r.to);
      if (a == null || b == null) continue; // 时间写错的规则忽略，不误伤
      const d = new Date(now);
      const mins = d.getHours() * 60 + d.getMinutes();
      const inWin = a <= b ? mins >= a && mins < b : mins >= a || mins < b; // 跨午夜
      if (!inWin) continue;
    }
    return r;
  }
  return null;
}

// 由 daily 配置算出本请求命中的所有计数桶。
// 键： "*" → 全局；"agent:x" → 按 agent；"xxx/" 前缀 → 按模型前缀；其余 → 精确模型。
export function capKeysFor(model, agent, caps) {
  const out = [];
  for (const [k, v] of Object.entries(caps && typeof caps === "object" ? caps : {})) {
    if (typeof v !== "number" || !(v > 0)) continue;
    if (k === "*") out.push({ key: "global", cap: v, label: "all models" });
    else if (k.startsWith("agent:")) {
      if (String(agent || "") === k.slice(6)) out.push({ key: k, cap: v, label: "agent " + k.slice(6) });
    } else if (k.endsWith("/")) {
      if (String(model || "").startsWith(k)) out.push({ key: "model:" + k, cap: v, label: "models " + k + "*" });
    } else if (String(model || "") === k) {
      out.push({ key: "model:" + k, cap: v, label: k });
    }
  }
  return out;
}

// ---- 计数器（模块级：跨请求持久，见文件头实测口径） --------------------------

const buckets = new Map(); // key → { day, n, over }

// 先加一再检查：超限时返回第一个超限的桶 {label, cap, n}，都未超返回 null。
export function bumpAndCheck(entries, now, store = buckets) {
  const day = todayKey(now);
  let hit = null;
  for (const e of entries) {
    let b = store.get(e.key);
    if (!b || b.day !== day) {
      b = { day, n: 0, over: false };
      store.set(e.key, b);
    }
    b.n += 1;
    if (b.n > e.cap && !hit) hit = { label: e.label, cap: e.cap, n: b.n, over: b.over, bucket: b };
  }
  return hit;
}

function reset() {
  buckets.clear();
}
export function _resetForTest() {
  reset();
}

// ---- 网关钩子 ---------------------------------------------------------------

export function onRequest(body, ctx) {
  const o = ctx.options || {};
  const rules = Array.isArray(o.deny) ? o.deny : [];
  const caps = o.daily && typeof o.daily === "object" && !Array.isArray(o.daily) ? o.daily : null;
  const maxMessages = Number(o.maxMessages) > 0 ? Number(o.maxMessages) : 0;
  // 没配置任何守卫时完全 inert（magpie: 未保存 options 前中间件就是这样跑的）。
  if (!rules.length && !caps && !maxMessages) return;
  if (!body || typeof body !== "object") return;

  const model = String(body.model != null ? body.model : ctx.model || "");
  const agent = String((ctx.caller && (ctx.caller.agent || ctx.caller.name)) || ctx.agent || "");
  const now = Date.now();

  const denied = matchDeny(rules, model, agent, now);
  if (denied) {
    console.log("[budget-guard] reject 403 model=" + model + " agent=" + agent);
    return ctx.reject(403, "budget-guard: " + (denied.reason || "denied by rule" + (denied.agent ? " (agent " + denied.agent + ")" : "")));
  }

  if (maxMessages && Array.isArray(body.messages) && body.messages.length > maxMessages) {
    console.log("[budget-guard] reject 403 messages=" + body.messages.length + " model=" + model);
    return ctx.reject(403, "budget-guard: request carries " + body.messages.length + " messages, over the max of " + maxMessages);
  }

  if (caps) {
    const entries = capKeysFor(model, agent, caps);
    if (entries.length) {
      const hit = bumpAndCheck(entries, now);
      if (hit) {
        // 每桶每天只报一次日志，重试风暴不刷屏。
        if (!hit.over) {
          hit.bucket.over = true;
          console.log("[budget-guard] daily cap reached: " + hit.label + " cap=" + hit.cap + " (now " + hit.n + ") model=" + model + " agent=" + agent);
        }
        return ctx.reject(429, "budget-guard: daily request cap for " + hit.label + " reached (" + hit.cap + "/day)");
      }
    }
  }

  return; // 原样放行
}
