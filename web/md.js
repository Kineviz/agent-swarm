// Renders agent-written Markdown as safe HTML: escape first, then recognise structure. No raw HTML or images; links are shown as text only.
// Supported: paragraphs, # headings, ordered/unordered lists (two indent levels), code blocks, inline code, bold, italic, quotes, tables, rules.
"use strict";

const MD = (() => {
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  function inline(s) {
    // Pull out inline code first so * and _ inside it aren't parsed
    const codes = [];
    let out = esc(s).replace(/`([^`]+)`/g, (_, c) => { codes.push(c); return `\u0000${codes.length - 1}\u0000`; });
    out = out
      .replace(/\*\*([^*]+?)\*\*/g, "<strong>$1</strong>")
      .replace(/__([^_]+?)__/g, "<strong>$1</strong>")
      .replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?!\w)/g, "$1<em>$2</em>")
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<span class="md-link" title="$2">$1</span>');
    return out.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[i]}</code>`);
  }

  const LIST = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
  const isRow = (l) => /^\s*\|.*\|\s*$/.test(l);
  const cells = (l) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());

  function render(text) {
    const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
    const html = [];
    let i = 0, para = [];
    const flush = () => { if (para.length) { html.push(`<p>${para.map(inline).join("<br>")}</p>`); para = []; } };
    while (i < lines.length) {
      const l = lines[i];
      // Code block
      const fence = l.match(/^\s*(```|~~~)\s*([\w+-]*)/);
      if (fence) {
        flush();
        const body = [];
        i++;
        while (i < lines.length && !lines[i].trim().startsWith(fence[1])) body.push(lines[i++]);
        i++;
        html.push(`<pre><code>${esc(body.join("\n"))}</code></pre>`);
        continue;
      }
      if (!l.trim()) { flush(); i++; continue; }
      const h = l.match(/^\s*(#{1,6})\s+(.*)$/);
      if (h) { flush(); html.push(`<h4 class="md-h">${inline(h[2].replace(/\s*#+\s*$/, ""))}</h4>`); i++; continue; }
      if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) { flush(); html.push("<hr>"); i++; continue; }
      if (/^\s*>/.test(l)) {
        flush();
        const body = [];
        while (i < lines.length && /^\s*>/.test(lines[i])) body.push(lines[i++].replace(/^\s*>\s?/, ""));
        html.push(`<blockquote>${render(body.join("\n"))}</blockquote>`);
        continue;
      }
      // Table: header row + separator row
      if (isRow(l) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) {
        flush();
        const head = cells(l);
        i += 2;
        const rows = [];
        while (i < lines.length && isRow(lines[i])) rows.push(cells(lines[i++]));
        html.push(`<div class="md-table"><table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join("")}</tr></thead>
          <tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`);
        continue;
      }
      if (LIST.test(l)) {
        flush();
        const items = [];
        while (i < lines.length) {
          const m = lines[i].match(LIST);
          if (m) { items.push({ depth: m[1].replace(/\t/g, "  ").length >= 2 ? 1 : 0, ordered: /\d/.test(m[2]), start: parseInt(m[2], 10), text: m[3] }); i++; continue; }
          // Continuation line of a list item (indented plain text)
          if (lines[i].trim() && /^\s{2,}/.test(lines[i]) && items.length) { items[items.length - 1].text += "\n" + lines[i].trim(); i++; continue; }
          break;
        }
        html.push(list(items));
        continue;
      }
      para.push(l.trim());
      i++;
    }
    flush();
    return html.join("");
  }

  function list(items) {
    let out = "", open = [];
    const openTag = (it) => it.ordered ? `<ol${it.start > 1 ? ` start="${it.start}"` : ""}>` : "<ul>";
    for (const it of items) {
      while (open.length > it.depth + 1) out += `</li></${open.pop()}>`;
      if (open.length < it.depth + 1) { out += openTag(it); open.push(it.ordered ? "ol" : "ul"); }
      else out += "</li>";
      out += `<li>${it.text.split("\n").map(inline).join("<br>")}`;
    }
    while (open.length) out += `</li></${open.pop()}>`;
    return out;
  }

  // One-line summary: strip Markdown markup and take the first non-empty paragraph
  function plain(text, max = 120) {
    const line = String(text ?? "").split("\n").map((l) => l
      .replace(/^\s*(#{1,6}|>|[-*+]|\d+[.)])\s+/, "")
      .replace(/```.*$/, "").replace(/\*\*|__|`/g, "").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/^\s*\|.*\|\s*$/, "").trim()).find((l) => l && !/^[-|:\s]+$/.test(l)) || "";
    return line.length > max ? line.slice(0, max) + "…" : line;
  }

  return { render, plain };
})();
