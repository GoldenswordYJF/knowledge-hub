(function () {
  "use strict";

  var MAX_MERMAID_BYTES = 64 * 1024;
  var MERMAID_TIMEOUT_MS = 8000;
  var md = null;
  var renderSeq = 0;
  var heightRaf = 0;

  /**
   * 气泡内嵌时按内容高度回报给原生层；阅读页没有注入 KHHost，调用会被静默忽略。
   * 必须量 body：根元素的 scrollHeight 不会小于视口高度，一旦视口被调大就再也回不落。
   */
  function reportHeight() {
    var host = window.KHHost;
    if (!host || typeof host.reportHeight !== "function") return;
    var body = document.body;
    var height = body ? Math.ceil(body.getBoundingClientRect().height) : 0;
    if (height > 0) {
      try { host.reportHeight(height); } catch (e) {}
    }
  }

  function scheduleHeight() {
    if (heightRaf) return;
    heightRaf = requestAnimationFrame(function () {
      heightRaf = 0;
      reportHeight();
    });
  }

  function escapeHtml(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function initMarkdown() {
    if (md) return md;
    var engine = window.markdownit({ html: false, linkify: true, breaks: false });
    var fence = engine.renderer.rules.fence;
    engine.renderer.rules.fence = function (tokens, idx, options, env, self) {
      var token = tokens[idx];
      var info = (token.info || "").trim().split(/\s+/)[0].toLowerCase();
      if (info === "mermaid") {
        return '<div class="mermaid-block" data-mermaid="1"><pre class="mermaid-src">' +
          escapeHtml(token.content) + "</pre></div>";
      }
      if (fence) return fence(tokens, idx, options, env, self);
      return self.renderToken(tokens, idx, options);
    };
    md = engine;
    return md;
  }

  /**
   * 先把代码区（围栏/行内）打掩码，再把公式整体替换成占位符，最后交给 markdown-it。
   * 这样 `\(`、`\[` 不会先被 Markdown 的转义规则吃掉反斜杠，货币美元符号也不会误判。
   */
  function mathify(source) {
    var n = source.length;
    var mask = new Uint8Array(n);
    var m;

    var fenceRe = /^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\1[^\n]*(?:\n|$)/gm;
    while ((m = fenceRe.exec(source))) {
      for (var k = m.index; k < fenceRe.lastIndex; k++) mask[k] = 1;
      if (fenceRe.lastIndex === m.index) fenceRe.lastIndex++;
    }
    var codeRe = /(`+)[^\n]*?\1/g;
    while ((m = codeRe.exec(source))) {
      for (var c = m.index; c < codeRe.lastIndex; c++) mask[c] = 1;
      if (codeRe.lastIndex === m.index) codeRe.lastIndex++;
    }

    function masked(pos, len) {
      for (var q = pos; q < pos + len; q++) if (mask[q]) return true;
      return false;
    }
    function findPlain(token, from) {
      var pos = source.indexOf(token, from);
      while (pos >= 0) {
        if (!masked(pos, token.length)) return pos;
        pos = source.indexOf(token, pos + 1);
      }
      return -1;
    }
    function mathy(body) {
      if (!body || body.length > 300) return false;
      if (body.indexOf("\n") >= 0) return false;
      if (/^\s|\s$/.test(body)) return false;
      var hasTex = /[\\^_{}=<>]/.test(body);
      var hasLetter = /[A-Za-z]/.test(body);
      var hasDigitOp = /[0-9]/.test(body) && /[+\-*/]/.test(body);
      return hasTex || hasLetter || hasDigitOp;
    }

    var items = [];
    var parts = [];
    var last = 0;
    var i = 0;

    function take(start, end, expr, display) {
      parts.push(source.slice(last, start));
      parts.push("@@KHMATH" + items.length + "@@");
      items.push({ expr: expr, display: display });
      last = end;
      i = end;
    }

    while (i < n) {
      if (mask[i]) {
        i++;
        continue;
      }
      var ch = source[i];
      if (ch === "\\" && (source[i + 1] === "(" || source[i + 1] === "[")) {
        var closer = source[i + 1] === "(" ? "\\)" : "\\]";
        var end = findPlain(closer, i + 2);
        if (end > i + 2) {
          take(i, end + 2, source.slice(i + 2, end), source[i + 1] === "[");
          continue;
        }
      }
      if (ch === "$" && source[i - 1] !== "\\") {
        if (source[i + 1] === "$") {
          var endBlock = findPlain("$$", i + 2);
          if (endBlock > i + 2) {
            take(i, endBlock + 2, source.slice(i + 2, endBlock), true);
            continue;
          }
        } else {
          var endInline = -1;
          var pos = source.indexOf("$", i + 1);
          while (pos >= 0) {
            var lineBreak = source.indexOf("\n", i + 1);
            if (lineBreak >= 0 && pos > lineBreak) break;
            if (!masked(pos, 1) && source[pos - 1] !== "\\") {
              endInline = pos;
              break;
            }
            pos = source.indexOf("$", pos + 1);
          }
          if (endInline > 0 && mathy(source.slice(i + 1, endInline))) {
            take(i, endInline + 1, source.slice(i + 1, endInline), false);
            continue;
          }
        }
      }
      i++;
    }
    parts.push(source.slice(last));
    return { text: parts.join(""), items: items };
  }

  function renderMath(html, items) {
    if (!items.length) return html;
    return html.replace(/@@KHMATH(\d+)@@/g, function (whole, rawIndex) {
      var item = items[Number(rawIndex)];
      if (!item) return whole;
      if (!window.katex || typeof window.katex.renderToString !== "function") {
        return escapeHtml(item.expr);
      }
      try {
        return window.katex.renderToString(item.expr, {
          displayMode: item.display,
          throwOnError: false,
          strict: "ignore"
        });
      } catch (e) {
        return escapeHtml(item.expr);
      }
    });
  }

  /** 与 Web 同一兜底：正门是 securityLevel strict + htmlLabels false，这里再剪掉出站字节。 */
  var OFFLOADABLE = "script,iframe,object,embed,link,img,image,input,form,audio,video";
  function scrubSvg(svg) {
    var tpl = document.createElement("template");
    tpl.innerHTML = svg;
    var root = tpl.content;
    var removable = root.querySelectorAll(OFFLOADABLE);
    for (var i = 0; i < removable.length; i++) removable[i].remove();
    var all = root.querySelectorAll("*");
    for (var j = 0; j < all.length; j++) {
      var el = all[j];
      for (var k = el.attributes.length - 1; k >= 0; k--) {
        var attr = el.attributes[k];
        var name = attr.name.toLowerCase();
        if (name.indexOf("on") === 0 || name === "xlink:href" || name === "src" || name === "href") {
          if (attr.value.indexOf("#") !== 0) el.removeAttribute(attr.name);
        }
      }
    }
    var styles = root.querySelectorAll("style");
    for (var s = 0; s < styles.length; s++) {
      var css = styles[s].textContent || "";
      if (/@import|url\(\s*['"]?(?:[a-z]+:)?\/\//i.test(css)) {
        styles[s].textContent = css
          .replace(/@import[^;]*;?/gi, "")
          .replace(/url\(\s*['"]?(?:[a-z]+:)?\/\/[^)]*\)/gi, "none");
      }
    }
    return tpl.innerHTML;
  }

  function renderMermaid(root, token, dark) {
    var blocks = root.querySelectorAll('[data-mermaid="1"]');
    if (!blocks.length || !window.mermaid) return;
    window.mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      suppressErrorRendering: true,
      htmlLabels: false,
      secure: ["securityLevel", "startOnLoad", "maxTextSize", "htmlLabels"],
      theme: dark ? "dark" : "default"
    });
    Array.prototype.forEach.call(blocks, function (block, index) {
      var source = block.querySelector(".mermaid-src");
      var code = source ? source.textContent : "";
      if (new TextEncoder().encode(code).length > MAX_MERMAID_BYTES) {
        block.innerHTML = '<pre class="mermaid-error">' + escapeHtml(code) +
          '</pre><div class="mermaid-msg">源码超过 64 KB，仅显示文本</div>';
        scheduleHeight();
        return;
      }
      var id = "kh-mermaid-" + token + "-" + index;
      var done = false;
      var timer = setTimeout(function () {
        if (done) return;
        done = true;
        block.innerHTML = '<pre class="mermaid-error">' + escapeHtml(code) +
          '</pre><div class="mermaid-msg">渲染超时，仅显示文本</div>';
        scheduleHeight();
      }, MERMAID_TIMEOUT_MS);
      Promise.resolve(window.mermaid.render(id, code)).then(function (result) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        var svg = result && result.svg ? result.svg : (typeof result === "string" ? result : "");
        if (!svg) throw new Error("渲染结果为空");
        block.innerHTML = scrubSvg(svg);
        scheduleHeight();
      }).catch(function (err) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        block.innerHTML = '<pre class="mermaid-error">' + escapeHtml(code) +
          '</pre><div class="mermaid-msg">Mermaid 渲染失败：' +
          escapeHtml(err && err.message ? err.message : err) + "</div>";
        scheduleHeight();
      });
    });
  }

  function applyColors(options) {
    var vars = {
      "--text": options.text,
      "--muted": options.muted,
      "--link": options.link,
      "--codeBg": options.codeBg,
      "--border": options.border
    };
    for (var key in vars) {
      if (vars[key]) document.documentElement.style.setProperty(key, vars[key]);
    }
  }

  function render(source, options) {
    options = options || {};
    var root = document.getElementById("content");
    if (!root) return;
    var token = ++renderSeq;
    var dark = !!options.dark;
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    document.body.classList.toggle("compact", !!options.compact);
    applyColors(options);
    try {
      var prepared = mathify(source || "");
      root.innerHTML = renderMath(initMarkdown().render(prepared.text), prepared.items);
    } catch (e) {
      root.innerHTML = "<pre>" + escapeHtml(source) + "</pre>";
      scheduleHeight();
      return;
    }
    renderMermaid(root, token, dark);
    scheduleHeight();
  }

  window.KHReader = { render: render };

  window.addEventListener("load", scheduleHeight);
  if (document.fonts && document.fonts.ready && typeof document.fonts.ready.then === "function") {
    document.fonts.ready.then(scheduleHeight);
  }
  if (typeof ResizeObserver === "function" && document.body) {
    new ResizeObserver(scheduleHeight).observe(document.body);
  }
})();
