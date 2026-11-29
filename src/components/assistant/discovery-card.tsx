"use client";

import { useEffect, useId, useState } from "react";
import {
  AlertCircle,
  ArrowRight,
  ArrowLeft,
  ArrowUpRight,
  Check,
  ChevronDown,
  Compass,
  ExternalLink,
  Eye,
  Globe,
  Loader2,
  MonitorPlay,
  RefreshCw,
  Sparkles,
} from "lucide-react";
import type {
  DiscoveryAction,
  DiscoveryCard as DiscoveryCardData,
  DiscoveryItemChoice,
  DiscoverySiteChoice,
  DiscoveryStep,
} from "@/lib/discovery/types";

function formatDuration(ms?: number): string | null {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return null;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function faviconUrl(domain: string): string {
  return `https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=32`;
}

/** Compact, expandable execution timeline. Auto-collapses into a crisp summary when finished. */
export function AgentActivityTimeline({
  steps,
  elapsedMs,
  defaultExpanded = false,
}: {
  steps: DiscoveryStep[];
  elapsedMs?: number;
  defaultExpanded?: boolean;
}) {
  const hasRunning = steps.some((s) => s.status === "running");
  const hasError = steps.some((s) => s.status === "error");
  const [expanded, setExpanded] = useState(defaultExpanded || hasRunning);
  const disclosureId = useId();
  const doneCount = steps.filter((s) => s.status === "done").length;
  const errorCount = steps.filter((s) => s.status === "error").length;
  const totalTime = formatDuration(elapsedMs);

  useEffect(() => {
    setExpanded(hasRunning);
  }, [hasRunning]);

  return (
    <div className="border-b border-[var(--sk-line)]/60 bg-white/[0.015]">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        aria-expanded={expanded}
        aria-controls={disclosureId}
        className="flex w-full items-center justify-between gap-2 px-3.5 py-2 text-left text-[12px] text-[var(--sk-muted)] transition hover:text-[var(--sk-text)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--sk-accent)]"
      >
        <span className="flex min-w-0 items-center gap-2">
          {hasRunning ? (
            <Loader2 size={12} className="shrink-0 animate-spin text-[var(--sk-accent)]" aria-hidden />
          ) : hasError ? (
            <AlertCircle size={12} className="shrink-0 text-[var(--sk-danger,#f87171)]" aria-hidden />
          ) : (
            <Check size={12} className="shrink-0 text-emerald-400" aria-hidden />
          )}
          <span className="truncate font-medium text-[var(--sk-text)]/90">
            {hasRunning
              ? steps.find((s) => s.status === "running")?.label || "Working…"
              : hasError
                ? `${doneCount ? `${doneCount} completed · ` : ""}${errorCount} failed`
                : `Completed ${doneCount} step${doneCount === 1 ? "" : "s"}`}
          </span>
          {totalTime && !hasRunning && (
            <span className="shrink-0 text-[12px] text-[var(--sk-faint)]">· {totalTime}</span>
          )}
        </span>
        <ChevronDown
          size={13}
          className={`shrink-0 text-[var(--sk-faint)] transition-transform duration-200 ${expanded ? "rotate-180" : ""}`}
          aria-hidden
        />
      </button>

      <div id={disclosureId} hidden={!expanded}>
        <ol className="space-y-1.5 px-3.5 pb-3 pt-0.5">
          {steps.map((step) => {
            const dur = formatDuration(step.durationMs);
            return (
              <li key={step.id} className="flex items-start gap-2.5 text-[12px] leading-snug">
                <span className="mt-0.5 flex h-3.5 w-3.5 shrink-0 items-center justify-center">
                  {step.status === "done" ? (
                    <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                  ) : step.status === "running" ? (
                    <Loader2 size={11} className="animate-spin text-[var(--sk-accent)]" />
                  ) : step.status === "error" ? (
                    <span className="h-1.5 w-1.5 rounded-full bg-[var(--sk-danger,#f87171)]" />
                  ) : (
                    <span className="h-1.5 w-1.5 rounded-full bg-[var(--sk-line)]" />
                  )}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline justify-between gap-2">
                    <span className={step.status === "error" ? "text-[var(--sk-muted)]" : "text-[var(--sk-text)]/90"}>
                      {step.label}
                    </span>
                    {dur && <span className="shrink-0 text-[12px] text-[var(--sk-faint)]">{dur}</span>}
                  </div>
                  {(step.detail || step.url) && (
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[12px] text-[var(--sk-faint)]">
                      {step.detail && <span className="truncate">{step.detail}</span>}
                      {step.url && (
                        <a
                          href={step.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-0.5 text-[var(--sk-accent-ink)] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--sk-accent)]"
                        >
                          {(() => {
                            try { return new URL(step.url).hostname.replace(/^www\./, ""); } catch { return step.url; }
                          })()}
                          <ArrowUpRight size={10} />
                        </a>
                      )}
                    </div>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      </div>
    </div>
  );
}

/** Clean loading skeleton for pending discovery transitions. */
export function DiscoverySkeleton() {
  return (
    <div className="space-y-2.5 p-3.5" aria-busy="true" aria-label="Loading choices">
      <div className="grid gap-2" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 17rem), 1fr))" }}>
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="h-16 animate-pulse rounded-xl bg-white/[0.04]" />
        ))}
      </div>
    </div>
  );
}

