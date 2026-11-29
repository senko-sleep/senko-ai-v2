"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { RichMessageContent } from "../ui-renderer/dynamic-ui-renderer";
import { SmartImage } from "../ui-renderer/smart-image";
import type { ChatLayoutNode, ChatLayoutSegment } from "@/lib/chat-layout";
import {
  partitionGridRuns,
  planImageGroup,
  resolveImageAspect,
  type ImageDimensions,
  type ImageGroupItem,
} from "@/lib/chat-image-layout";
import { createSeededRng } from "@/lib/image-selection";
import type { Msg } from "./lib";
import "./chat-composition.css";

type Props = {
  segments: ChatLayoutSegment[];
  images?: Msg["scrapedImages"];
  messageId: string;
  streaming?: boolean;
  uiImages?: Record<string, string[]>;
  onSendMessage?: (text: string) => void;
  onRunPrompt?: (text: string) => void;
};

const IMAGE_STOP_WORDS = new Set(["the", "and", "for", "with", "from", "that", "this", "into", "photo", "image", "picture", "show", "real", "official"]);

function imageTerms(value: string): string[] {
  return [...new Set(value.toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}]+/gu, " ").trim().split(/\s+/)
    .filter((term) => term.length > 2 && !IMAGE_STOP_WORDS.has(term)))];
}

function imageHost(url?: string): string {
  if (!url) return "";
  try {
    return new URL(url).hostname.replace(/^www\./i, "").toLowerCase();
  } catch {
    return "";
  }
}

/** Match layout slots to image-search metadata with deterministic per-message seeding and host diversity. */
function chooseImages(segments: ChatLayoutSegment[], images: Props["images"], messageId: string): Map<ChatLayoutNode, number> {
  const assignments = new Map<ChatLayoutNode, number>();
  if (!images?.length) return assignments;
  const slots: { node: ChatLayoutNode; query: string; original?: number }[] = [];
  const visit = (node: ChatLayoutNode) => {
    if (node.type === "image") slots.push({ node, query: node.imageQuery || node.alt || node.caption || "", original: node.image });
    node.children?.forEach(visit);
  };
  segments.forEach((segment) => { if (segment.kind === "layout") visit(segment.node); });
  slots.sort((a, b) => imageTerms(b.query).length - imageTerms(a.query).length);
  const rng = createSeededRng(messageId || "senko-chat-layout");
  const used = new Set<number>();
  const hostCounts = new Map<string, number>();

  for (const slot of slots) {
    const terms = imageTerms(slot.query);
    let bestScore = 0;
    const scored: { index: number; score: number }[] = [];

    for (let i = 0; i < images.length; i++) {
      if (used.has(i)) continue;
      const image = images[i];
      const alt = imageTerms(image.alt || "");
      const source = imageTerms(image.source || "");
      const urlTerms = imageTerms(image.url || "");
      const altHits = terms.filter((term) => alt.includes(term)).length;
      const sourceHits = terms.filter((term) => source.includes(term) || urlTerms.includes(term)).length;
      const rawScore = (terms.length ? altHits / terms.length : 0) + (terms.length ? (sourceHits / terms.length) * 0.25 : 0);
      const host = imageHost(image.url);
      const hostPenalty = host ? (hostCounts.get(host) ?? 0) * 0.15 : 0;
      const score = rawScore - hostPenalty;
      if (rawScore > 0) {
        scored.push({ index: i, score });
        if (score > bestScore) bestScore = score;
      }
    }

    let picked: number | undefined;
    if (scored.length) {
      // Pick deterministically (via messageId seed) among the top-scoring band so repeated queries vary.
      const topBand = scored.filter((c) => c.score >= bestScore - 0.15);
      picked = topBand[Math.floor(rng() * topBand.length)]?.index;
    }

    // If metadata cannot distinguish candidates, respect the model's choice;
    // if its index is outside this message's actual result batch, use the first
    // unused result instead of leaving an empty image slot.
    if (picked === undefined) {
      const originalIsAvailable = slot.original !== undefined && slot.original >= 0 && slot.original < images.length && !used.has(slot.original);
      const firstAvailable = images.findIndex((_, index) => !used.has(index));
      picked = originalIsAvailable ? slot.original : firstAvailable >= 0 ? firstAvailable : undefined;
    }
    if (picked !== undefined && picked >= 0 && picked < images.length && !used.has(picked)) {
      assignments.set(slot.node, picked);
      used.add(picked);
      const host = imageHost(images[picked]?.url);
      if (host) hostCounts.set(host, (hostCounts.get(host) ?? 0) + 1);
    }
  }
  return assignments;
}

