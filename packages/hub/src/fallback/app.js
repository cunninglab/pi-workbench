import { renderMessage } from "./md.js";

const main = document.querySelector("main");
const id = new URLSearchParams(location.search).get("session");
const endpoint = id ? "/api/sessions/" + encodeURIComponent(id) + "/history" : "/api/sessions";
try {
  const response = await fetch(endpoint);
  if (!response.ok) throw new Error("Unable to load sessions");
  const data = await response.json();
  main.replaceChildren();
  if (id) {
    const title = document.createElement("h2");
    title.textContent = data.session.name;
    main.append(title);
    for (const message of data.messages) main.append(renderMessage(message));
    if (!data.messages.length) main.append("No messages yet.");
  } else {
    for (const session of data.sessions) {
      const row = document.createElement("p");
      const link = document.createElement("a");
      link.href = "/?session=" + encodeURIComponent(session.id);
      link.textContent = session.name || session.id;
      row.append(link, " · ", session.ownerKind, " · ", session.cwd);
      main.append(row);
    }
    if (!data.sessions.length) main.append("No sessions found.");
  }
} catch {
  main.textContent = "Could not load sessions. Refresh to try again.";
}
