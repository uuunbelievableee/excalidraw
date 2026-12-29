const labels = {
  pass: "通过",
  fail: "失败",
  untested: "未验证",
  na: "不适用",
};

// Only accept authored descriptions. Suppress the entire field on common
// sensitive patterns instead of trying to extract clean fragments from logs.
const sensitive =
  /(?:https?|wss?):|daytonaproxy|@|\/(?:Users|home|private|var|tmp)\/|[a-z]:\\|\b(?:bearer|basic)\s+|(?:authorization|cookie|token|secret|password|signature|accesscode|__host-l1|口令|密码|密钥)\s*["']?\s*[:=：]|[\w-]{32,}/i;

function text(value) {
  if (typeof value !== "string" || !value.trim()) {
    return "未记录";
  }
  if (sensitive.test(value)) {
    return "已隐藏敏感信息";
  }
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function seconds(ms) {
  return Number.isFinite(ms) && ms >= 0
    ? `${(ms / 1000).toFixed(3)} 秒`
    : "未计时";
}

function normalize(step, index) {
  const id = String(index + 1).padStart(2, "0");
  if (step?.id !== id || !Object.hasOwn(labels, step.status)) {
    throw new Error("Invalid evidence step");
  }
  const image = step.image === true;
  const actual = text(step.actual);
  const incomplete =
    !image || actual === "未记录" || actual === "已隐藏敏感信息";
  return {
    id,
    title: text(step.title),
    status: step.status === "pass" && incomplete ? "untested" : step.status,
    expected: text(step.expected),
    actual,
    image,
    duration: seconds(step.ms),
  };
}

function section({ id, title, status, expected, actual, duration, image }) {
  return `<article id="step-${id}" class="${status}">
    <header>
      <h3><span class="number">${id}</span> ${title}</h3>
      <span class="result">${labels[status]}</span>
      <span class="duration">${duration}</span>
    </header>
    <dl>
      <dt>预期</dt><dd>${expected}</dd>
      <dt>实际</dt><dd>${actual}</dd>
    </dl>
    ${
      image
        ? `<a class="capture" href="${id}.png" target="_blank" rel="noopener noreferrer">
      <img src="${id}.png" alt="${id} ${title}的实际画面">
      <span>查看原图 ↗</span>
    </a>`
        : ""
    }
  </article>`;
}

export function renderReport(data) {
  if (
    !Array.isArray(data.steps) ||
    data.steps.length !== 10 ||
    !/^[a-f0-9]{7,40}$/i.test(data.version) ||
    !Number.isFinite(Date.parse(data.startedAt))
  ) {
    throw new Error("Invalid evidence metadata");
  }
  const steps = data.steps.map(normalize);
  const started = new Date(data.startedAt).toISOString();
  const localTime = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    dateStyle: "long",
    timeStyle: "medium",
    hour12: false,
  }).format(new Date(started));
  const title = text(data.title);
  const measured =
    Number.isFinite(data.performanceMs) && data.performanceMs > 0;
  const outcome = !measured
    ? "untested"
    : data.performanceMs <= 30000
    ? "pass"
    : "fail";
  const goal = { untested: "未测量", pass: "达标", fail: "未达标" }[outcome];
  const counts = Object.entries(labels).map(([status, label]) => {
    // Step 10 documents a failure already counted against its action.
    const count = steps.filter(
      (step) => step.id !== "10" && step.status === status,
    ).length;
    return `<li class="${status}"><b>${count}</b> ${label}</li>`;
  });
  const nav = steps.map(
    ({ id, title: name, status }) =>
      `<a href="#step-${id}" class="${status}"><span>${id}</span>${name}<span class="result">${labels[status]}</span></a>`,
  );
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' file:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="referrer" content="no-referrer">
<title>${title} · AI Builder L1</title>
<style>${styles}</style>
</head>
<body id="top">
<div class="wrap">
  <header class="intro">
    <div class="identity"><span aria-hidden="true">&gt;_</span> AI Builder L1 <i></i> 验收报告</div>
    <h1>${title}</h1>
    <p class="mode">${text(data.mode)}</p>
    <div class="meta">
      <span>北京时间 <time datetime="${started}">${localTime}</time></span>
      <span>源码版本 <code>${data.version}</code></span>
      <span>本轮总耗时 <b>${seconds(data.totalMs)}</b></span>
    </div>
  </header>
  <div class="summary">
    <section>
      <h2>功能步骤 01–09</h2>
      <ul class="counts">${counts.join("")}</ul>
      ${
        steps[9].status === "fail"
          ? '<p><a href="#step-10">查看异常现场</a>，异常记录不重复计入功能失败。</p>'
          : ""
      }
    </section>
    <section class="${outcome}">
      <h2>启动目标 ≤ 30 秒</h2>
      <div class="metric">${
        measured ? seconds(data.performanceMs) : ""
      } <strong>${goal}</strong></div>
      <p>${text(data.performanceNote)}</p>
    </section>
  </div>
  ${
    data.issues.length
      ? `<section class="issues"><h2>问题与待验证事项</h2><ul>${data.issues
          .map((item) => `<li>${text(item)}</li>`)
          .join("")}</ul></section>`
      : ""
  }
  <main>
    <nav aria-label="阶段目录">
      <h2>阶段目录</h2>
      ${nav.join("\n")}
    </nav>
    <div class="details">${steps.map(section).join("\n")}</div>
  </main>
  <footer>AI Builder L1 · ${data.version}<a href="#top">返回概要 ↑</a></footer>
</div>
</body>
</html>`;
}

const styles = `
*{box-sizing:border-box}
:root{--ink:#152b40;--quiet:#536578;--line:#d6e0e8;--accent:#185ca1}
body{margin:0;background:#f4f7fa;color:var(--ink);font:15px/1.65 system-ui,"PingFang SC","Microsoft YaHei",sans-serif;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
.wrap{max-width:1450px;margin:auto;padding:38px clamp(18px,4vw,64px)}
h1,h2,h3,p,ul,dl,dd{margin:0}
h1{font-size:clamp(27px,3vw,40px);line-height:1.3;margin:21px 0 7px}
h2{font-size:15px}
h3{font-size:19px;flex:1}
a{color:var(--accent);text-decoration:none}
a:focus-visible{outline:3px solid var(--accent);outline-offset:3px}
.identity,.meta,article header,footer,.counts,.summary{display:flex;align-items:center;gap:14px}
.identity{font-weight:700;letter-spacing:.04em}
.identity span{display:grid;place-items:center;background:#154f89;color:white;border-radius:8px;width:36px;height:33px;font:700 17px monospace}
.identity i{width:1px;height:15px;background:#a5b7c8}
.mode{font-size:17px;font-weight:600;color:var(--accent)}
.meta{font-size:14px;color:var(--quiet);gap:5px 24px;flex-wrap:wrap;margin:14px 0 24px}
.meta b,time,code{color:var(--ink);font-weight:600;margin-left:4px}
.summary,article,nav,.issues{background:white;border:1px solid var(--line);border-radius:15px}
.summary{gap:0;align-items:stretch}
.summary section{padding:20px 24px;flex:1}
.summary section+section{border-left:1px solid var(--line)}
.summary p{font-size:14px;color:var(--quiet)}
.counts{list-style:none;padding:0;gap:10px 28px;flex-wrap:wrap;color:var(--quiet);font-size:14px;margin-top:11px}
.pass{--tone:#006848;--tint:#e0f5ec}
.fail{--tone:#ac2d2a;--tint:#ffebea}
.untested{--tone:#8b5108;--tint:#fff2d5}
.na{--tone:#536578;--tint:#edf1f5}
.counts b,.metric{font-size:26px;font-weight:700}
.counts b,.metric strong{color:var(--tone)}
.metric strong{font-size:17px}
.issues{margin-top:14px;padding:16px 24px}
.issues ul{padding-left:20px;margin-top:4px;color:var(--quiet)}
.issues li::marker{color:#b27214}
main{display:grid;grid-template-columns:clamp(245px,23vw,305px) minmax(0,1fr);align-items:start;gap:22px;margin-top:24px}
nav{position:sticky;top:16px;padding:16px 10px;max-height:calc(100vh - 32px);overflow:auto}
nav h2{margin:0 10px 10px}
nav a{display:grid;grid-template-columns:22px 1fr auto;align-items:center;gap:5px;color:var(--ink);padding:10px 8px;border-radius:7px;font-size:14px}
nav a:hover,nav a:focus{background:#edf4fd}
nav a span:first-child,.number{font:600 14px monospace;color:var(--accent)}
.result{color:var(--tone);background:var(--tint);font-weight:600;padding:3px 10px;border-radius:6px;font-size:13px}
nav .result{padding:2px 6px;font-size:12px}
article{padding:22px;margin-bottom:18px;scroll-margin-top:15px;break-inside:avoid}
article:target{outline:2px solid var(--accent)}
.number{margin-right:7px;font-size:18px}
.duration{font-size:14px;color:var(--quiet)}
dl{display:grid;grid-template-columns:42px 1fr;gap:5px;margin-top:14px}
dt{color:var(--quiet)}
.capture{display:block;margin-top:18px;text-align:right;font-size:13px}
.capture img{display:block;width:100%;height:auto;border-radius:8px;border:1px solid var(--line);margin-bottom:5px}
.capture:hover img{border-color:var(--accent)}
footer{justify-content:space-between;border-top:1px solid var(--line);padding-top:16px;color:var(--quiet)}
@media(max-width:900px){
  .summary{display:block}
  .summary section+section{border:0;border-top:1px solid var(--line)}
  main{display:block}
  nav{display:grid;grid-template-columns:1fr 1fr;position:static;max-height:none;margin-bottom:18px}
  nav h2{grid-column:1/-1}
}
@media(max-width:570px){
  .wrap{padding:20px 13px}
  .summary section,.issues,article{padding:15px}
  .counts,article header{gap:10px;flex-wrap:wrap}
  nav{display:block}
  h3{flex-basis:100%;font-size:17px}
  .counts b{font-size:20px}
}
@media print{
  body{background:white}
  .wrap{padding:0}
  nav,.capture span,footer a{display:none}
  main{display:block}
  .summary,.issues,article{break-inside:avoid}
}
`;
