/** Conversation composition, independent of interactive UI widgets. No executable styles or markup. */
export type ChatLayoutNode = {
  type: "text" | "image" | "row" | "column" | "grid";
  text?: string;
  image?: number;
  imageQuery?: string;
  alt?: string;
  caption?: string;
  aspect?: "portrait" | "video" | "square" | "natural";
  columns?: number;
  span?: number;
  weight?: number;
  gap?: number;
  align?: "start" | "center" | "end";
  children?: ChatLayoutNode[];
};

export type ChatLayoutSegment =
  | { kind: "prose"; text: string }
  | { kind: "layout"; node: ChatLayoutNode }
  | { kind: "pending" }
  | { kind: "error" };

const number = (v: unknown, min: number, max: number) => {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\s*-?\d+(?:\.\d+)?\s*(?:px)?\s*$/i.test(v) ? Number.parseFloat(v) : NaN;
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : undefined;
};
const string = (v: unknown) => typeof v === "string" ? v.slice(0, 24_000) : undefined;

const CONTAINER_TYPE_ALIASES: Record<string, "row" | "column" | "grid"> = {
  row: "row",
  hstack: "row",
  horizontal: "row",
  flex: "row",
  column: "column",
  col: "column",
  stack: "column",
  vstack: "column",
  vertical: "column",
  section: "column",
  container: "column",
  layout: "column",
  box: "column",
  card: "column",
  wrapper: "column",
  grid: "grid",
  masonry: "grid",
  gallery: "grid",
  collage: "grid",
};

/**
 * Sanitize common LLM JSON mistakes outside/inside strings:
 * - Strips // and /* *\/ comments outside strings
 * - Escapes raw newlines/tabs inside double-quoted strings
 * - Normalizes smart quotes and trailing commas
 */
function sanitizeLayoutJSON(raw: string): string {
  const normalized = raw
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2018\u2019]/g, "'");
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    const next = normalized[i + 1];
    if (inString) {
      if (escaped) {
        out += ch;
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        out += ch;
        escaped = true;
        continue;
      }
      if (ch === '"') {
        out += ch;
        inString = false;
        continue;
      }
      if (ch === "\n") { out += "\\n"; continue; }
      if (ch === "\r") { out += "\\r"; continue; }
      if (ch === "\t") { out += "\\t"; continue; }
      out += ch;
      continue;
    }
    if (ch === '"') {
      out += ch;
      inString = true;
      continue;
    }
    // Strip // line comments outside strings
    if (ch === "/" && next === "/") {
      while (i < normalized.length && normalized[i] !== "\n") i++;
      if (i < normalized.length) out += "\n";
      continue;
    }
    // Strip /* */ block comments outside strings
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < normalized.length && !(normalized[i] === "*" && normalized[i + 1] === "/")) i++;
      i++;
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, "$1").trim();
}

function parseLayoutJSON(value: string): unknown | null {
  try { return JSON.parse(value); } catch {
    const cleaned = sanitizeLayoutJSON(value);
    if (!cleaned) return null;
    try { return JSON.parse(cleaned); } catch {
      // Handle multiple adjacent JSON objects inside one chat-layout fence: "{...}\n{...}"
      if (cleaned.startsWith("{") && cleaned.endsWith("}")) {
        try {
          return JSON.parse(`[${cleaned.replace(/\}\s*\{/g, "},{")}]`);
        } catch {
          return null;
        }
      }
      return null;
    }
  }
}

/** Walk balanced object spans so good text/image leaves survive a broken parent JSON object. */
function recoverLayoutLeaves(value: string): ChatLayoutNode[] {
  const leaves: ChatLayoutNode[] = [];
  const starts: number[] = [];
  let quoted = false;
  let escaped = false;
  for (let end = 0; end < value.length; end++) {
    const char = value[end];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === "{") starts.push(end);
    else if (char === "}" && starts.length) {
      const start = starts.pop()!;
      const candidate = parseLayoutJSON(value.slice(start, end + 1));
      if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
        const type = String((candidate as Record<string, unknown>).type ?? "").toLowerCase();
        if (type === "text" || type === "image" || type === "markdown" || type === "paragraph" || type === "photo" || type === "img") {
          const leaf = validateChatLayout(candidate);
          if (leaf) leaves.push(leaf);
        }
      }
    }
  }
  return leaves;
}

