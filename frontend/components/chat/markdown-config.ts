import { defaultSchema } from "rehype-sanitize";
import type { Options as SanitizeOptions } from "rehype-sanitize";

const SAFE_PROTOCOLS = new Set(["http:", "https:", "mailto:", "tel:"]);

/**
 * Whether an href is safe to render as an <a>.
 * Blocks javascript:, data:, vbscript: and protocol-relative (//, /\) URLs.
 */
export function isSafeUrl(href?: string | null): boolean {
  if (!href) return false;
  const trimmed = href.trim();
  if (!trimmed) return false;

  // Relative app routes (/events) and hash anchors (#section) are allowed.
  // Protocol-relative URLs (//evil.com, /\evil.com) are not.
  if (trimmed.startsWith("#")) return true;
  if (trimmed.startsWith("/")) {
    return !trimmed.startsWith("//") && !trimmed.startsWith("/\\");
  }

  try {
    const parsed = new URL(trimmed);
    return SAFE_PROTOCOLS.has(parsed.protocol.toLowerCase());
  } catch {
    return false;
  }
}

export function isExternalUrl(href: string): boolean {
  const trimmed = href.trim();
  return /^https?:\/\//i.test(trimmed) || /^mailto:/i.test(trimmed) || /^tel:/i.test(trimmed);
}

/**
 * Strict sanitize schema for AI chat markdown.
 * No script, style, iframe, form, img or event handlers.
 */
export const chatSanitizeSchema: SanitizeOptions = {
  ...defaultSchema,
  tagNames: [
    "p",
    "br",
    "strong",
    "b",
    "em",
    "i",
    "del",
    "s",
    "h1",
    "h2",
    "h3",
    "h4",
    "ul",
    "ol",
    "li",
    "blockquote",
    "code",
    "pre",
    "a",
    "table",
    "thead",
    "tbody",
    "tr",
    "th",
    "td",
    "hr",
    "span",
  ],
  attributes: {
    ...defaultSchema.attributes,
    a: ["href", "title"],
    code: ["className"],
    th: ["align"],
    td: ["align"],
  },
  protocols: {
    href: ["http", "https", "mailto", "tel"],
  },
  strip: ["script", "style", "iframe", "object", "embed", "form", "input", "textarea", "button"],
};

/**
 * Close an unterminated code fence while streaming so the layout does not break.
 * Never strips valid markdown characters.
 */
export function normalizeStreamingMarkdown(content: string, isStreaming = false): string {
  if (!content) return "";
  if (!isStreaming) return content;

  const fenceMatches = content.match(/```/g);
  if (fenceMatches && fenceMatches.length % 2 === 1) {
    return `${content}\n\`\`\``;
  }
  return content;
}