/** Interactive website / source selector — modern, airy cards without numbered clutter. */
export function SourceSelectorGrid({
  sites,
  taskId,
  disabled,
  onAction,
}: {
  sites: DiscoverySiteChoice[];
  taskId: string;
  disabled?: boolean;
  onAction?: (action: DiscoveryAction) => void;
}) {
  return (
    <div className="space-y-3 p-3.5">
      <div className="grid gap-2" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 17rem), 1fr))" }}>
        {sites.map((site) => (
          <button
            key={site.id}
            type="button"
            disabled={disabled || !onAction}
            onClick={() =>
              onAction?.({
                type: "select_source",
                taskId,
                siteId: site.id,
                label: `Use ${site.name}`,
              })
            }
            className="group flex min-w-0 items-center gap-3 rounded-lg bg-white/[0.025] p-2.5 text-left ring-1 ring-inset ring-white/[0.06] transition hover:bg-white/[0.05] hover:ring-[var(--sk-accent-line)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--sk-accent)] disabled:opacity-50"
          >
            <span className="grid h-9 w-9 shrink-0 place-items-center rounded-md bg-[var(--sk-accent)]/10 ring-1 ring-inset ring-[var(--sk-accent-line)] transition group-hover:bg-[var(--sk-accent)]/15">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={faviconUrl(site.domain)}
                alt=""
                className="h-4 w-4 rounded-xs"
                loading="lazy"
              />
            </span>
            <span className="min-w-0 flex-1">
              <span className="flex min-w-0 items-baseline gap-2">
                <span className="truncate text-[13px] font-medium text-[var(--sk-text)] group-hover:text-[var(--sk-accent-ink)]">{site.name}</span>
                {site.category && <span className="truncate text-[12px] text-[var(--sk-faint)]">{site.category}</span>}
              </span>
              <span className="mt-0.5 block line-clamp-1 text-[12px] leading-snug text-[var(--sk-muted)]">{site.blurb}</span>
              <span className="mt-0.5 block truncate text-[12px] text-[var(--sk-faint)]">{site.domain}</span>
            </span>
            <ArrowRight size={14} className="shrink-0 text-[var(--sk-faint)] transition group-hover:translate-x-0.5 group-hover:text-[var(--sk-accent-ink)]" aria-hidden />
          </button>
        ))}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
        <span className="text-[11px] text-[var(--sk-faint)]">
          Select a source to browse, or let Senko choose automatically.
        </span>
        <button
          type="button"
          disabled={disabled || !onAction}
          onClick={() =>
            onAction?.({
              type: "auto_pick",
              taskId,
              label: "Pick a source and title for me",
            })
          }
          className="inline-flex items-center gap-1.5 rounded-full bg-[var(--sk-accent-soft)] px-3 py-1.5 text-[11.5px] font-medium text-[var(--sk-accent-ink)] ring-1 ring-inset ring-[var(--sk-accent-line)] transition hover:bg-[var(--sk-accent)] hover:text-[var(--sk-on-accent)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--sk-accent)] disabled:opacity-50"
        >
          <Sparkles size={12} aria-hidden />
          Pick for me
        </button>
      </div>
    </div>
  );
}