function parseImageIndex(raw: unknown): number | undefined {
  if (typeof raw === "number") {
    return Number.isInteger(raw) && raw >= 0 && raw < 120 ? raw : undefined;
  }
  if (typeof raw === "string" && /^\s*\d+\s*$/.test(raw)) {
    const n = Number.parseInt(raw.trim(), 10);
    return Number.isInteger(n) && n >= 0 && n < 120 ? n : undefined;
  }
  return undefined;
}

export function validateChatLayout(value: unknown): ChatLayoutNode | null {
  let count = 0;
  function visit(val: unknown, depth: number): ChatLayoutNode | null {
    if (++count > 100 || depth > 8 || !val || typeof val !== "object") return null;
    if (Array.isArray(val)) {
      if (!val.length || val.length > 100) return null;
      const children = val.map((child) => visit(child, depth + 1)).filter((child): child is ChatLayoutNode => !!child);
      if (!children.length) return null;
      return children.length === 1 ? children[0] : { type: "column", children };
    }
    const v = val as Record<string, unknown>;

    // Unwrap common model wrapper shapes like {"layout": {...}} or {"root": {...}}
    if (v.type === undefined) {
      const wrapped = v.layout ?? v.root ?? v.node;
      if (wrapped && typeof wrapped === "object") return visit(wrapped, depth + 1);
      const rawChildren = v.children ?? v.items ?? v.nodes ?? v.blocks;
      if (Array.isArray(rawChildren)) {
        return visit({ ...v, type: v.columns ? "grid" : "column", children: rawChildren }, depth + 1);
      }
      return null;
    }

    const rawType = String(v.type).trim().toLowerCase();
    const normalizedType: ChatLayoutNode["type"] | null =
      rawType === "text" || rawType === "markdown" || rawType === "paragraph" || rawType === "prose"
        ? "text"
        : rawType === "image" || rawType === "img" || rawType === "photo"
          ? "image"
          : CONTAINER_TYPE_ALIASES[rawType] ?? null;

    if (!normalizedType) return null;

    const node: ChatLayoutNode = {
      type: normalizedType,
      span: number(v.span, 1, 6), weight: number(v.weight, 0.25, 4),
      gap: number(v.gap, 0, 32), columns: number(v.columns, 1, 6),
      align: ["start", "center", "end"].includes(String(v.align)) ? v.align as ChatLayoutNode["align"] : undefined,
    };
    if (node.type === "text") {
      node.text = string(v.text ?? v.content ?? v.markdown ?? v.body);
      return node.text?.trim() ? node : null;
    }
    if (node.type === "image") {
      node.image = parseImageIndex(v.image ?? v.imageIndex ?? v.index);
      node.alt = string(v.alt ?? v.title)?.slice(0, 500);
      node.caption = string(v.caption ?? v.description)?.slice(0, 1500);
      node.imageQuery = string(v.imageQuery ?? v.query ?? v.search)?.slice(0, 300)
        || (node.image === undefined ? (node.alt || node.caption)?.slice(0, 300) : undefined);
      const rawAspect = String(v.aspect ?? "").trim().toLowerCase();
      node.aspect = ["portrait", "video", "square", "natural"].includes(rawAspect)
        ? rawAspect as ChatLayoutNode["aspect"]
        : "natural";
      return node.image !== undefined || node.imageQuery?.trim() ? node : null;
    }
    const rawChildren = v.children ?? v.items ?? v.nodes ?? v.blocks;
    if (!Array.isArray(rawChildren) || !rawChildren.length || rawChildren.length > 100) return null;
    // One malformed child should not hide the rest of a useful composition.
    const children = rawChildren.map((child) => visit(child, depth + 1)).filter((child): child is ChatLayoutNode => !!child);
    if (!children.length) return null;
    node.children = children;
    return node;
  }
  return visit(value, 0);
}

