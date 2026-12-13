/**
 * FORGE ARENA v1.3 — Section 11 Screen-Reader Discipline (ARIA Live Announcer)
 *
 * Rules enforced by this module:
 * 1. Normal tick/frame HUD numeric updates MUST NEVER be routed to aria-live regions.
 * 2. Important lifecycle/error events (FINISHED, OUT_OF_BOUNDS, ENVELOPE_LIMIT,
 *    INVALID_DESIGN, SIM_NUMERICAL_FAILURE, WEBGL_CONTEXT_LOST, validation errors)
 *    are announced immediately with appropriate politeness:
 *      - 'assertive' for errors, limits, and context loss
 *      - 'polite' for completion and user-requested readouts
 * 3. Optional low-frequency telemetry summaries are strictly throttled to <= 1Hz
 *    (minimum 1000ms interval between summary announcements).
 */

export type AriaPriority = 'polite' | 'assertive';

export type CriticalEventKind =
  | 'FINISHED'
  | 'OUT_OF_BOUNDS'
  | 'ENVELOPE_LIMIT'
  | 'INVALID_DESIGN'
  | 'SIM_NUMERICAL_FAILURE'
  | 'WEBGL_CONTEXT_LOST'
  | 'VALIDATION_ERROR'
  | 'USER_READOUT';

export const DEFAULT_SUMMARY_MIN_INTERVAL_MS = 1000;

export const CRITICAL_EVENT_PRIORITY: Readonly<Record<CriticalEventKind, AriaPriority>> = {
  FINISHED: 'polite',
  USER_READOUT: 'polite',
  OUT_OF_BOUNDS: 'assertive',
  ENVELOPE_LIMIT: 'assertive',
  INVALID_DESIGN: 'assertive',
  SIM_NUMERICAL_FAILURE: 'assertive',
  WEBGL_CONTEXT_LOST: 'assertive',
  VALIDATION_ERROR: 'assertive',
};

export interface AriaAnnouncerOptions {
  /** Mount container for live-region DOM nodes. Defaults to `document.body`. */
  container?: HTMLElement;
  /**
   * Minimum interval in milliseconds between low-frequency summary announcements.
   * Clamped to at least 1000ms (<= 1Hz) per Section 11.
   */
  summaryMinIntervalMs?: number;
}

export interface AnnouncementRecord {
  readonly text: string;
  readonly priority: AriaPriority;
}

function applyVisuallyHiddenStyles(el: HTMLElement): void {
  el.className = 'fa-sr-only';
  el.style.position = 'absolute';
  el.style.width = '1px';
  el.style.height = '1px';
  el.style.padding = '0';
  el.style.margin = '-1px';
  el.style.overflow = 'hidden';
  el.style.clip = 'rect(0, 0, 0, 0)';
  el.style.clipPath = 'inset(50%)';
  el.style.whiteSpace = 'nowrap';
  el.style.border = '0';
}

function createLiveRegion(priority: AriaPriority): HTMLElement | null {
  if (typeof document === 'undefined') {
    return null;
  }
  const el = document.createElement('div');
  el.setAttribute('role', priority === 'assertive' ? 'alert' : 'status');
  el.setAttribute('aria-live', priority);
  el.setAttribute('aria-atomic', 'true');
  el.setAttribute('data-fa-announcer', priority);
  applyVisuallyHiddenStyles(el);
  return el;
}

export class AriaAnnouncer {
  private readonly summaryMinIntervalMs: number;
  private politeNode: HTMLElement | null = null;
  private assertiveNode: HTMLElement | null = null;
  private lastSummaryMs: number | null = null;
  private lastAnnouncement: AnnouncementRecord | null = null;
  private disposed = false;

  constructor(options: AriaAnnouncerOptions = {}) {
    const requestedInterval = options.summaryMinIntervalMs ?? DEFAULT_SUMMARY_MIN_INTERVAL_MS;
    this.summaryMinIntervalMs =
      Number.isFinite(requestedInterval) && requestedInterval > DEFAULT_SUMMARY_MIN_INTERVAL_MS
        ? requestedInterval
        : DEFAULT_SUMMARY_MIN_INTERVAL_MS;

    if (typeof document !== 'undefined') {
      const mountTarget = options.container ?? document.body;
      if (mountTarget) {
        this.politeNode = createLiveRegion('polite');
        this.assertiveNode = createLiveRegion('assertive');
        if (this.politeNode) {
          mountTarget.appendChild(this.politeNode);
        }
        if (this.assertiveNode) {
          mountTarget.appendChild(this.assertiveNode);
        }
      }
    }
  }

  /**
   * Immediately announces an important event or user-requested readout.
   * Do NOT call this from high-frequency tick/frame HUD loops.
   */
  public announceNow(text: string, priority: AriaPriority = 'polite'): boolean {
    if (this.disposed) {
      return false;
    }
    const normalized = text.trim();
    if (normalized.length === 0) {
      return false;
    }

    const target = priority === 'assertive' ? this.assertiveNode : this.politeNode;
    if (target) {
      if (target.textContent === normalized) {
        // Clear and force a layout tick so assistive tech re-announces identical strings.
        target.textContent = '';
        void target.offsetHeight;
      }
      target.textContent = normalized;
    }

    this.lastAnnouncement = { text: normalized, priority };
    return true;
  }

  /**
   * Convenience helper for Section 11 critical lifecycle/error events with canonical priority.
   */
  public announceEvent(kind: CriticalEventKind, text: string): boolean {
    return this.announceNow(text, CRITICAL_EVENT_PRIORITY[kind]);
  }

  /**
   * Optional low-frequency summary announcer strictly throttled to <= 1Hz (>= 1000ms).
   * Always uses 'polite' priority so it never interrupts critical alerts.
   */
  public announceSummary(text: string, nowMs: number = Date.now()): boolean {
    if (this.disposed) {
      return false;
    }
    if (!Number.isFinite(nowMs)) {
      return false;
    }
    const normalized = text.trim();
    if (normalized.length === 0) {
      return false;
    }
    if (this.lastSummaryMs !== null && nowMs - this.lastSummaryMs < this.summaryMinIntervalMs) {
      return false;
    }

    this.lastSummaryMs = nowMs;
    return this.announceNow(normalized, 'polite');
  }

  public getSummaryMinIntervalMs(): number {
    return this.summaryMinIntervalMs;
  }

  public getLastAnnouncement(): AnnouncementRecord | null {
    return this.lastAnnouncement;
  }

  public isDisposed(): boolean {
    return this.disposed;
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.politeNode?.remove();
    this.assertiveNode?.remove();
    this.politeNode = null;
    this.assertiveNode = null;
    this.lastSummaryMs = null;
  }
}