/** Dynamic content collection grid with thumbnails, metadata, and structured selection. */
export function ContentCollectionGrid({
  site,
  items,
  taskId,
  hasOtherSites,
  disabled,
  onAction,
}: {
  site: DiscoverySiteChoice;
  items: DiscoveryItemChoice[];
  taskId: string;
  hasOtherSites: boolean;
  disabled?: boolean;
  onAction?: (action: DiscoveryAction) => void;
}) {
  return (
    <div className="space-y-3 p-3.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2 text-[12px]">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={faviconUrl(site.domain)} alt="" className="h-3.5 w-3.5 shrink-0 rounded-xs" />
          <span className="truncate font-medium text-[var(--sk-text)]">{site.name}</span>
          <span className="truncate text-[12px] text-[var(--sk-faint)]">{site.domain}</span>
        </div>
        {hasOtherSites && (
          <button
            type="button"
            disabled={disabled || !onAction}
            onClick={() =>
              onAction?.({
                type: "switch_source",
                taskId,
                label: "Switch source",
              })
            }
          className="inline-flex shrink-0 items-center gap-1 text-[12px] text-[var(--sk-muted)] transition hover:text-[var(--sk-text)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--sk-accent)] disabled:opacity-50"
          >
            <ArrowLeft size={11} aria-hidden />
            Change source
          </button>
        )}
      </div>

      <div className="grid gap-2" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 18rem), 1fr))" }}>
        {items.map((item) => (
          <button
            key={item.id}
            type="button"
            disabled={disabled || !onAction}
            onClick={() =>
              onAction?.({
                type: "select_item",
                taskId,
                itemId: item.id,
                label: `Open "${item.title}"`,
              })
            }
            className="group flex min-w-0 gap-2.5 rounded-lg bg-white/[0.025] p-2.5 text-left ring-1 ring-inset ring-white/[0.06] transition hover:bg-white/[0.05] hover:ring-[var(--sk-accent-line)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--sk-accent)] disabled:opacity-50"
          >
            {item.thumbnail && (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={item.thumbnail}
                alt=""
                loading="lazy"
                className="h-14 w-11 shrink-0 rounded-lg object-cover bg-black/20"
              />
            )}
            <div className="min-w-0 flex-1 space-y-1">
              <div className="line-clamp-2 text-[12.5px] font-medium leading-snug text-[var(--sk-text)] group-hover:text-[var(--sk-accent-ink)]">
                {item.title}
              </div>
              {item.description && (
                <p className="line-clamp-2 text-[12px] leading-relaxed text-[var(--sk-muted)]">
                  {item.description}
                </p>
              )}
              <div className="text-[12px] text-[var(--sk-faint)]">{item.meta || item.domain}</div>
            </div>
            <ArrowRight size={14} className="mt-1 shrink-0 text-[var(--sk-faint)] transition group-hover:translate-x-0.5 group-hover:text-[var(--sk-accent-ink)]" aria-hidden />
          </button>
        ))}
      </div>

      <div className="flex items-center justify-end pt-0.5">
        <button
          type="button"
          disabled={disabled || !onAction}
          onClick={() =>
            onAction?.({
              type: "auto_pick",
              taskId,
              label: "Pick one for me",
            })
          }
          className="inline-flex items-center gap-1.5 rounded-full bg-[var(--sk-accent-soft)] px-3 py-1.5 text-[11.5px] font-medium text-[var(--sk-accent-ink)] ring-1 ring-inset ring-[var(--sk-accent-line)] transition hover:bg-[var(--sk-accent)] hover:text-[var(--sk-on-accent)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--sk-accent)] disabled:opacity-50"
        >
          <Sparkles size={12} aria-hidden />
          Pick one for me
        </button>
      </div>
    </div>
  );
}

