import type { SiteEmbedCard } from "@/lib/embed/types";

export type DiscoveryActionKind = "read" | "watch" | "play" | "listen" | "research" | "browse";

export interface DiscoveryStep {
  id: string;
  label: string;
  status: "pending" | "running" | "done" | "error";
  detail?: string;
  url?: string;
  durationMs?: number;
}

export interface DiscoverySiteChoice {
  id: string;
  name: string;
  domain: string;
  url: string;
  blurb: string;
  category?: string;
  adult?: boolean;
}

export interface DiscoveryItemChoice {
  id: string;
  title: string;
  url: string;
  domain: string;
  description?: string;
  thumbnail?: string;
  meta?: string;
}

/** Persistent task state carried across turns so context is never lost. */
export interface DiscoveryTaskState {
  taskId: string;
  originalGoal: string;
  action: DiscoveryActionKind;
  subject: string;
  siteSearchQuery: string;
  itemSearchHint: string;
  adult: boolean;
  /** True when the user asked to view/read/watch "on here" / inside the app. */
  preferInApp?: boolean;
  /** Queries that already yielded zero usable results — never repeat them. */
  failedQueries: string[];
  /** Domains that already yielded zero usable results — skip on autonomous fallback. */
  failedDomains: string[];
}

/** Structured UI-to-backend action dispatched by interactive agent components. */
export type DiscoveryAction =
  | { type: "select_source"; taskId: string; siteId: string; label: string }
  | { type: "select_item"; taskId: string; itemId: string; label: string }
  | { type: "auto_pick"; taskId: string; label: string }
  | { type: "open_in_app"; taskId: string; url: string; title: string; label: string }
  | { type: "switch_source"; taskId: string; label: string }
  | { type: "show_alternatives"; taskId: string; label: string }
  | { type: "retry_discovery"; taskId: string; refinedQuery?: string; label: string };

export type DiscoveryCard =
  | {
      stage: "sites";
      task: DiscoveryTaskState;
      steps: DiscoveryStep[];
      sites: DiscoverySiteChoice[];
      elapsedMs?: number;
    }
  | {
      stage: "items";
      task: DiscoveryTaskState;
      steps: DiscoveryStep[];
      site: DiscoverySiteChoice;
      items: DiscoveryItemChoice[];
      otherSites: DiscoverySiteChoice[];
      siteEmbed?: SiteEmbedCard;
      elapsedMs?: number;
    }
  | {
      stage: "picked";
      task: DiscoveryTaskState;
      steps: DiscoveryStep[];
      site: DiscoverySiteChoice;
      item: DiscoveryItemChoice;
      alternatives: DiscoveryItemChoice[];
      otherSites: DiscoverySiteChoice[];
      embed?: SiteEmbedCard;
      inAppMode?: "live" | "preview";
      elapsedMs?: number;
    }
  | {
      stage: "recovery";
      task: DiscoveryTaskState;
      steps: DiscoveryStep[];
      message: string;
      suggestedQueries: string[];
      otherSites: DiscoverySiteChoice[];
      elapsedMs?: number;
    };
