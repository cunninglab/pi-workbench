(() => {
  const $ = selector => document.querySelector(selector);
  const messages = $(".messages");
  const outline = $(".outline-list");
  const scroll = $(".chat-scroll");
  const composer = $(".composer");
  const input = $("textarea");
  const files = $('input[type="file"]');
  const create = $("#create");
  const banner = $(".banner");
  const sessions = new Map();
  const catalog = new Set();
  const drafts = new Map();
  let view;
  let headingId = 0;

  function element(tag, className, text) {
    const el = document.createElement(tag);
    el.className = className;
    if (text != null) el.textContent = text;
    return el;
  }

  function notice(message = "", type = "error") {
    banner.className = "banner " + type;
    banner.textContent = message;
    banner.hidden = !message;
  }

  async function api(path, body) {
    const response = await fetch("/api/sessions" + path, body && {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const text = await response.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error(`Unexpected response (HTTP ${response.status}): ${text.trim().slice(0, 200) || response.statusText}`);
    }
    if (!response.ok) throw new Error(data?.error || response.statusText);
    return data;
  }

  function drawer(open) {
    $(".sidebar").classList.toggle("open", open);
    document.body.classList.toggle("sidebar-open", open);
    $(".mobile-menu-toggle").setAttribute("aria-expanded", String(open));
  }
  $(".mobile-menu-toggle").onclick = () => drawer(!$(".sidebar").classList.contains("open"));
  $("#close").onclick = $(".sidebar-backdrop").onclick = () => drawer(false);
  document.addEventListener("keydown", event => {
    if (event.key === "Escape") drawer(false);
  });

  function state(session) {
    if (session.ownerKind === "archived") return "archived";
    return session.isStreaming ? "streaming" : "live";
  }

  function sessionList() {
    const nav = $(".session-list");
    nav.replaceChildren();
    const models = new Set(catalog);
    for (const session of sessions.values()) {
      const button = element("button", "session-item");
      button.classList.toggle("active", session === view?.session);
      button.title = session.cwd;
      button.style.overflowWrap = "anywhere";
      button.append(element("span", "status-dot " + state(session)), session.name || session.id);
      button.onclick = () => session === view?.session ? drawer(false) : select(session);
      nav.append(button);
      if (session.model) models.add(session.model);
    }
    $("#models").replaceChildren(...Array.from(models, model => new Option(model)));
  }

  function sendControls() {
    const { archived, draft } = view;
    $("#steer").disabled = $(".primary").disabled = archived || draft.sending || draft.reading > 0;
  }

  function controls() {
    const { session, archived } = view;
    const status = state(session);
    $("#status").className = "status-dot " + status;
    $("#status").title = status;
    $("#status").setAttribute("aria-label", status);
    $("#model").value = session.model;
    $("#thinking").value = session.thinkingLevel;
    $("#resume").hidden = !archived;
    composer.style.display = archived ? "none" : "";
    for (const el of document.querySelectorAll(".abort, #model, #thinking, #attach, textarea")) {
      el.disabled = archived;
    }
    sendControls();
  }

  function turn(role) {
    const block = element("article", "turn-block");
    const meta = element("div", "turn-meta", role);
    const say = element("div", "say");
    block.append(meta, say);
    messages.append(block);
    return { say, links: [], text: "", thinking: "" };
  }

  function render(target, parts) {
    for (const link of target.links) link.remove();
    target.links = [];
    target.say.replaceChildren();
    for (const part of parts) {
      if (part?.type === "text") {
        target.say.insertAdjacentHTML("beforeend", window.renderMarkdown(part.text));
      } else if (part?.type === "image" && files.accept.split(",").includes(part.mimeType)) {
        const image = element("img", "");
        image.alt = part.name || "Attached image";
        image.src = `data:${part.mimeType};base64,${part.dataBase64 ?? part.data}`;
        target.say.append(image);
      } else if (part?.type === "thinking" && part.thinking) {
        const details = element("details", "");
        details.append(element("summary", "", "Thinking"), element("p", "", part.thinking));
        target.say.append(details);
      } else if (part?.type === "toolCall") {
        target.say.append(element("code", "", part.arguments?.command || part.name));
      }
    }
    for (const heading of target.say.querySelectorAll("h1,h2,h3")) {
      heading.id = "heading-" + ++headingId;
      const link = element("a", "outline-item", heading.textContent);
      link.href = "#" + heading.id;
      outline.append(link);
      target.links.push(link);
    }
  }

  function follow() {
    return scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 48;
  }

  function delta(event) {
    const active = view.active ??= { ...turn("assistant"), id: event.messageId };
    if (event.channel === "thinking") active.thinking += event.delta;
    else active.text += event.delta;
    if (active.frame) return;
    active.frame = requestAnimationFrame(() => {
      active.frame = 0;
      const bottom = follow();
      render(active, [{ type: "thinking", thinking: active.thinking }, { type: "text", text: active.text }]);
      if (bottom) scroll.scrollTop = scroll.scrollHeight;
    });
  }

  function seal(message) {
    if (!message || typeof message.role !== "string" || message.role === "system") return;
    const streaming = message.role === "assistant" && view.active?.id === message.messageId && view.active;
    const target = streaming || turn(message.role);
    if (target === view.active) {
      cancelAnimationFrame(target.frame);
      view.active = null;
    }
    const parts = Array.isArray(message.content) ? message.content : [{ type: "text", text: message.content ?? "" }];
    if (message.role === "assistant") {
      for (const part of parts) {
        if (part?.type === "toolCall" && typeof part.arguments?.command === "string") {
          view.toolCommands.set(part.id, part.arguments.command);
        }
      }
    }
    if (message.role === "toolResult") {
      // Pi also seals tool output as a message. Keep large logs out of the prose renderer.
      const output = parts.filter(p => p?.type === "text").map(p => p.text).join("\n");
      const tool = view.completed.get(message.toolCallId) || toolCard(message.toolName || "Tool", view.toolCommands.get(message.toolCallId) || "", target.say);
      view.completed.delete(message.toolCallId);
      if (output && (!tool.lines.length || tool.previewOnly)) {
        tool.lines.length = 0;
        tool.partial = false;
        tool.list?.setLines([]);
        appendOutput(tool, output);
      }
      render(target, parts.filter(p => p?.type === "image"));
      target.say.prepend(tool.card);
      return;
    }
    render(target, parts);
  }

  function toolCard(name, command, parent = messages) {
    const card = element("section", "tool-card");
    const head = element("button", "tool-head");
    const body = element("div", "tool-body");
    const count = element("span", "", "0 lines");
    head.append(element("span", "tool-chevron", "›"), element("span", "tool-name", name),
      element("span", "tool-summary", command), count);
    head.title = command;
    head.setAttribute("aria-expanded", "false");
    body.hidden = true;
    card.append(head, body);
    parent.append(card);
    const tool = { card, count, lines: [], partial: false };
    head.onclick = () => {
      const open = card.classList.toggle("expanded");
      body.hidden = !open;
      head.setAttribute("aria-expanded", String(open));
      if (open) {
        tool.list ??= window.createVirtualList();
        body.replaceChildren(tool.list.el);
        tool.list.setLines(tool.lines);
      } else {
        body.replaceChildren();
        tool.list = null;
      }
    };
    return tool;
  }

  function appendOutput(tool, chunk) {
    if (!chunk) return;
    const rows = chunk.split("\n");
    const merge = tool.partial;
    if (merge) rows[0] = tool.lines.pop() + rows[0];
    tool.partial = !chunk.endsWith("\n");
    if (!tool.partial) rows.pop();
    for (const line of rows) tool.lines.push(line);
    if (!tool.finished) tool.count.textContent = tool.lines.length + " lines";
    if (merge) tool.list?.setLines(tool.lines);
    else tool.list?.appendLines(rows);
  }

  function replaceHistory(history) {
    cancelAnimationFrame(view.active?.frame);
    view.active = null;
    messages.replaceChildren();
    outline.replaceChildren();
    view.tools.clear();
    view.completed.clear();
    history.forEach(seal);
  }

  function receive(event) {
    const bottom = follow();
    const tool = view.tools.get(event.toolCallId);
    switch (event.kind) {
      case "snapshot":
        Object.assign(view.session, event.session);
        view.toolCommands = new Map(Object.entries(event.toolCommands ?? {}));
        replaceHistory(event.messages);
        if (event.inFlight?.text || event.inFlight?.thinking) {
          const { messageId, text, thinking } = event.inFlight;
          delta({ messageId, channel: "thinking", delta: thinking });
          delta({ messageId, channel: "text", delta: text });
        }
        controls();
        sessionList();
        break;
      case "status":
        notice();
        Object.assign(view.session, { model: event.model, thinkingLevel: event.thinkingLevel, isStreaming: event.isStreaming });
        controls();
        sessionList();
        break;
      case "message_delta": delta(event); break;
      case "message_sealed": seal(event); break;
      case "tool_start":
        view.toolCommands.set(event.toolCallId, event.command);
        view.tools.set(event.toolCallId, toolCard(event.toolName, event.command));
        break;
      case "tool_delta":
        if (tool) appendOutput(tool, event.chunk);
        break;
      case "tool_end":
        if (!tool) break;
        if (!tool.lines.length) {
          appendOutput(tool, event.preview);
          tool.previewOnly = true;
        }
        tool.count.textContent = (event.isError ? "Failed · " : "") + event.totalLines + " lines";
        tool.finished = true;
        view.completed.set(event.toolCallId, tool);
        view.tools.delete(event.toolCallId);
        break;
      case "context_edited":
        if (event.status === "adopted" && Array.isArray(event.messages)) replaceHistory(event.messages);
        messages.append(element("small", "banner " + (event.status === "adopted" ? "info" : "warning"),
          `Context edit ${event.status} (${event.beforeLen} → ${event.afterLen}) ${event.note || ""}`));
        break;
      case "error":
        $("#model").value = view.session.model;
        notice(event.message);
        break;
    }
    if (bottom) scroll.scrollTop = scroll.scrollHeight;
  }

  function connect(current) {
    const cursor = current.lastSeq ? "?lastEventId=" + current.lastSeq : "";
    const source = current.source = new EventSource("/api/sessions/" + current.path + "/events" + cursor);
    source.onopen = () => {
      if (view === current && banner.classList.contains("warning")) notice();
    };
    source.onmessage = ev => {
      if (view !== current) return;
      try {
        const event = JSON.parse(ev.data);
        const seq = Number(ev.lastEventId || event.seq);
        if (event.kind !== "snapshot" && seq <= current.lastSeq) return;
        receive(event);
        current.lastSeq = seq;
      } catch (error) {
        notice(error.message);
      }
    };
    source.onerror = async () => {
      source.close();
      if (view !== current) return;
      try {
        const data = await api("");
        if (view !== current) return;
        const session = data.sessions.find(item => item.id === current.session.id);
        if (!session || session.ownerKind === "archived") {
          Object.assign(current.session, session ?? { ownerKind: "archived", isStreaming: false });
          sessions.set(current.session.id, current.session);
          current.archived = true;
          notice();
          controls();
          sessionList();
          return;
        }
      } catch { /* A network failure leaves ownership unknown. Retry below. */ }
      if (view !== current) return;
      notice("Connection lost. Reconnecting…", "warning");
      current.retry = setTimeout(() => connect(current), 1500);
    };
  }

  async function select(session) {
    drawer(false);
    if (view) {
      view.source?.close();
      clearTimeout(view.retry);
      cancelAnimationFrame(view.active?.frame);
      view.draft.text = input.value;
    }
    notice();
    messages.replaceChildren();
    outline.replaceChildren();
    const draft = drafts.get(session.id) || { text: "", images: [], reading: 0, sending: false };
    drafts.set(session.id, draft);
    const current = view = { session, draft, archived: state(session) === "archived",
      path: encodeURIComponent(session.id), tools: new Map(), toolCommands: new Map(), completed: new Map(), lastSeq: 0 };
    input.value = draft.text;
    previews();
    controls();
    sessionList();
    try {
      if (!current.archived) return connect(current);
      const history = await api("/" + current.path + "/history");
      if (current !== view) return;
      history.messages.forEach(seal);
      scroll.scrollTop = scroll.scrollHeight;
    } catch (error) {
      if (view === current) notice(error.message);
    }
  }

  function showCreate() {
    create.hidden = false;
    drawer(true);
    create.elements.cwd.focus();
  }
  $("#new-session").onclick = $("#new-mobile").onclick = showCreate;
  $("#cancel").onclick = () => { create.hidden = true; };

  async function start(body) {
    const submit = create.querySelector("button");
    submit.disabled = $("#resume").disabled = true;
    try {
      const { session } = await api("", body);
      sessions.set(session.id, session);
      create.hidden = true;
      create.reset();
      await select(session);
    } catch (error) {
      drawer(false);
      notice(error.message);
    } finally {
      submit.disabled = $("#resume").disabled = false;
    }
  }
  create.onsubmit = event => {
    event.preventDefault();
    const name = create.elements.name.value.trim();
    start({ cwd: create.elements.cwd.value.trim(), ...(name && { name }) });
  };
  $("#resume").onclick = () => start({ resumeSessionId: view.session.id });

  async function command(body) {
    const current = view;
    if (!current || current.archived) return false;
    try {
      await api("/" + current.path + "/commands", body);
      return true;
    } catch (error) {
      if (current === view) {
        if (body.kind === "set_model") $("#model").value = current.session.model;
        notice(error.message);
      }
      return false;
    }
  }

  for (const button of document.querySelectorAll(".abort")) {
    button.onclick = () => command({ kind: "abort" });
  }
  $("#thinking").onchange = event => command({ kind: "set_thinking_level", level: event.target.value });
  $("#model").onchange = event => {
    const value = event.target.value.trim();
    const slash = value.indexOf("/");
    if (slash <= 0 || slash === value.length - 1) {
      notice("Enter a model as provider/model.");
      event.target.value = view.session.model;
      return;
    }
    command({ kind: "set_model", provider: value.slice(0, slash), modelId: value.slice(slash + 1) });
  };

  function previews() {
    const container = $(".image-previews");
    container.replaceChildren();
    const { images } = view.draft;
    for (const attachment of images) {
      const box = element("div", "image-preview");
      const img = element("img", "");
      img.src = `data:${attachment.mimeType};base64,${attachment.dataBase64}`;
      img.alt = attachment.name;
      const remove = element("button", "remove", "×");
      remove.type = "button";
      remove.setAttribute("aria-label", "Remove " + attachment.name);
      remove.onclick = () => {
        images.splice(images.indexOf(attachment), 1);
        previews();
      };
      box.append(img, remove);
      container.append(box);
    }
  }

  function attach(file) {
    if (!files.accept.split(",").includes(file.type) || !file.size || file.size > 15 * 1024 * 1024 * 0.75) {
      notice("Choose a PNG, JPEG, WebP or GIF up to 11.25 MiB.");
      return;
    }
    const { draft } = view;
    draft.reading++;
    sendControls();
    const reader = new FileReader();
    reader.onloadend = () => {
      draft.reading--;
      if (reader.result) {
        draft.images.push({ mimeType: file.type, dataBase64: reader.result.split(",")[1], name: file.name });
      } else if (view.draft === draft) notice("Could not read " + file.name);
      if (view.draft === draft) {
        previews();
        sendControls();
      }
    };
    reader.readAsDataURL(file);
  }
  $("#attach").onclick = () => files.click();
  files.onchange = () => {
    Array.from(files.files).forEach(attach);
    files.value = "";
  };
  input.onpaste = event => {
    const images = Array.from(event.clipboardData?.files || []).filter(file => file.type.startsWith("image/"));
    if (!images.length) return;
    event.preventDefault();
    images.forEach(attach);
  };

  async function send(deliverAs) {
    if (!view || view.archived) return;
    const { draft } = view;
    const text = input.value;
    const images = draft.images.slice();
    if (draft.sending || draft.reading || (!text.trim() && !images.length)) return;
    draft.sending = true;
    sendControls();
    const sent = await command({ kind: "prompt", text, images, deliverAs });
    draft.sending = false;
    if (sent) {
      draft.images = draft.images.filter(image => !images.includes(image));
      if (draft.text === text) draft.text = "";
      if (view.draft === draft && input.value === text) input.value = "";
    }
    if (view.draft === draft) {
      previews();
      sendControls();
    }
  }
  composer.onsubmit = event => {
    event.preventDefault();
    send("followUp");
  };
  $("#steer").onclick = () => send("steer");
  input.onkeydown = event => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      composer.requestSubmit();
    }
  };

  fetch("/api/models").then(response => response.json()).then(data => {
    for (const name of data.models ?? []) catalog.add(name);
    sessionList();
  }).catch(() => { /* Session models remain available offline. */ });

  api("").then(data => {
    for (const session of data.sessions) sessions.set(session.id, session);
    if (!sessions.size) return showCreate();
    const first = data.sessions.find(s => s.ownerKind !== "archived") ||
      data.sessions.reduce((a, b) => a.updatedAt >= b.updatedAt ? a : b);
    return select(first);
  }).catch(error => notice(error.message));
})();
