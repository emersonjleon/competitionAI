// Convierte la respuesta en Markdown a HTML seguro, con fórmulas LaTeX (KaTeX).
// Las fórmulas se apartan antes de pasar por marked para que los "_" o "*"
// dentro de ellas no se interpreten como Markdown. El código no se toca.
(function () {
  const TOKEN =
    /(```[\s\S]*?(?:```|$)|`[^`\n]*`)|\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\)|\$(?!\s)([^\n$]+?)(?<!\s)\$(?!\d)/g;

  function renderMath(tex, display) {
    try {
      return katex.renderToString(tex, { displayMode: display, throwOnError: false, output: "html" });
    } catch {
      return null;
    }
  }

  if (window.DOMPurify) {
    DOMPurify.addHook("afterSanitizeAttributes", (node) => {
      if (node.tagName === "A") {
        node.setAttribute("target", "_blank");
        node.setAttribute("rel", "noopener noreferrer");
      }
    });
  }

  window.renderMarkdown = function (text) {
    const math = [];
    const protectedText = text.replace(TOKEN, (m, code, d1, d2, i1, i2) => {
      if (code !== undefined) return m;
      const display = d1 !== undefined || d2 !== undefined;
      const tex = d1 ?? d2 ?? i1 ?? i2;
      const html = window.katex ? renderMath(tex.trim(), display) : null;
      if (!html) return m;
      math.push(display ? `<div class="math-display">${html}</div>` : html);
      return `@@MATH${math.length - 1}@@`;
    });
    let html = marked.parse(protectedText, { gfm: true, breaks: true });
    html = DOMPurify.sanitize(html);
    return html.replace(/@@MATH(\d+)@@/g, (_, i) => math[Number(i)] ?? "");
  };
})();
