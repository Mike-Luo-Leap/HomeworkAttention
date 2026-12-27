import { htmlEscape } from "./ui";

export function sanitizeRichHtml(html: string): string {
  const parsed = new DOMParser().parseFromString(html, "text/html");
  const allowed = new Set(["B", "STRONG", "I", "EM", "U", "SPAN", "FONT", "BR"]);
  const clean = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) return htmlEscape(node.textContent ?? "");
    if (!(node instanceof HTMLElement)) return "";
    const children = Array.from(node.childNodes).map(clean).join("");
    if (!allowed.has(node.tagName)) return children;
    if (node.tagName === "SPAN" || node.tagName === "FONT") {
      const color = node.tagName === "FONT" ? node.getAttribute("color") ?? "" : node.style.color;
      return /^#[0-9a-f]{3,8}$/i.test(color) || /^rgb\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*\)$/.test(color)
        ? `<span style="color:${color}">${children}</span>`
        : children;
    }
    return node.tagName === "BR" ? "<br>" : `<${node.tagName.toLowerCase()}>${children}</${node.tagName.toLowerCase()}>`;
  };
  return Array.from(parsed.body.childNodes).map(clean).join("").trim();
}
