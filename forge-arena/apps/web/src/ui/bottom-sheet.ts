/**
 * FORGE ARENA v1.3 — Section 11 Mobile Portrait 3-State Bottom Sheet Controller
 *
 * Manages the mobile portrait (< 900px) bottom sheet with 3 states:
 *   'closed' | 'half' | 'expanded'
 *
 * Guarantees:
 * - Accessible toggle button (>= 44x44 CSS px) with synchronized aria-expanded
 * - Pointer-draggable handle with isolated touch gestures (never leaks to 3D orbit viewport)
 * - Keyboard support: Escape collapses sheet, ArrowUp/ArrowDown/Enter/Space on handle
 * - Scrollable content region isolated from the center-stage 3D viewport
 */

export type BottomSheetState = 'closed' | 'half' | 'expanded';

export interface BottomSheetOptions {
  /** Root element for the bottom sheet (`.fa-bottom-sheet`). */
  sheetEl: HTMLElement;
  /** Optional drag handle element (`.fa-sheet-handle`). */
  handleEl?: HTMLElement | null;
  /** Optional accessible toggle button (`.fa-sheet-toggle`, >= 44x44 CSS px). */
  toggleButtonEl?: HTMLButtonElement | null;
  /** Optional scrollable content container inside the sheet (`.fa-sheet-content`). */
  contentEl?: HTMLElement | null;
  /** Optional 3D viewport container so layout/pointer separation can be reflected in DOM state. */
  viewportEl?: HTMLElement | null;
  /** Initial sheet state. Defaults to `'closed'` to keep the 3D viewport center-stage. */
  initialState?: BottomSheetState;
  /** Minimum vertical pointer travel in CSS px to trigger a state transition on drag. */
  dragThresholdPx?: number;
  /** Whether pressing Escape collapses an open sheet. Defaults to `true`. */
  closeOnEscape?: boolean;
  /** Callback invoked whenever the state changes. */
  onStateChange?: (state: BottomSheetState, prevState: BottomSheetState) => void;
}

const STATE_ORDER: readonly BottomSheetState[] = ['closed', 'half', 'expanded'];

const DEFAULT_DRAG_THRESHOLD_PX = 36;
const FAST_SWIPE_MULTIPLIER = 2.75;

function getDefaultToggleLabel(state: BottomSheetState): string {
  switch (state) {
    case 'closed':
      return '詳細パネルを開く（半開）';
    case 'half':
      return '詳細パネルを展開';
    case 'expanded':
      return '詳細パネルを閉じる';
  }
}

export class BottomSheetController {
  private readonly sheetEl: HTMLElement;
  private readonly handleEl: HTMLElement | null;
  private readonly toggleButtonEl: HTMLButtonElement | null;
  private readonly contentEl: HTMLElement | null;
  private readonly viewportEl: HTMLElement | null;
  private readonly dragThresholdPx: number;
  private readonly closeOnEscape: boolean;
  private readonly onStateChange:
    | ((state: BottomSheetState, prevState: BottomSheetState) => void)
    | undefined;

  private state: BottomSheetState;
  private disposed = false;

  // Drag tracking state
  private activePointerId: number | null = null;
  private dragStartY = 0;
  private dragDeltaY = 0;

  constructor(options: BottomSheetOptions) {
    this.sheetEl = options.sheetEl;
    this.handleEl = options.handleEl ?? null;
    this.toggleButtonEl = options.toggleButtonEl ?? null;
    this.contentEl = options.contentEl ?? null;
    this.viewportEl = options.viewportEl ?? null;
    this.dragThresholdPx =
      options.dragThresholdPx !== undefined &&
      Number.isFinite(options.dragThresholdPx) &&
      options.dragThresholdPx > 0
        ? options.dragThresholdPx
        : DEFAULT_DRAG_THRESHOLD_PX;
    this.closeOnEscape = options.closeOnEscape ?? true;
    this.onStateChange = options.onStateChange;
    this.state = options.initialState ?? 'closed';

    this.initAriaDefaults();
    this.syncDomState();
    this.bindEvents();
  }

  public getState(): BottomSheetState {
    return this.state;
  }

  public setState(next: BottomSheetState): void {
    if (this.disposed) {
      return;
    }
    const prev = this.state;
    this.state = next;
    this.clearDragOffset();
    this.syncDomState();
    if (prev !== next) {
      this.onStateChange?.(next, prev);
    }
  }

