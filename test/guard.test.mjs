import test from "node:test";
import assert from "node:assert/strict";

import { todayKey, matchDeny, capKeysFor, bumpAndCheck, _resetForTest, onRequest } from "../budget-guard.middleware.js";

// 固定时刻：2026-12-29 12:00 本地时间
const NOW = new Date(2026, 11, 29, 12, 0, 0).getTime();
const NIGHT = new Date(2026, 11, 29, 23, 30, 0).getTime();
const DAWN = new Date(2026, 11, 29, 6, 30, 0).getTime();

function ctx(over = {}) {
  const c = {
    options: {},
    caller: { agent: "claude", name: "Claude Code", via: [] },
    model: "grok/grok-4.7",
    reject(status, msg) {
      c.rejected = { status, msg };
      return { __rejected: true };
    },
    ...over,
  };
  return c;
}

test("todayKey formats local date", () => {
  assert.equal(todayKey(NOW), "2026-12-29");
});

test("matchDeny: agent / model / prefix / hours, bad rules ignored", () => {
  const rules = [
    { agent: "pi", reason: "no pi" },
    { model: "grok/grok-4.6" },
    { modelPrefix: "grok/", from: "23:00", to: "07:00" },
    { from: "bad", to: "07:00" }, // 时间非法 → 整条忽略
    {}, // 全空 → 忽略
  ];
  assert.equal(matchDeny(rules, "grok/grok-4.7", "pi", NOW)?.reason, "no pi");
  assert.equal(matchDeny(rules, "grok/grok-4.6", "claude", NOW)?.model, "grok/grok-4.6");
  // 白天 12:00：静默时段不命中（窗口 23:00→07:00 跨午夜）
  assert.equal(matchDeny(rules, "grok/grok-4.7", "claude", NOW), null);
  // 深夜 23:30：前缀规则命中
  assert.ok(matchDeny(rules, "grok/grok-4.7", "claude", NIGHT));
  // 凌晨 06:30：同样在跨午夜窗口内
  assert.ok(matchDeny(rules, "grok/grok-4.7", "claude", DAWN));
  // 其它模型夜里也不命中
  assert.equal(matchDeny(rules, "zcode/GLM-5.2", "claude", NIGHT), null);
});

test("matchDeny: agent+model combined rule needs both", () => {
  const rules = [{ agent: "codex", modelPrefix: "grok/" }];
  assert.ok(matchDeny(rules, "grok/grok-4.7", "codex", NOW));
  assert.equal(matchDeny(rules, "grok/grok-4.7", "claude", NOW), null);
  assert.equal(matchDeny(rules, "zcode/GLM-5.2", "codex", NOW), null);
});

test("capKeysFor: global, agent, prefix and exact buckets", () => {
  const caps = { "*": 500, "agent:codex": 100, "grok/": 200, "zcode/GLM-5.2": 10 };
  assert.deepEqual(capKeysFor("grok/grok-4.7", "codex", caps).map((e) => e.key), ["global", "agent:codex", "model:grok/"]);
  assert.deepEqual(capKeysFor("zcode/GLM-5.2", "claude", caps).map((e) => e.key), ["global", "model:zcode/GLM-5.2"]);
  assert.deepEqual(capKeysFor("grok/grok-4.7", "claude", caps).map((e) => e.key), ["global", "model:grok/"]);
  // 非法条目（0、负数、非数字）忽略
  assert.deepEqual(capKeysFor("grok/grok-4.7", "claude", { "*": 0, "trae/": -1, "x": "5" }), []);
});

test("bumpAndCheck: counts, cap hit, day rollover", () => {
  _resetForTest();
  const store = new Map();
  const entries = [{ key: "global", cap: 2, label: "all models" }];
  assert.equal(bumpAndCheck(entries, NOW, store), null); // 1
  assert.equal(bumpAndCheck(entries, NOW, store), null); // 2
  const hit = bumpAndCheck(entries, NOW, store); // 3 > 2
  assert.equal(hit.label, "all models");
  assert.equal(hit.n, 3);
  // 跨天重置
  const nextDay = NOW + 86_400_000;
  assert.equal(bumpAndCheck(entries, nextDay, store), null);
});

test("onRequest: inert with no options, passthrough otherwise", () => {
  _resetForTest();
  const body = { model: "grok/grok-4.7", messages: [{ role: "user", content: "hi" }] };
  assert.equal(onRequest(body, ctx()), undefined); // 无 options → 完全不介入
  assert.equal(onRequest(body, ctx({ options: { daily: { "*": 500 } } })), undefined);
});

test("onRequest: deny rule rejects with 403 and reason", () => {
  _resetForTest();
  const c = ctx({ options: { deny: [{ agent: "pi", reason: "not for Pi" }] }, caller: { agent: "pi", name: "Pi" } });
  onRequest({ model: "grok/grok-4.7", messages: [] }, c);
  assert.equal(c.rejected.status, 403);
  assert.match(c.rejected.msg, /not for Pi/);
});

test("onRequest: maxMessages rejects oversized request", () => {
  _resetForTest();
  const c = ctx({ options: { maxMessages: 2 } });
  onRequest({ model: "m", messages: [{}, {}, {}] }, c);
  assert.equal(c.rejected.status, 403);
  assert.match(c.rejected.msg, /3 messages/);
  const ok = ctx({ options: { maxMessages: 3 } });
  assert.equal(onRequest({ model: "m", messages: [{}, {}, {}] }, ok), undefined);
});

test("onRequest: daily cap rejects with 429 and stops counting after", () => {
  _resetForTest();
  const opts = { daily: { "grok/": 2 } };
  const mk = () => ctx({ options: opts });
  const body = { model: "grok/grok-4.7", messages: [] };
  assert.equal(onRequest(body, mk()), undefined);
  assert.equal(onRequest(body, mk()), undefined);
  const c = mk();
  onRequest(body, c);
  assert.equal(c.rejected.status, 429);
  assert.match(c.rejected.msg, /models grok\/\*/);
  // agent 桶独立于模型桶（cap 1 = 第一个放行，第二个拒）
  const ca = ctx({ options: { daily: { "agent:codex": 1 } }, caller: { agent: "codex", name: "Codex" } });
  assert.equal(onRequest(body, ca), undefined);
  const ca2 = ctx({ options: { daily: { "agent:codex": 1 } }, caller: { agent: "codex", name: "Codex" } });
  onRequest(body, ca2);
  assert.equal(ca2.rejected.status, 429);
  const cb = ctx({ options: { daily: { "agent:codex": 1 } } });
  assert.equal(onRequest(body, cb), undefined);
});

test("onRequest: caps do not touch other models", () => {
  _resetForTest();
  const c = ctx({ options: { daily: { "grok/": 1 } } });
  assert.equal(onRequest({ model: "grok/grok-4.7", messages: [] }, c), undefined);
  const c2 = ctx({ options: { daily: { "grok/": 1 } } });
  assert.equal(onRequest({ model: "zcode/GLM-5.2", messages: [] }, c2), undefined);
  const c3 = ctx({ options: { daily: { "grok/": 1 } } });
  onRequest({ model: "grok/grok-4.5", messages: [] }, c3);
  assert.ok(c3.rejected);
});

test("onRequest: non-object body passes through", () => {
  _resetForTest();
  const c = ctx({ options: { deny: [{ agent: "pi" }] } });
  assert.equal(onRequest(null, c), undefined);
  assert.equal(onRequest("x", c), undefined);
});
