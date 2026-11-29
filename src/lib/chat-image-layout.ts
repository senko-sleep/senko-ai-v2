import type { ChatLayoutNode } from "./chat-layout";

export interface ImageDimensions {
  width: number;
  height: number;
}

export interface ImageGroupItem {
  id: string;
  aspectRatio: number;
  hasCaption: boolean;
}

export type ImageGroupPlan<T extends ImageGroupItem> =
  | { mode: "single"; item: T }
  | { mode: "justified-row"; items: T[]; weights: number[] }
  | { mode: "hero-plus-row"; hero: T; row: T[]; weights: number[] }
  | { mode: "masonry"; columns: T[][] };

export type GridRun =
  | { kind: "image-run"; items: { node: ChatLayoutNode; index: number }[] }
  | { kind: "normal"; items: { node: ChatLayoutNode; index: number }[] };

const MIN_ASPECT = 0.38;
const MAX_ASPECT = 2.8;
const DEFAULT_NATURAL_ASPECT = 1.25;
const CAPTION_HEIGHT_COST = 0.22;
const ITEM_GAP_COST = 0.04;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Resolve the rendered width/height ratio of a layout image node.
 * Explicit fixed aspects override natural dimensions; "natural" uses measured dimensions.
 */
export function resolveImageAspect(
  aspect?: ChatLayoutNode["aspect"],
  dims?: ImageDimensions
): number {
  if (aspect === "portrait") return 3 / 4;
  if (aspect === "video") return 16 / 9;
  if (aspect === "square") return 1;
  if (dims && dims.width > 0 && dims.height > 0) {
    return clamp(dims.width / dims.height, MIN_ASPECT, MAX_ASPECT);
  }
  return DEFAULT_NATURAL_ASPECT;
}

/**
 * Compute flex-grow weights for a justified horizontal row so every image
 * scales to the same pixel height without cropping or leaving vertical voids.
 */
export function computeJustifiedWeights(ratios: number[]): number[] {
  if (!ratios.length) return [];
  const clamped = ratios.map((r) => clamp(Number.isFinite(r) && r > 0 ? r : DEFAULT_NATURAL_ASPECT, MIN_ASPECT, MAX_ASPECT));
  const min = Math.min(...clamped);
  // Normalize around 1 so CSS flex values stay clean and readable.
  return clamped.map((r) => Number((r / min).toFixed(4)));
}

function estimateColumnCost(item: ImageGroupItem): number {
  const ratio = clamp(item.aspectRatio, MIN_ASPECT, MAX_ASPECT);
  return 1 / ratio + (item.hasCaption ? CAPTION_HEIGHT_COST : 0) + ITEM_GAP_COST;
}

function columnImbalance(heights: number[]): number {
  if (heights.length <= 1) return 0;
  const max = Math.max(...heights);
  const min = Math.min(...heights);
  return max > 0 ? (max - min) / max : 0;
}

function packWithOrder<T extends ImageGroupItem>(
  ordered: T[],
  columnCount: number
): { columns: T[][]; heights: number[] } {
  const cols: T[][] = Array.from({ length: columnCount }, () => []);
  const heights = new Array<number>(columnCount).fill(0);
  for (const item of ordered) {
    let shortest = 0;
    for (let c = 1; c < columnCount; c++) {
      if (heights[c] < heights[shortest] - 1e-6) shortest = c;
    }
    cols[shortest].push(item);
    heights[shortest] += estimateColumnCost(item);
  }
  return { columns: cols, heights };
}

/**
 * Pack items into Pinterest-style vertical columns using real aspect ratios.
 * Keeps original reading order when already balanced; switches to tallest-first (LPT)
 * when a late tall portrait would otherwise leave a large empty gap.
 */
export function packMasonryColumns<T extends ImageGroupItem>(
  items: T[],
  columnCount: number
): { columns: T[][]; imbalance: number } {
  const count = Math.max(1, Math.min(columnCount, items.length));
  if (count === 1) return { columns: [items], imbalance: 0 };

  const inOrder = packWithOrder(items, count);
  const inOrderImbalance = columnImbalance(inOrder.heights);
  if (inOrderImbalance <= 0.18) {
    return { columns: inOrder.columns, imbalance: inOrderImbalance };
  }

  const byHeightDesc = [...items].sort((a, b) => estimateColumnCost(b) - estimateColumnCost(a));
  const lpt = packWithOrder(byHeightDesc, count);
  const lptImbalance = columnImbalance(lpt.heights);
  if (lptImbalance + 0.05 < inOrderImbalance) {
    return { columns: lpt.columns, imbalance: lptImbalance };
  }
  return { columns: inOrder.columns, imbalance: inOrderImbalance };
}

