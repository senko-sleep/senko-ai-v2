/** Typed action protocol used by the legacy comic source/result cards. */
export type AgentAction =
  | { type: "select_source"; sourceId: string }
  | { type: "select_result"; resultId: string }
  | { type: "retry"; sourceId?: string }
  | { type: "refine_search"; query: string }
  | { type: "open_result"; resultId: string };

