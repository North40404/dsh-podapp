// 内核特性检测。
//
// 为什么不用 <script type="module"> 直接判断：老内核会直接语法报错，
// 用户看到的是一片白屏，连提示都没有。所以这段必须是**普通脚本**，
// 且只用最老的语法（var + function），保证任何浏览器都能执行。
//
// 本文件在 <head> 中同步执行（parser-blocking），先于 app.js module。
// CSP 下禁止内联脚本与运行时编译，所以检测不再靠试跑代码，
// 改为「UA 内核版本 + 能力探测」。
//
// 基线：Chrome 88 / Android WebView 88（2021）、Firefox 88、Safari 14。
;(function () {
  var problems = []
  var ua = ''
  try {
    ua = (navigator && navigator.userAgent) || ''
  } catch (error) {
    ua = ''
  }

  function majorFrom(pattern) {
    var match = pattern.exec(ua)
    if (!match) return 0
    var major = parseInt(match[1], 10)
    return isNaN(major) ? 0 : major
  }

  // 1) 内核版本。Chromium 系（Chrome / Chromium / Edg / OPR）>= 88，
  //    Firefox >= 88，Safari >= 14。识别不出的内核不做版本判断，
  //    留给下面的能力探测（老内核往往也缺这些能力）。
  var kernel = ''
  var major = 0
  if (/(?:Edg|OPR)\/(\d+)/.test(ua)) {
    kernel = 'chromium'
    major = majorFrom(/(?:Edg|OPR)\/(\d+)/)
  } else if (/(?:Chrome|Chromium)\/(\d+)/.test(ua)) {
    kernel = 'chromium'
    major = majorFrom(/(?:Chrome|Chromium)\/(\d+)/)
  } else if (/Firefox\/(\d+)/.test(ua)) {
    kernel = 'firefox'
    major = majorFrom(/Firefox\/(\d+)/)
  } else if (/Safari/.test(ua) && /Version\/(\d+)/.test(ua)) {
    kernel = 'safari'
    major = majorFrom(/Version\/(\d+)/)
  }

  if (kernel === 'chromium' && major < 88) {
    problems.push('内核版本过低（Chrome 88+）')
  } else if (kernel === 'firefox' && major < 88) {
    problems.push('内核版本过低（Chrome 88+）')
  } else if (kernel === 'safari' && major < 14) {
    problems.push('内核版本过低（Chrome 88+）')
  }

  // 2) CSS：aspect-ratio（没有 CSS.supports 也算缺能力）
  try {
    if (window.CSS && typeof window.CSS.supports === 'function') {
      if (!window.CSS.supports('aspect-ratio', '1 / 1')) {
        problems.push('CSS aspect-ratio')
      }
    } else {
      problems.push('CSS.supports')
    }
  } catch (error) {
    problems.push('CSS.supports')
  }

  // 3) 运行环境能力
  if (!window.fetch || !window.AbortController) {
    problems.push('fetch / AbortController')
  }
  if (!window.indexedDB) {
    problems.push('IndexedDB（文件库）')
  }

  if (problems.length === 0) return

  // 直接把 body 换掉：不需要任何现代语法，保证能显示
  function showNotice() {
    var list = problems.join('、')
    document.body.innerHTML =
      '<div style="max-width:520px;margin:15vh auto;padding:0 20px;font-family:system-ui,-apple-system,sans-serif;line-height:1.7;color:#111827">' +
      '<h2 style="font-size:18px;margin:0 0 12px">浏览器版本过低</h2>' +
      '<p style="margin:0 0 8px;font-size:14px">Pod 需要 Chrome 88 及以上（或同代内核），当前环境缺少：</p>' +
      '<p style="margin:0 0 12px;font-size:14px;color:#b45309">' + list + '</p>' +
      '<p style="margin:0 0 8px;font-size:13px;color:#6b7280">安卓请更新「Android System WebView」或换用较新系统；桌面请升级浏览器后重试。</p>' +
      '<p style="margin:0;font-size:12px;color:#9ca3af;word-break:break-all">UA: ' + ua + '</p>' +
      '</div>'
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', showNotice)
  } else {
    showNotice()
  }
})()