  public cycleState(): BottomSheetState {
    const idx = STATE_ORDER.indexOf(this.state);
    const next = STATE_ORDER[(idx + 1) % STATE_ORDER.length] ?? 'closed';
    this.setState(next);
    return this.state;
  }

  public stepUp(): BottomSheetState {
    if (this.state === 'closed') {
      this.setState('half');
    } else if (this.state === 'half') {
      this.setState('expanded');
    }
    return this.state;
  }

  public stepDown(): BottomSheetState {
    if (this.state === 'expanded') {
      this.setState('half');
    } else if (this.state === 'half') {
      this.setState('closed');
    }
    return this.state;
  }

  public openHalf(): void {
    this.setState('half');
  }

  public expand(): void {
    this.setState('expanded');
  }

  public collapse(): void {
    this.setState('closed');
  }

  public isDisposed(): boolean {
    return this.disposed;
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.unbindEvents();
    this.clearDragOffset();
  }

  private initAriaDefaults(): void {
    if (!this.sheetEl.hasAttribute('role')) {
      this.sheetEl.setAttribute('role', 'region');
    }
    if (this.handleEl) {
      if (!this.handleEl.hasAttribute('role')) {
        this.handleEl.setAttribute('role', 'button');
      }
      if (!this.handleEl.hasAttribute('tabindex')) {
        this.handleEl.setAttribute('tabindex', '0');
      }
    }
    if (this.toggleButtonEl && this.contentEl?.id) {
      this.toggleButtonEl.setAttribute('aria-controls', this.contentEl.id);
    }
    if (this.handleEl && this.contentEl?.id) {
      this.handleEl.setAttribute('aria-controls', this.contentEl.id);
    }
  }

  private syncDomState(): void {
    const isOpen = this.state !== 'closed';
    this.sheetEl.dataset.sheetState = this.state;
    this.sheetEl.classList.toggle('is-closed', this.state === 'closed');
    this.sheetEl.classList.toggle('is-half', this.state === 'half');
    this.sheetEl.classList.toggle('is-expanded', this.state === 'expanded');

    if (this.viewportEl) {
      this.viewportEl.dataset.sheetState = this.state;
    }

    if (this.contentEl) {
      if (!isOpen) {
        const ownerDoc = this.sheetEl.ownerDocument;
        const activeEl = ownerDoc?.activeElement ?? null;
        if (activeEl !== null && this.contentEl.contains(activeEl)) {
          if (this.toggleButtonEl) {
            this.toggleButtonEl.focus();
          } else if (this.handleEl) {
            this.handleEl.focus();
          }
        }
      }
      this.contentEl.setAttribute('aria-hidden', isOpen ? 'false' : 'true');
      if ('inert' in this.contentEl) {
        (this.contentEl as HTMLElement & { inert: boolean }).inert = !isOpen;
      }
    }

    const label = getDefaultToggleLabel(this.state);
    if (this.toggleButtonEl) {
      this.toggleButtonEl.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
      this.toggleButtonEl.dataset.sheetState = this.state;
      const customLabel = this.toggleButtonEl.dataset[
        this.state === 'closed'
          ? 'labelClosed'
          : this.state === 'half'
            ? 'labelHalf'
            : 'labelExpanded'
      ];
      this.toggleButtonEl.setAttribute('aria-label', customLabel ?? label);
    }

    if (this.handleEl) {
      this.handleEl.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
      this.handleEl.setAttribute('aria-label', label);
    }
  }

  private bindEvents(): void {
    this.toggleButtonEl?.addEventListener('click', this.handleToggleClick);

    if (this.handleEl) {
      this.handleEl.addEventListener('pointerdown', this.handlePointerDown);
      this.handleEl.addEventListener('pointermove', this.handlePointerMove);
      this.handleEl.addEventListener('pointerup', this.handlePointerUp);
      this.handleEl.addEventListener('pointercancel', this.handlePointerCancel);
      this.handleEl.addEventListener('keydown', this.handleHandleKeyDown);
    }

    // Isolate scrollable sheet content gestures from the 3D viewport behind it.
    if (this.contentEl) {
      this.contentEl.addEventListener('pointerdown', this.stopPropagation);
      this.contentEl.addEventListener('touchstart', this.stopPropagation, { passive: true });
      this.contentEl.addEventListener('wheel', this.stopPropagation, { passive: true });
    }

    if (this.closeOnEscape) {
      const ownerDoc = this.sheetEl.ownerDocument;
      ownerDoc?.addEventListener('keydown', this.handleDocumentKeyDown);
    }
  }

