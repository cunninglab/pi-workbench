window.createVirtualList = function ({ rowHeight = 18, overscan = 6 } = {}) {
  const el = document.createElement("div");
  el.className = "vlist";
  const spacer = document.createElement("div");
  spacer.className = "vlist-spacer";
  el.append(spacer);
  let lines = [];

  function update() {
    const start = Math.max(0, Math.floor(el.scrollTop / rowHeight) - overscan);
    const count = Math.ceil(el.clientHeight / rowHeight) + 1 + 2 * overscan;
    const end = Math.min(lines.length, start + count);
    for (let i = start; i < end; i++) {
      let row = spacer.children[i - start];
      if (!row) {
        row = document.createElement("div");
        row.className = "vlist-row";
        row.style.height = row.style.lineHeight = rowHeight + "px";
        row.style.top = "0";
        spacer.append(row);
      }
      row.style.transform = `translateY(${i * rowHeight}px)`;
      row.textContent = lines[i];
    }
    while (spacer.childElementCount > Math.max(0, end - start)) spacer.lastChild.remove();
  }

  function resize() {
    spacer.style.height = lines.length * rowHeight + "px";
    el.style.height = Math.min(390, Math.max(1, lines.length) * rowHeight + 2) + "px";
    update();
  }

  el.addEventListener("scroll", update, { passive: true });
  return {
    el, update,
    setLines(next) { lines = next.slice(); resize(); },
    appendLines(next) { for (const line of next) lines.push(line); resize(); },
    lineCount() { return lines.length; },
  };
};