/** Focused selection view with in-app live viewer trigger, optional inline preview, and quick alternatives. */
export function InAppContentViewer({
  site,
  item,
  alternatives,
  otherSites,
  taskId,
  actionWord,
  disabled,
  onAction,
  onOpenLive,
}: {
  site: DiscoverySiteChoice;
  item: DiscoveryItemChoice;
  alternatives: DiscoveryItemChoice[];
  otherSites: DiscoverySiteChoice[];
  taskId: string;
  actionWord: string;
  disabled?: boolean;
  onAction?: (action: DiscoveryAction) => void;
  onOpenLive?: (url: string) => void;
}) {
  const [showPreview, setShowPreview] = useState(false);
  const previewId = useId();
  const openInApp = () => {
    onAction?.({
      type: "open_in_app",
      taskId,
      url: item.url,
      title: item.title,
      label: `Open ${item.title} in app`,
    });
    onOpenLive?.(item.url);
  };

  return (
    <div className="space-y-3 p-3.5">
      <div className="space-y-1.5">
        <div className="flex items-center gap-2 text-[11px] text-[var(--sk-muted)]">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={faviconUrl(site.domain)} alt="" className="h-3.5 w-3.5 shrink-0 rounded-xs" />
          <span className="font-medium text-[var(--sk-text)]/85">{site.name}</span>
          <span className="text-[var(--sk-faint)]">· {item.domain}</span>
        </div>
        <h3 className="text-[14.5px] font-semibold leading-snug text-[var(--sk-text)]">{item.title}</h3>
        {item.description && (
          <p className="text-[12px] leading-relaxed text-[var(--sk-muted)]">{item.description}</p>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {onOpenLive && (
          <button
            type="button"
            onClick={openInApp}
            className="inline-flex items-center gap-1.5 rounded-full bg-[var(--sk-accent)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--sk-on-accent)] transition hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--sk-accent)]"
          >
            <MonitorPlay size={13} aria-hidden />
            Open in app
          </button>
        )}
        <a
          href={item.url}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1.5 rounded-full bg-white/[0.04] px-3 py-1.5 text-[12px] font-medium text-[var(--sk-text)] ring-1 ring-inset ring-white/[0.08] transition hover:bg-white/[0.08] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--sk-accent)]"
        >
          <ExternalLink size={12} aria-hidden />
          Open {actionWord} page
        </a>
        <button
          type="button"
          onClick={() => setShowPreview((v) => !v)}
          aria-expanded={showPreview}
          aria-controls={previewId}
          className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1.5 text-[11.5px] text-[var(--sk-muted)] transition hover:bg-white/[0.04] hover:text-[var(--sk-text)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--sk-accent)]"
        >
          <Eye size={12} aria-hidden />
          {showPreview ? "Hide preview" : "Quick preview"}
        </button>
      </div>

      <div id={previewId} hidden={!showPreview} className="overflow-hidden rounded-xl border border-[var(--sk-line)] bg-black/30">
          <div className="flex items-center justify-between border-b border-[var(--sk-line)]/60 px-3 py-1.5 text-[11px] text-[var(--sk-faint)]">
            <span className="flex items-center gap-1.5 truncate">
              <Globe size={11} aria-hidden />
              {item.url}
            </span>
            {onOpenLive && (
              <button
                type="button"
                onClick={openInApp}
                          className="shrink-0 text-[var(--sk-accent-ink)] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--sk-accent)]"
              >
                Use live browser if blocked
              </button>
            )}
          </div>
          <iframe
            src={item.url}
            title={item.title}
            sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
            referrerPolicy="no-referrer"
            className="h-[360px] w-full bg-white"
          />
      </div>

      {(alternatives.length > 0 || otherSites.length > 1) && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--sk-line)]/50 pt-2.5 text-[11.5px]">
          <div className="flex flex-wrap items-center gap-1.5">
            {alternatives.slice(0, 2).map((alt) => (
              <button
                key={alt.id}
                type="button"
                disabled={disabled || !onAction}
                onClick={() =>
                  onAction?.({
                    type: "select_item",
                    taskId,
                    itemId: alt.id,
                    label: `Switch to "${alt.title}"`,
                  })
                }
                className="max-w-[200px] truncate rounded-full bg-white/[0.03] px-2.5 py-1 text-[11.5px] text-[var(--sk-muted)] ring-1 ring-inset ring-white/[0.06] transition hover:text-[var(--sk-text)] hover:ring-[var(--sk-accent-line)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--sk-accent)] disabled:opacity-50"
                title={alt.title}
              >
                {alt.title}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-3">
            {alternatives.length > 0 && (
              <button
                type="button"
                disabled={disabled || !onAction}
                onClick={() =>
                  onAction?.({
                    type: "show_alternatives",
                    taskId,
                    label: "Show other picks",
                  })
                }
                className="text-[12px] text-[var(--sk-muted)] transition hover:text-[var(--sk-text)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--sk-accent)] disabled:opacity-50"
              >
                All picks ({alternatives.length + 1})
              </button>
            )}
            {otherSites.length > 1 && (
              <button
                type="button"
                disabled={disabled || !onAction}
                onClick={() =>
                  onAction?.({
                    type: "switch_source",
                    taskId,
                    label: "Switch source",
                  })
                }
                className="text-[12px] text-[var(--sk-muted)] transition hover:text-[var(--sk-text)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--sk-accent)] disabled:opacity-50"
              >
                Switch source
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** Actionable recovery panel when searches fail instead of a dead-end text error. */
export function ErrorRecoveryBar({
  message,
  suggestedQueries,
  taskId,
  disabled,
  onAction,
}: {
  message: string;
  suggestedQueries: string[];
  taskId: string;
  disabled?: boolean;
  onAction?: (action: DiscoveryAction) => void;
}) {
  return (
    <div className="space-y-2.5 p-3.5">
      <p className="text-[12px] text-[var(--sk-muted)]">{message}</p>
      <div className="flex flex-wrap gap-1.5">
        {suggestedQueries.map((query) => (
          <button
            key={query}
            type="button"
            disabled={disabled || !onAction}
            onClick={() =>
              onAction?.({
                type: "retry_discovery",
                taskId,
                refinedQuery: query,
                label: `Try "${query}"`,
              })
            }
            className="inline-flex items-center gap-1.5 rounded-full bg-white/[0.04] px-3 py-1 text-[11.5px] text-[var(--sk-text)] ring-1 ring-inset ring-white/[0.08] transition hover:ring-[var(--sk-accent-line)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--sk-accent)] disabled:opacity-50"
          >
            <RefreshCw size={11} aria-hidden />
            {query}
          </button>
        ))}
      </div>
    </div>
  );
}

export interface DiscoveryCardViewProps {
  card: DiscoveryCardData;
  disabled?: boolean;
  onAction?: (action: DiscoveryAction) => void;
  onOpenLive?: (url: string) => void;
}

/** Reusable component registry mapping each DiscoveryCard stage to its interactive view. */
export const DISCOVERY_UI_REGISTRY = {
  sites: SourceSelectorGrid,
  items: ContentCollectionGrid,
  picked: InAppContentViewer,
  recovery: ErrorRecoveryBar,
  timeline: AgentActivityTimeline,
  skeleton: DiscoverySkeleton,
} as const;

export function DiscoveryCardView({ card, disabled, onAction, onOpenLive }: DiscoveryCardViewProps) {
  return (
    <section
      aria-label={`Discovery agent: ${card.task.action} ${card.task.subject}`}
      className="my-2 w-full max-w-[660px] overflow-hidden rounded-2xl border border-[var(--sk-line)] bg-[var(--sk-surface)]/95 shadow-sm"
    >
      {/* Subtle task context header */}
      <div className="flex items-center justify-between gap-2 border-b border-[var(--sk-line)]/60 px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <Compass size={14} className="shrink-0 text-[var(--sk-accent-ink)]" aria-hidden />
          <span className="truncate text-[12.5px] font-medium capitalize text-[var(--sk-text)]">
            {card.task.action} · {card.task.subject}
          </span>
        </div>
        {card.task.preferInApp && (
          <span className="shrink-0 text-[10.5px] text-[var(--sk-accent-ink)]">In-app view</span>
        )}
      </div>

      {/* Genuine execution timeline (auto-collapsed when done) */}
      <AgentActivityTimeline steps={card.steps} elapsedMs={card.elapsedMs} />

      {/* Dynamic stage body via component registry */}
      {card.stage === "sites" && (
        <SourceSelectorGrid
          sites={card.sites}
          taskId={card.task.taskId}
          disabled={disabled}
          onAction={onAction}
        />
      )}
      {card.stage === "items" && (
        <ContentCollectionGrid
          site={card.site}
          items={card.items}
          taskId={card.task.taskId}
          hasOtherSites={card.otherSites.length > 1}
          disabled={disabled}
          onAction={onAction}
        />
      )}
      {card.stage === "picked" && (
        <InAppContentViewer
          site={card.site}
          item={card.item}
          alternatives={card.alternatives}
          otherSites={card.otherSites}
          taskId={card.task.taskId}
          actionWord={card.task.action}
          disabled={disabled}
          onAction={onAction}
          onOpenLive={onOpenLive}
        />
      )}
      {card.stage === "recovery" && (
        <ErrorRecoveryBar
          message={card.message}
          suggestedQueries={card.suggestedQueries}
          taskId={card.task.taskId}
          disabled={disabled}
          onAction={onAction}
        />
      )}
    </section>
  );
}
