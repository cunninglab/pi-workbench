// Keep transcript markup as plain text in the fallback viewer.
export function renderMessage({ role, content }) {
  const article = document.createElement("article");
  const heading = document.createElement("strong");
  heading.textContent = role;
  const text = Array.isArray(content)
    ? content.map(block => block.text ?? "[" + block.type + "]").join("")
    : content;
  article.append(heading, "\n", text ?? "");
  return article;
}
