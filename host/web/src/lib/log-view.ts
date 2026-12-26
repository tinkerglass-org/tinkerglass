export type LogSource = "tinkerglass" | "bridge" | "pc";
export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogLevelFilter = "all" | "warn" | "error";

export interface ParsedLogLine {
  raw: string;
  level: LogLevel;
  stamp: string | null;
  comp: string | null;
  pid: string | null;
  message: string;
  structured: boolean;
}

export interface LogFilter {
  source: LogSource;
  comp: string;
  level: LogLevelFilter;
  query: string;
}

const STRUCTURED_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z) ([DIWE]) ([^[\s]+)\[(\d+)\]\s?(.*)$/;
const LEVEL_MAP: Record<string, LogLevel> = { D: "debug", I: "info", W: "warn", E: "error" };
const CODE_MAP: Record<LogLevel, "D" | "I" | "W" | "E"> = { debug: "D", info: "I", warn: "W", error: "E" };

// Matches settings.c:parse_line case-sensitive strstr heuristic for unstructured bridge and host lines.
const ERROR_HINT_RE = /(?:error|fail|refus|cannot)/;
const WARN_HINT_RE = /(?:warn|weak|stale|retry)/;

/** Parse one tinkerglass, bridge, or host log line into structured display fields. */
export function parseLogLine(raw: string): ParsedLogLine {
  const m = STRUCTURED_RE.exec(raw);
  if (m) {
    return {
      raw,
      level: LEVEL_MAP[m[2]],
      stamp: m[1],
      comp: m[3],
      pid: m[4],
      message: m[5],
      structured: true,
    };
  }
  const level: LogLevel = ERROR_HINT_RE.test(raw) ? "error" : WARN_HINT_RE.test(raw) ? "warn" : "info";
  return { raw, level, stamp: null, comp: null, pid: null, message: raw, structured: false };
}

export function parseLogText(text: string): ParsedLogLine[] {
  if (!text) return [];
  return text.split(/\r?\n/).filter(Boolean).map(parseLogLine);
}

export function extractLogComponents(lines: readonly ParsedLogLine[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of lines) {
    if (line.comp && !seen.has(line.comp)) {
      seen.add(line.comp);
      out.push(line.comp);
    }
  }
  return out;
}

export function filterLogLines(lines: readonly ParsedLogLine[], filter: LogFilter): ParsedLogLine[] {
  const needle = filter.query.trim().toLowerCase();
  return lines.filter((line) => {
    if (filter.source === "tinkerglass" && filter.comp !== "all" && line.comp !== filter.comp) return false;
    if (filter.level === "warn" && line.level !== "warn" && line.level !== "error") return false;
    if (filter.level === "error" && line.level !== "error") return false;
    if (needle && !line.raw.toLowerCase().includes(needle)) return false;
    return true;
  });
}

export function countLogLevels(lines: readonly ParsedLogLine[]): { warn: number; error: number } {
  let warn = 0;
  let error = 0;
  for (const line of lines) {
    if (line.level === "warn") warn++;
    else if (line.level === "error") error++;
  }
  return { warn, error };
}

export function isNearBottom(scrollTop: number, clientHeight: number, scrollHeight: number, threshold = 24): boolean {
  return scrollHeight - (scrollTop + clientHeight) <= threshold;
}

export interface ScrollMetrics {
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
}

export interface ScrollPinTracker {
  /** Record viewport geometry before reactive content updates (e.g. $effect.pre). */
  beforeUpdate(metrics: ScrollMetrics): void;
  /** Detect browser scrollTop clamping right after the DOM updates (e.g. $effect). */
  afterUpdate(metrics: ScrollMetrics): void;
  /** Compute the next pinned state for a scroll event, ignoring content-driven clamps. */
  onScroll(metrics: ScrollMetrics, pinned: boolean): boolean;
  /** Clear any pending clamp suppression (e.g. explicit Jump to bottom or auto-scroll). */
  reset(): void;
}

export function createScrollPinTracker(threshold = 24): ScrollPinTracker {
  let updating = false;
  let preScrollTop: number | null = null;
  let preScrollHeight: number | null = null;
  let clampedTop: number | null = null;

  return {
    beforeUpdate(metrics: ScrollMetrics) {
      updating = true;
      preScrollTop = metrics.scrollTop;
      preScrollHeight = metrics.scrollHeight;
    },
    afterUpdate(metrics: ScrollMetrics) {
      if (
        preScrollTop !== null &&
        preScrollHeight !== null &&
        metrics.scrollHeight < preScrollHeight &&
        metrics.scrollTop < preScrollTop
      ) {
        clampedTop = metrics.scrollTop;
      }
      updating = false;
      preScrollTop = null;
      preScrollHeight = null;
    },
    onScroll(metrics: ScrollMetrics, pinned: boolean): boolean {
      if (updating) return pinned;
      if (clampedTop !== null) {
        const wasClamp = Math.abs(metrics.scrollTop - clampedTop) <= 1;
        clampedTop = null;
        if (wasClamp) return pinned;
      }
      return isNearBottom(metrics.scrollTop, metrics.clientHeight, metrics.scrollHeight, threshold);
    },
    reset() {
      updating = false;
      preScrollTop = null;
      preScrollHeight = null;
      clampedTop = null;
    },
  };
}

export function levelCode(level: LogLevel): "D" | "I" | "W" | "E" {
  return CODE_MAP[level];
}

export interface LogLoader {
  readonly gen: number;
  /** Advance generation for a source or connection change; clears text only when source changes. */
  syncSource(source: LogSource): number;
  /** Run one load (sync or async) and apply its result unless superseded or failed. */
  run(read: () => string | Promise<string>, gen?: number): Promise<boolean>;
}

export function createLogLoader(setText: (text: string) => void): LogLoader {
  let sourceGen = 0;
  let loadSeq = 0;
  let lastAppliedSeq = 0;
  let lastSource: LogSource | null = null;

  function apply(gen: number, seq: number, next: string): boolean {
    if (gen !== sourceGen || seq < lastAppliedSeq) return false;
    lastAppliedSeq = seq;
    setText(next);
    return true;
  }

  return {
    get gen() { return sourceGen; },
    syncSource(source: LogSource): number {
      if (lastSource !== source) {
        lastSource = source;
        setText("");
      }
      lastAppliedSeq = 0;
      return ++sourceGen;
    },
    async run(read: () => string | Promise<string>, gen = sourceGen): Promise<boolean> {
      if (gen !== sourceGen) return false;
      const seq = ++loadSeq;
      const result = read();
      if (typeof result === "string") return apply(gen, seq, result);
      return apply(gen, seq, await result);
    },
  };
}
