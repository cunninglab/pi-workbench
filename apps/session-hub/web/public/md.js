(() => {
  function escape(text) {
    return text.replace(/&(?!(?:[a-zA-Z][\w]*|#\d+|#x[\da-fA-F]+);)/g, "&amp;")
      .replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  // Match only escaped source. Never run markup substitutions over generated HTML.
  function inline(text) {
    return text.replace(/`([^`]+)`|\[([^\[\]]*)\]\(((?:[^()\n]|\([^()\n]*\))*)\)|\*\*([^*]+)\*\*|\*([^*]+)\*/g,
      (_, code, label, url, strong, em) => {
        if (code !== undefined) return `<code>${code}</code>`;
        if (label !== undefined) {
          if (!/^https?:\/\/\S+$/i.test(url)) return label;
          return `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`;
        }
        return strong ? `<strong>${strong}</strong>` : `<em>${em}</em>`;
      });
  }

  function cells(line) {
    const fields = line.trim().split(/(?<!\\)\|/);
    if (!fields[0]) fields.shift();
    if (!fields.at(-1)) fields.pop();
    return fields.map(field => field.trim().replace(/\\\|/g, "|"));
  }

  function row(fields, tag) {
    return "<tr>" + fields.map(field => `<${tag}>${inline(field)}</${tag}>`).join("") + "</tr>";
  }

  const marker = /^( *)([-+*]|\d+\.) +(.+)$/;
  function blocks(lines, depth = 0) {
    if (depth > 48) return `<pre>${lines.join("\n")}</pre>`;
    let i = 0;
    const html = [];
    let paragraph = [];
    function flush() {
      if (paragraph.length) html.push("<p>" + paragraph.map(inline).join("<br>") + "</p>");
      paragraph = [];
    }

    while (i < lines.length) {
      const line = lines[i++];
      const fence = /^ {0,3}(`{3,})/.exec(line);
      const heading = /^(#{1,4}) +(.+)$/.exec(line);
      const item = marker.exec(line);
      const divider = line.includes("|") && lines[i]?.includes("|") ? cells(lines[i]) : [];
      if (!line.trim()) {
        flush();
      } else if (fence) {
        flush();
        const start = i;
        while (i < lines.length) {
          const close = /^ {0,3}(`+)\s*$/.exec(lines[i]);
          if (close && close[1].length >= fence[1].length) break;
          i++;
        }
        html.push("<pre><code>" + lines.slice(start, i).join("\n") + "</code></pre>");
        if (i < lines.length) i++;
      } else if (heading) {
        flush();
        const tag = "h" + heading[1].length;
        html.push(`<${tag}>${inline(heading[2])}</${tag}>`);
      } else if (line.startsWith("&gt;")) {
        flush();
        const quote = [line];
        while (lines[i]?.startsWith("&gt;")) quote.push(lines[i++]);
        html.push("<blockquote>" + blocks(quote.map(s => s.replace(/^&gt; ?/, "")), depth + 1) + "</blockquote>");
      } else if (item) {
        flush();
        const indent = item[1].length;
        const ordered = item[2].endsWith(".");
        const tag = ordered ? "ol" : "ul";
        html.push(`<${tag}>`);
        const padding = " ".repeat(indent + 1);
        let current = item;
        while (true) {
          html.push("<li>", inline(current[3]));
          const children = [];
          while (lines[i]?.startsWith(padding)) children.push(lines[i++].slice(indent + 1));
          if (children.length) html.push(blocks(children, depth + 1));
          html.push("</li>");
          current = marker.exec(lines[i] || "");
          if (!current || current[1].length !== indent || current[2].endsWith(".") !== ordered) break;
          i++;
        }
        html.push(`</${tag}>`);
      } else if (divider.length && divider.every(s => /^:?-+:?$/.test(s)) && divider.length === cells(line).length) {
        flush();
        i++;
        html.push('<div class="table-wrap"><table><thead>', row(cells(line), "th"), "</thead><tbody>");
        while (lines[i]?.includes("|")) html.push(row(cells(lines[i++]), "td"));
        html.push("</tbody></table></div>");
      } else {
        paragraph.push(line);
      }
    }
    flush();
    return html.join("");
  }

  window.renderMarkdown = text => blocks(escape(String(text).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")).split(/\r?\n/));
})();