/** Scan whole fences so examples inside other code fences remain ordinary code. */
export function splitChatLayouts(text: string, streaming = false): ChatLayoutSegment[] {
  const segments: ChatLayoutSegment[] = [];
  const fence = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)\r?\n/gm;
  let start = 0;
  let match: RegExpExecArray | null;
  while ((match = fence.exec(text))) {
    const marker = match[1];
    const closing = new RegExp(`^ {0,3}${marker[0]}{${marker.length},}[ \\t]*\\r?$`, "gm");
    closing.lastIndex = fence.lastIndex;
    const end = closing.exec(text);
    const isLayout = match[2].trim().toLowerCase() === "chat-layout";
    if (!isLayout) {
      if (!end) break;
      fence.lastIndex = closing.lastIndex;
      continue;
    }
    if (match.index > start) segments.push({ kind: "prose", text: text.slice(start, match.index) });
    if (!end) {
      if (streaming) segments.push({ kind: "pending" });
      else {
        const recovered = recoverLayoutLeaves(text.slice(fence.lastIndex));
        segments.push(recovered.length ? { kind: "layout", node: { type: "column", children: recovered } } : { kind: "error" });
      }
      start = text.length;
      break;
    }
    try {
      const body = text.slice(fence.lastIndex, end.index);
      const parsed = parseLayoutJSON(body);
      const node = validateChatLayout(parsed);
      if (node) segments.push({ kind: "layout", node });
      else {
        const recovered = recoverLayoutLeaves(body);
        segments.push(recovered.length ? { kind: "layout", node: { type: "column", children: recovered } } : { kind: "error" });
      }
    } catch {
      const recovered = recoverLayoutLeaves(text.slice(fence.lastIndex, end.index));
      segments.push(recovered.length ? { kind: "layout", node: { type: "column", children: recovered } } : { kind: "error" });
    }
    start = closing.lastIndex;
    fence.lastIndex = start;
  }
  // Hide a partially streamed opening tag before it can flash as code.
  const tail = text.slice(start);
  const partial = streaming ? /(?:^|\n) {0,3}`{3}chat(?:-layout)?[^\n]*$/.exec(tail) : null;
  if (partial) {
    if (partial.index) segments.push({ kind: "prose", text: tail.slice(0, partial.index) });
    segments.push({ kind: "pending" });
  } else if (tail) segments.push({ kind: "prose", text: tail });
  return segments;
}

export function hasChatLayoutImages(segments: ChatLayoutSegment[]): boolean {
  const hasImage = (n: ChatLayoutNode): boolean => n.type === "image" || !!n.children?.some(hasImage);
  return segments.some((s) => s.kind === "layout" && hasImage(s.node));
}

export function countChatLayoutImages(segments: ChatLayoutSegment[]): number {
  let total = 0;
  const visit = (node: ChatLayoutNode) => {
    if (node.type === "image") total++;
    node.children?.forEach(visit);
  };
  for (const seg of segments) {
    if (seg.kind === "layout") visit(seg.node);
  }
  return total;
}

/**
 * Build a clean Pinterest-ready fallback chat-layout block when a model fails to emit valid JSON
 * or under-delivers on an explicit requested count, replacing any broken chat-layout fence in-place.
 */
export function buildFallbackImageLayout(
  imageQuery: string,
  images: { alt?: string }[] = [],
  desiredCount = 4
): ChatLayoutNode {
  const target = Math.min(Math.max(1, Math.round(desiredCount)), 40);
  const count = images.length ? Math.min(images.length, target) : Math.min(target, 12);
  const children: ChatLayoutNode[] = Array.from({ length: count }, (_, idx) => {
    const alt = images[idx]?.alt?.trim();
    return {
      type: "image",
      image: idx,
      imageQuery,
      alt: alt || imageQuery,
      aspect: "natural",
    };
  });
  return {
    type: "grid",
    columns: count >= 9 ? 3 : 2,
    gap: 10,
    children,
  };
}

/**
 * Replace any broken chat-layout blocks in `text` with `fallback`, or insert `fallback`
 * cleanly into the prose if no chat-layout fence was present.
 */
export function injectFallbackChatLayout(text: string, fallback: ChatLayoutNode): string {
  const fenced = "```chat-layout\n" + JSON.stringify(fallback) + "\n```";
  const segments = splitChatLayouts(text);
  let inserted = false;
  const out: string[] = [];
  for (const seg of segments) {
    if (seg.kind === "prose") {
      out.push(seg.text);
    } else if (seg.kind === "layout") {
      out.push("```chat-layout\n" + JSON.stringify(seg.node) + "\n```");
    } else if (seg.kind === "error") {
      if (!inserted) {
        out.push(fenced);
        inserted = true;
      }
    }
  }
  if (inserted) return out.join("");
  const trimmed = text.trim();
  if (!trimmed) return fenced;
  // Insert after the first paragraph if there are multiple paragraphs, otherwise append.
  const firstBreak = trimmed.indexOf("\n\n");
  if (firstBreak !== -1) {
    return `${trimmed.slice(0, firstBreak)}\n\n${fenced}\n\n${trimmed.slice(firstBreak + 2)}`;
  }
  return `${trimmed}\n\n${fenced}`;
}