function isVisualOnlyNode(node: ChatLayoutNode): boolean {
  if (node.type === "image") return true;
  if (node.type === "text") return false;
  return Boolean(node.children?.length && node.children.every(isVisualOnlyNode));
}

function tightImageGap(gap?: number): number {
  if (gap === undefined) return 10;
  return Math.min(Math.max(gap, 4), 12);
}

interface PositionedImageItem extends ImageGroupItem {
  node: ChatLayoutNode;
  path: string;
}

export function ChatComposition({ segments, images, ...rich }: Props) {
  const imageAssignments = useMemo(() => chooseImages(segments, images, rich.messageId), [segments, images, rich.messageId]);
  const slotOrder = useMemo(() => {
    const map = new Map<ChatLayoutNode, number>();
    let idx = 0;
    const visit = (node: ChatLayoutNode) => {
      if (node.type === "image") map.set(node, idx++);
      node.children?.forEach(visit);
    };
    segments.forEach((segment) => { if (segment.kind === "layout") visit(segment.node); });
    return map;
  }, [segments]);
  const [dimsMap, setDimsMap] = useState<Record<string, ImageDimensions>>({});
  const [isCompact, setIsCompact] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = rootRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = (width: number) => {
      if (width > 0) setIsCompact(width <= 480);
    };
    update(el.getBoundingClientRect().width);
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width;
      if (typeof width === "number") update(width);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const handleDimensions = useCallback((path: string, dims: ImageDimensions) => {
    setDimsMap((prev) => {
      const existing = prev[path];
      if (existing && existing.width === dims.width && existing.height === dims.height) {
        return prev;
      }
      return { ...prev, [path]: dims };
    });
  }, []);

  function renderImageFigure(node: ChatLayoutNode, path: string, weightOverride?: number) {
    const assignedImage = imageAssignments.get(node);
    const imageIndex = assignedImage ?? (node.image !== undefined && node.image < (images?.length || 0) ? node.image : undefined);
    const dims = dimsMap[path];
    const style = {
      "--chat-weight": weightOverride ?? node.weight ?? 1,
      "--chat-span": Math.round(node.span ?? 1),
    } as CSSProperties;
    return (
      <div key={path} className="sk-chat-piece sk-chat-image" style={style}>
        <figure className="m-0 min-w-0">
          <SmartImage
            imageUrl={imageIndex !== undefined ? images?.[imageIndex]?.url : undefined}
            imageQuery={node.imageQuery || (imageIndex === undefined ? node.alt || node.caption : undefined)}
            sourceUrl={imageIndex !== undefined ? images?.[imageIndex]?.source : undefined}
            alt={node.alt || (imageIndex !== undefined ? images?.[imageIndex]?.alt : undefined) || node.imageQuery || "Image"}
            width={node.aspect === "natural" ? dims?.width : undefined}
            height={node.aspect === "natural" ? dims?.height : undefined}
            aspect={node.aspect}
            candidateOffset={slotOrder.get(node) ?? 0}
            onDimensions={(d) => handleDimensions(path, d)}
            quietActions
          />
          {node.caption ? (
            <figcaption className="mt-1 text-[11.5px] leading-snug text-[var(--sk-muted)]">
              {node.caption}
            </figcaption>
          ) : null}
        </figure>
      </div>
    );
  }

  function renderImageGroup(
    items: { node: ChatLayoutNode; path: string }[],
    preferredColumns: number,
    gap: number,
    explicitColumns: boolean,
    key: string
  ) {
    const positioned: PositionedImageItem[] = items.map(({ node, path }) => ({
      id: path,
      node,
      path,
      aspectRatio: resolveImageAspect(node.aspect, dimsMap[path]),
      hasCaption: Boolean(node.caption?.trim()),
    }));

    const plan = planImageGroup(positioned, preferredColumns, { isCompact, explicitColumns });

    if (plan.mode === "single") {
      return renderImageFigure(plan.item.node, plan.item.path);
    }

    if (plan.mode === "justified-row") {
      return (
        <div key={key} className="sk-chat-piece sk-chat-image-row" style={{ gap }}>
          {plan.items.map((item, idx) => renderImageFigure(item.node, item.path, plan.weights[idx]))}
        </div>
      );
    }

    if (plan.mode === "hero-plus-row") {
      return (
        <div key={key} className="sk-chat-piece sk-chat-image-stack" style={{ gap }}>
          {renderImageFigure(plan.hero.node, plan.hero.path)}
          <div className="sk-chat-piece sk-chat-image-row" style={{ gap }}>
            {plan.row.map((item, idx) => renderImageFigure(item.node, item.path, plan.weights[idx]))}
          </div>
        </div>
      );
    }

    return (
      <div key={key} className="sk-chat-piece sk-chat-masonry" style={{ gap }}>
        {plan.columns.map((col, colIdx) => (
          <div key={`${key}-c${colIdx}`} className="sk-chat-masonry-col" style={{ gap }}>
            {col.map((item) => renderImageFigure(item.node, item.path))}
          </div>
        ))}
      </div>
    );
  }

  function render(node: ChatLayoutNode, path: string, key: string | number) {
    if (node.type === "image") {
      return renderImageFigure(node, path);
    }

    if (node.type === "text") {
      const style = {
        "--chat-weight": node.weight ?? 1,
        "--chat-span": Math.round(node.span ?? 1),
      } as CSSProperties;
      return (
        <div key={key} className="sk-chat-piece sk-chat-text" style={style}>
          <RichMessageContent {...rich} text={node.text!} />
        </div>
      );
    }

    const children = node.children ?? [];

    // Pure image row: use aspect-aware justified row (or masonry for 4+ images) so all heights align cleanly.
    if (node.type === "row" && children.length >= 2 && children.every((c) => c.type === "image")) {
      const gap = tightImageGap(node.gap);
      return renderImageGroup(
        children.map((child, idx) => ({ node: child, path: `${path}.${idx}` })),
        children.length,
        gap,
        false,
        String(key)
      );
    }

    // Grid: partition consecutive non-spanned image runs into justified rows / Pinterest masonry,
    // while keeping mixed text+image grids and full-span heroes in natural flow.
    if (node.type === "grid" && children.length > 0) {
      const columns = Math.round(node.columns ?? 2);
      const runs = partitionGridRuns(children, columns);
      const hasImageRun = runs.some((r) => r.kind === "image-run");
      if (hasImageRun) {
        const gap = tightImageGap(node.gap);
        if (runs.length === 1 && runs[0].kind === "image-run") {
          return renderImageGroup(
            runs[0].items.map(({ node: child, index }) => ({ node: child, path: `${path}.${index}` })),
            columns,
            gap,
            node.columns !== undefined,
            String(key)
          );
        }
        return (
          <div key={key} className="sk-chat-piece sk-chat-image-stack" style={{ gap }}>
            {runs.map((run, runIdx) => {
              if (run.kind === "image-run") {
                return renderImageGroup(
                  run.items.map(({ node: child, index }) => ({ node: child, path: `${path}.${index}` })),
                  columns,
                  gap,
                  node.columns !== undefined,
                  `${path}-r${runIdx}`
                );
              }
              if (run.items.length === 1 && Math.round(run.items[0].node.span ?? 1) >= columns) {
                const only = run.items[0];
                return render(only.node, `${path}.${only.index}`, `${path}-n${runIdx}`);
              }
              const gridStyle = {
                "--chat-columns": columns,
                gap: node.gap ?? 12,
                alignItems: node.align ?? "start",
              } as CSSProperties;
              return (
                <div key={`${path}-n${runIdx}`} className="sk-chat-piece sk-chat-grid" style={gridStyle}>
                  {run.items.map(({ node: child, index }) => render(child, `${path}.${index}`, index))}
                </div>
              );
            })}
          </div>
        );
      }
    }

    const gap = node.type === "column" && isVisualOnlyNode(node)
      ? tightImageGap(node.gap)
      : (node.gap ?? 16);

    const style = {
      "--chat-weight": node.weight ?? 1,
      "--chat-span": Math.round(node.span ?? 1),
      "--chat-columns": Math.round(node.columns ?? 2),
      gap,
      alignItems: node.align ?? "start",
    } as CSSProperties;

    return (
      <div key={key} className={`sk-chat-piece sk-chat-${node.type}`} style={style}>
        {children.map((child, i) => render(child, `${path}.${i}`, i))}
      </div>
    );
  }

  return (
    <div ref={rootRef} className="sk-chat-composition space-y-2.5">
      {segments.map((segment, i) => {
        if (segment.kind === "prose") return <RichMessageContent key={i} {...rich} text={segment.text} />;
        if (segment.kind === "layout") return render(segment.node, String(i), i);
        if (segment.kind === "pending") return <div key={i} role="status" aria-label="Composing response" className="h-16 animate-pulse rounded-xl bg-[var(--sk-surface)]" />;
        return <p key={i} role="status" className="text-sm text-[var(--sk-muted)]">This part of the response could not be displayed. Try regenerating the reply.</p>;
      })}
    </div>
  );
}