  private unbindEvents(): void {
    this.toggleButtonEl?.removeEventListener('click', this.handleToggleClick);

    if (this.handleEl) {
      this.handleEl.removeEventListener('pointerdown', this.handlePointerDown);
      this.handleEl.removeEventListener('pointermove', this.handlePointerMove);
      this.handleEl.removeEventListener('pointerup', this.handlePointerUp);
      this.handleEl.removeEventListener('pointercancel', this.handlePointerCancel);
      this.handleEl.removeEventListener('keydown', this.handleHandleKeyDown);
    }

    if (this.contentEl) {
      this.contentEl.removeEventListener('pointerdown', this.stopPropagation);
      this.contentEl.removeEventListener('touchstart', this.stopPropagation);
      this.contentEl.removeEventListener('wheel', this.stopPropagation);
    }

    if (this.closeOnEscape) {
      const ownerDoc = this.sheetEl.ownerDocument;
      ownerDoc?.removeEventListener('keydown', this.handleDocumentKeyDown);
    }
  }

  private readonly stopPropagation = (event: Event): void => {
    event.stopPropagation();
  };

  private readonly handleToggleClick = (event: MouseEvent): void => {
    event.stopPropagation();
    this.cycleState();
  };

  private readonly handleHandleKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      this.stepUp();
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      this.stepDown();
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      this.cycleState();
    }
  };

  private readonly handleDocumentKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape' || this.state === 'closed') {
      return;
    }
    const ownerDoc = this.sheetEl.ownerDocument;
    const activeEl = ownerDoc?.activeElement ?? null;
    const focusWasInsideContent =
      activeEl !== null && this.contentEl !== null && this.contentEl.contains(activeEl);

    this.collapse();

    if (focusWasInsideContent) {
      if (this.toggleButtonEl) {
        this.toggleButtonEl.focus();
      } else if (this.handleEl) {
        this.handleEl.focus();
      }
    }
  };

  private readonly handlePointerDown = (event: PointerEvent): void => {
    if (event.button !== 0 && event.pointerType === 'mouse') {
      return;
    }
    event.stopPropagation();
    this.activePointerId = event.pointerId;
    this.dragStartY = event.clientY;
    this.dragDeltaY = 0;
    this.sheetEl.classList.add('is-dragging');
    try {
      this.handleEl?.setPointerCapture(event.pointerId);
    } catch {
      // Synthetic PointerEvents in headless/test environments may not support capture.
    }
  };

  private readonly handlePointerMove = (event: PointerEvent): void => {
    if (this.activePointerId === null || event.pointerId !== this.activePointerId) {
      return;
    }
    event.stopPropagation();
    this.dragDeltaY = event.clientY - this.dragStartY;
    const clamped = Math.max(-180, Math.min(180, this.dragDeltaY));
    this.sheetEl.style.setProperty('--fa-sheet-drag-offset', `${clamped}px`);
  };

  private readonly handlePointerUp = (event: PointerEvent): void => {
    if (this.activePointerId === null || event.pointerId !== this.activePointerId) {
      return;
    }
    event.stopPropagation();
    const deltaY = event.clientY - this.dragStartY;
    this.finishDrag(event.pointerId);

    const fastThreshold = this.dragThresholdPx * FAST_SWIPE_MULTIPLIER;
    if (deltaY <= -fastThreshold) {
      this.expand();
    } else if (deltaY <= -this.dragThresholdPx) {
      this.stepUp();
    } else if (deltaY >= fastThreshold) {
      this.collapse();
    } else if (deltaY >= this.dragThresholdPx) {
      this.stepDown();
    } else if (Math.abs(deltaY) < 8) {
      // Treat a clean tap on the drag handle as a state cycle.
      this.cycleState();
    }
  };

  private readonly handlePointerCancel = (event: PointerEvent): void => {
    if (this.activePointerId === null || event.pointerId !== this.activePointerId) {
      return;
    }
    this.finishDrag(event.pointerId);
  };

  private finishDrag(pointerId: number): void {
    try {
      if (this.handleEl?.hasPointerCapture(pointerId)) {
        this.handleEl.releasePointerCapture(pointerId);
      }
    } catch {
      // Ignore release errors in synthetic environments.
    }
    this.activePointerId = null;
    this.dragDeltaY = 0;
    this.clearDragOffset();
  }

  private clearDragOffset(): void {
    this.sheetEl.classList.remove('is-dragging');
    this.sheetEl.style.removeProperty('--fa-sheet-drag-offset');
  }
}