/**
 * Choose the tightest, gap-free Pinterest/editorial arrangement for a group of images
 * using every image's actual aspect ratio and caption presence.
 */
export function planImageGroup<T extends ImageGroupItem>(
  items: T[],
  preferredColumns: number,
  options?: { isCompact?: boolean; explicitColumns?: boolean }
): ImageGroupPlan<T> {
  if (items.length <= 1) {
    return { mode: "single", item: items[0] };
  }

  const isCompact = Boolean(options?.isCompact);
  const maxCols = isCompact ? 2 : 4;

  // 2 images: always a justified equal-height row -> 0px vertical gap regardless of portrait vs landscape.
  if (items.length === 2) {
    return {
      mode: "justified-row",
      items,
      weights: computeJustifiedWeights(items.map((i) => i.aspectRatio)),
    };
  }

  // 3 images: pick between 3-up justified row, balanced 2-col masonry, or hero + 2-up justified row.
  if (items.length === 3) {
    const sumR = items.reduce((acc, item) => acc + item.aspectRatio, 0);
    if (!isCompact && preferredColumns >= 3 && sumR <= 4.35) {
      return {
        mode: "justified-row",
        items,
        weights: computeJustifiedWeights(items.map((i) => i.aspectRatio)),
      };
    }
    const twoCol = packMasonryColumns(items, 2);
    // If 2-column masonry is well-balanced (e.g. 1 tall portrait vs 2 landscapes), use it!
    if (twoCol.imbalance <= 0.34) {
      return { mode: "masonry", columns: twoCol.columns };
    }
    // Otherwise (e.g. 3 wide landscapes), promote the widest image to a full-width hero
    // above a 2-up justified row -> 0px gap!
    let widestIdx = 0;
    for (let i = 1; i < items.length; i++) {
      if (items[i].aspectRatio > items[widestIdx].aspectRatio) widestIdx = i;
    }
    const hero = items[widestIdx];
    const rest = items.filter((_, i) => i !== widestIdx);
    return {
      mode: "hero-plus-row",
      hero,
      row: rest,
      weights: computeJustifiedWeights(rest.map((i) => i.aspectRatio)),
    };
  }

  // 4+ images: Pinterest-style balanced masonry.
  let cols = preferredColumns;
  if (!options?.explicitColumns && !isCompact && items.length >= 5 && cols < 3) {
    cols = 3;
  }
  cols = clamp(Math.round(cols), 2, Math.min(maxCols, items.length));
  const packed = packMasonryColumns(items, cols);
  return { mode: "masonry", columns: packed.columns };
}

/**
 * Partition a grid's children into consecutive runs of non-spanned images (which benefit from
 * justified-row / Pinterest masonry packing) vs normal grid items (text, full-span heroes, mixed).
 */
export function partitionGridRuns(
  children: ChatLayoutNode[],
  columns: number
): GridRun[] {
  const runs: GridRun[] = [];
  let i = 0;
  while (i < children.length) {
    const start = i;
    while (
      i < children.length &&
      children[i].type === "image" &&
      Math.round(children[i].span ?? 1) <= 1
    ) {
      i++;
    }
    const imageCount = i - start;
    if (imageCount >= 2) {
      const items = [];
      for (let j = start; j < i; j++) items.push({ node: children[j], index: j });
      runs.push({ kind: "image-run", items });
      continue;
    }
    // Rewind if only 1 image (keep it in the normal run so mixed [image, text, image] grids stay intact)
    i = start;
    const normalItems: { node: ChatLayoutNode; index: number }[] = [];
    while (i < children.length) {
      // Stop if a run of >= 2 consecutive non-spanned images starts here.
      if (
        children[i].type === "image" &&
        Math.round(children[i].span ?? 1) <= 1 &&
        i + 1 < children.length &&
        children[i + 1].type === "image" &&
        Math.round(children[i + 1].span ?? 1) <= 1
      ) {
        break;
      }
      normalItems.push({ node: children[i], index: i });
      i++;
    }
    if (normalItems.length) {
      // If a single full-span image is followed by an image-run, it's in its own normal run and renders full-width.
      void columns;
      runs.push({ kind: "normal", items: normalItems });
    }
  }
  return runs;
}
