import assert from "node:assert/strict";
import test from "node:test";

import { renderReport } from "./render-report.mjs";

function fixture() {
  return {
    title: "白板验收",
    mode: "本机模拟",
    startedAt: "2026-12-29T12:34:56Z",
    version: "b96f605c",
    totalMs: 62450,
    performanceMs: null,
    performanceNote: "只做截屏验收",
    issues: ["待实测"],
    steps: Array.from({ length: 10 }, (_, i) => ({
      id: String(i + 1).padStart(2, "0"),
      title: "阶段",
      expected: "预期内容",
      actual: "已观察",
      ms: 782,
      status: i === 9 ? "na" : "pass",
      image: i !== 9,
    })),
  };
}

test("offline report keeps order, local image paths, exact timings and separate startup measurement", () => {
  const data = fixture();
  const html = renderReport(data);
  assert.match(html, /本机模拟/);
  assert.match(html, /20:34:56/);
  assert.match(html, /62\.450 秒/);
  assert.match(html, /0\.782 秒/);
  assert.match(html, /<strong>未测量<\/strong>/);
  assert.equal([...html.matchAll(/<img src="\d{2}\.png"/g)].length, 9);
  assert.match(html, /href="01\.png"/);
  assert.doesNotMatch(html, /10\.png/);
  assert.match(html, /<b>9<\/b> 通过/);
  data.performanceMs = 30000;
  assert.match(renderReport(data), /30\.000 秒 <strong>达标/);
  data.performanceMs = 30001;
  assert.match(renderReport(data), /30\.001 秒 <strong>未达标/);
  for (const invalid of [0, -1, NaN, Infinity, "1234"]) {
    data.performanceMs = invalid;
    assert.match(renderReport(data), /<strong>未测量<\/strong>/);
  }
});

test("report never infers success from absent evidence or a failure capture", () => {
  const data = fixture();
  data.steps[2].image = false;
  data.steps[3].actual = "";
  data.steps[9].status = "fail";
  data.steps[9].image = true;
  const html = renderReport(data);
  assert.match(html, /<b>2<\/b> 未验证/);
  assert.match(html, /<b>7<\/b> 通过/);
  assert.match(html, /<b>0<\/b> 失败/);
  data.steps[0].status = "fail";
  assert.match(renderReport(data), /<b>1<\/b> 失败/);
  assert.match(html, /<article id="step-10" class="fail">/);
  assert.match(html, /src="10.png"/);
  assert.doesNotMatch(html, /03\.png/);
});

test("reject malformed metadata and suppress sensitive text without allowing active content", () => {
  const data = fixture();
  data.title = '<script>"test"</script>';
  data.issues = [
    "https://example.invalid/path",
    "Cookie: example",
    "name@example.invalid",
    "/Users/example",
  ];
  data.steps[0].actual = "Bearer example";
  data.steps[1].title = '"><script>example</script>';
  const html = renderReport(data);
  assert.match(html, /&lt;script&gt;&quot;test&quot;/);
  assert.doesNotMatch(
    html,
    /<script|https?:|Cookie:|@example|Bearer|\/Users\//i,
  );
  assert.match(html, /<article id="step-01" class="untested">/);
  assert.throws(() => renderReport({ ...data, version: "<tag>" }));
  assert.throws(() => renderReport({ ...data, steps: [] }));
  data.steps[0].id = "../01";
  assert.throws(() => renderReport(data));
});
