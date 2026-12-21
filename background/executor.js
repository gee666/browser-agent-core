/**
 * ActionExecutor v2 — receives ONE semantic action object and executes it.
 */

// Loop detection must not keep a copy of typed credentials.
export function textFingerprint(text) {
  let fingerprint = 2166136261;
  for (const char of text) fingerprint = Math.imul(fingerprint ^ char.codePointAt(0), 16777619) >>> 0;
  return fingerprint;
}

export class ExecutorError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ExecutorError';
  }
}

export class ActionExecutor {
  /**
   * @param {{ bridge: object, inputControl: object }} options
   */
  constructor({ bridge, inputControl }) {
    this._bridge = bridge;
    this._inputControl = inputControl;
  }

  // ── public API ─────────────────────────────────────────────────────────────

  /**
   * Execute a single semantic action against the current page state.
   * @param {{ [actionName: string]: object }} action
   * @param {object} pageState
   */
  async execute(action, pageState) {
    const entries = Object.entries(action);
    if (entries.length !== 1) {
      throw new ExecutorError(
        `Action must have exactly one key, got: ${Object.keys(action).join(', ')}`,
      );
    }
    const [name, params] = entries[0];

    switch (name) {
      case 'click':          return this._executeClick(params.index, pageState);
      case 'type':           return this._executeType(params.index, params.text, pageState);
      case 'select_option':  return this._executeSelectOption(params.index, params.text, pageState);
      case 'scroll':         return this._executeScroll(params.direction, params.amount, pageState);
      case 'scroll_element': return this._executeScrollElement(params.index, params.direction, params.amount, pageState);
      case 'navigate':       return this._executeNavigate(params.url);
      case 'wait':           return this._sleep(params.seconds * 1000);
      case 'done':           return { done: true, success: params.success, message: params.message };
      default:               throw new ExecutorError(`Unknown action: ${name}`);
    }
  }

  // ── private action handlers ────────────────────────────────────────────────

  async _executeClick(index, pageState) {
    // A separate click can submit or reset a form for a new entry.
    this._lastFill = null;
    const { x, y, pageState: freshState } = await this._getValidatedCoords(index, pageState);
    const ctx = freshState.context;
    await this._inputControl.execute('mouse_move', { x, y, duration_ms: 350 + this._rand(0, 150) }, ctx);
    await this._sleep(80 + this._rand(0, 60));
    await this._suppressUnexpectedContextMenu(await this._bridge.getActiveTabId());
    await this._inputControl.execute('mouse_click', { x, y, button: 'left', count: 1, hold_ms: 40 }, ctx);
    await this._sleep(100 + this._rand(0, 100));
  }

  async _executeType(index, text, pageState) {
    const tabId = await this._bridge.getActiveTabId();
    const field = pageState.elements?.find(el => el.index === index);
    const key = JSON.stringify([tabId, pageState.url, field?.attrs?.id || index, text.length, textFingerprint(text)]);
    const before = await this._readField(tabId, index);
    // Never select and delete a value that already matches. Use the live
    // control, not the truncated currentValue in the planner snapshot.
    if (before.value === text) {
      this._lastFill = key;
      return;
    }
    if (this._lastFill === key) {
      const current = await this._readTypedValueForVerification(tabId, index, text);
      if (this._typeSucceeded(current.value, text) || current.reason === 'sensitive') return;
      throw new ExecutorError('Repeated fill blocked: inspect the field before trying another action.');
    }

    // One retry belongs to this fill, not to each planner iteration.
    for (let attempt = 0; attempt < 2; attempt++) {
      let interrupted = false;
      try {
        await this._replaceText(tabId, index, text, pageState);
      } catch (error) {
        if (error.code !== 'E_SCRIPT_TAB' || !this._inputControl.recoverFocus) throw error;
        interrupted = true;
      }
      this._lastFill = key;
      const result = await this._readTypedValueForVerification(tabId, index, text);
      if (this._typeSucceeded(result.value, text) || (!interrupted && result.reason === 'sensitive')) return;
      if (attempt === 1) {
        const reason = interrupted ? 'focus lost' : result.value == null ? 'value unavailable' : 'value differs';
        throw new ExecutorError(`Text input verification failed after 2 attempts (${reason}). Inspect the field before continuing.`);
      }

      // A popup or a re-render can change both focus and coordinates. Never
      // replay Ctrl+A/Delete against a different field at the old position.
      await this._inputControl.recoverFocus?.();
      const fresh = await this._bridge.getPageState(tabId);
      const target = fresh.elements.find(el => field?.attrs?.id
        ? el.attrs?.id === field.attrs.id
        : el.index === index);
      if (!field || fresh.url !== pageState.url || !target || target.tag !== field.tag ||
          ['name', 'type', 'role', 'aria-label', 'placeholder'].some(attr => target.attrs?.[attr] !== field.attrs?.[attr])) {
        throw new ExecutorError('Cannot retry typing: the original field changed or disappeared.');
      }
      index = target.index;
      pageState = fresh;
      const latest = await this._readField(tabId, index);
      if (this._typeSucceeded(latest.value, text)) return;
    }
  }

  async _replaceText(tabId, index, text, pageState) {
    const { x, y, pageState: freshState } = await this._getValidatedCoords(index, pageState);
    const ctx = freshState.context;

    // Only the native click positions the cursor and focuses the target.
    await this._inputControl.execute('mouse_move', { x, y, duration_ms: 350 + this._rand(0, 150) }, ctx);
    await this._sleep(80 + this._rand(0, 60));
    await this._suppressUnexpectedContextMenu(tabId);
    await this._inputControl.execute('mouse_click', { x, y, button: 'left', count: 1, hold_ms: 40 }, ctx);
    await this._sleep(150);
    // Preserve the focus-settling delay without issuing DOM input.
    await this._sleep(80);

    await this._inputControl.execute('press_shortcut', { keys: ['control', 'a'] }, ctx);
    await this._sleep(80);
    await this._inputControl.execute('press_key', { key: 'Delete' }, ctx);
    await this._sleep(80);
    await this._inputControl.execute('type', { text, wpm: 55 + this._rand(0, 15) }, ctx);
    await this._sleep(200);
  }

  async _suppressUnexpectedContextMenu(tabId) {
    if (typeof this._bridge.suppressContextMenuOnce !== 'function') return;
    try {
      await this._bridge.suppressContextMenuOnce(tabId);
    } catch {
      // Best-effort guard; a content-script issue must not block normal clicks.
    }
  }

  _matchesField(actual, expected) {
    if (actual == null) return false;
    const normalize = value => String(value).normalize('NFC')
      .replace(/[\u200B\uFEFF]/g, '').replace(/\s+/g, ' ').trim();
    return normalize(actual) === normalize(expected);
  }

  _typeSucceeded(actual, expected) {
    if (actual == null) return false;
    if (this._matchesField(actual, expected)) return true;
    const a = String(actual).trim();
    const e = expected.trim();
    if (!e) return false;
    if (a.toLocaleLowerCase() === e.toLocaleLowerCase()) return true;
    const aDigits = a.replace(/\D/g, '');
    const eDigits = e.replace(/\D/g, '');
    if (eDigits.length >= 4 && !/[A-Za-z]/.test(a + e) && aDigits === eDigits) return true;
    return false;
  }

  async _readField(tabId, index) {
    if (typeof this._bridge.getElementValueResult === 'function') {
      return this._bridge.getElementValueResult(tabId, index);
    }
    const value = await this._bridge.getElementValue(tabId, index);
    return { value, reason: value == null ? 'unavailable' : null };
  }

  async _readTypedValueForVerification(tabId, index, expected) {
    const delays = [0, 120, 250, 400];
    let result = { ok: false, value: null, reason: 'unavailable' };

    for (let attempt = 0; attempt < delays.length; attempt++) {
      if (delays[attempt] > 0) {
        await this._sleep(delays[attempt]);
      }

      result = await this._readField(tabId, index);
      if (this._typeSucceeded(result?.value, expected) || result?.reason === 'sensitive') {
        return result;
      }
    }

    return result;
  }

  async _executeScroll(direction, amount, pageState) {
    const AMOUNTS = { small: 200, medium: 500, large: pageState.viewportHeight };
    const delta = (direction === 'down' ? 1 : -1) * (AMOUNTS[amount] || 500);
    await this._inputControl.execute('scroll', {
      x: Math.round(pageState.viewportWidth / 2),
      y: Math.round(pageState.viewportHeight / 2),
      delta_x: 0,
      delta_y: delta,
      duration_ms: 300,
    }, pageState.context);
  }

  async _executeScrollElement(index, direction, amount, pageState) {
    const { x, y, pageState: freshState } = await this._getValidatedCoords(index, pageState);
    const AMOUNTS = { small: 200, medium: 500, large: pageState.viewportHeight };
    const delta = (direction === 'down' ? 1 : -1) * (AMOUNTS[amount] || 500);
    await this._inputControl.execute('scroll', {
      x, y, delta_x: 0, delta_y: delta, duration_ms: 300,
    }, freshState.context);
  }

  async _executeSelectOption(index, text, pageState) {
    // Click to open dropdown
    await this._executeClick(index, pageState);
    await this._sleep(300);
    // Re-fetch state — new options may have appeared
    const tabId = await this._bridge.getActiveTabId();
    const newState = await this._bridge.getPageState(tabId);
    // Find option by text match
    const option = newState.elements.find(el =>
      (el.text || '').toLowerCase().includes(text.toLowerCase()) ||
      (el.attrs && (el.attrs.value || '').toLowerCase().includes(text.toLowerCase()))
    );
    if (!option) throw new ExecutorError(`Option with text "${text}" not found after opening dropdown`);
    await this._executeClick(option.index, newState);
  }

  async _executeNavigate(url) {
    this._lastFill = null;
    await this._bridge.navigate(url);
    await this._bridge.waitForPageSettle();
  }

  // ── coordinate helpers ─────────────────────────────────────────────────────

  /**
   * Resolves and validates coordinates for an element.
   *
   * If the element is outside the viewport, scrolls to it via python-input-control,
   * re-fetches the page state, and retries
   * up to MAX_SCROLL_ATTEMPTS times.
   *
   * After all scroll attempts, validates that the final coordinates lie inside
   * the viewport before returning, so the native host never sees out-of-bounds
   * coordinates.
   */
  async _getValidatedCoords(index, pageState) {
    let el = (pageState.elements || []).find(e => e.index === index);

    // Element missing from the cached pageState — the page may have re-rendered
    // since the state was fetched (JS framework update, lazy load, navigation).
    // Re-fetch once to get the current DOM before giving up.
    if (!el) {
      const tabId = await this._bridge.getActiveTabId();
      const freshState = await this._bridge.getPageState(tabId);
      el = (freshState.elements || []).find(e => e.index === index);
      if (el) {
        pageState = freshState; // use fresh state for everything that follows
      } else {
        const available = (freshState.elements || []).map(e => e.index).join(', ');
        throw new ExecutorError(
          `Unknown element index ${index}. ` +
          `Page now has ${(freshState.elements || []).length} elements ` +
          `with indices: [${available || 'none'}]. ` +
          `The page may have changed — use an index from the current browser state.`,
        );
      }
    }

    const tabId = await this._bridge.getActiveTabId();
    const MAX_SCROLL_ATTEMPTS = 3;

    for (let attempt = 0; attempt < MAX_SCROLL_ATTEMPTS && !el.inViewport; attempt++) {
      await this._scrollToElement(tabId, index, el, pageState);
      await this._sleep(600);
      const newState = await this._bridge.getPageState(tabId);
      const newEl = newState.elements.find(e => e.index === index);
      if (!newEl) throw new ExecutorError(`Element ${index} disappeared after scroll`);
      el = newEl;
      pageState = newState;
    }

    const cx = el.rect.x + el.rect.w / 2;
    const cy = el.rect.y + el.rect.h / 2;
    const { x, y } = this._jitterCoords(el.rect, cx, cy);
    const rx = Math.round(x);
    const ry = Math.round(y);

    // Guard: if coords are still outside viewport after all scroll attempts,
    // throw a clear ExecutorError so the agent can recover, instead of letting
    // the native host emit a cryptic "outside virtual desktop bounds" error.
    const vw = pageState.viewportWidth;
    const vh = pageState.viewportHeight;
    const MARGIN = 2; // px — keep away from exact viewport edge
    if (rx < MARGIN || rx > vw - MARGIN || ry < MARGIN || ry > vh - MARGIN) {
      throw new ExecutorError(
        `Element ${index} coords (${rx}, ${ry}) are outside the safe viewport area ` +
        `(${MARGIN}..${vw - MARGIN} x ${MARGIN}..${vh - MARGIN}) ` +
        `after ${MAX_SCROLL_ATTEMPTS} scroll attempt(s). ` +
        `Element rect: x=${el.rect.x} y=${el.rect.y} w=${el.rect.w} h=${el.rect.h} ` +
        `inViewport=${el.inViewport}.`,
      );
    }

    return { x: rx, y: ry, el, pageState };
  }

  /**
   * Scrolls toward the element using python-input-control exclusively.
   * Native input failures propagate; there is no DOM scrolling fallback.
   *
   * @param {number} tabId
   * @param {number} index   - element index
   * @param {object} el      - element descriptor with rect
   * @param {object} pageState
   */
  async _scrollToElement(tabId, index, el, pageState) {
    const elementCenterY = el.rect.y + el.rect.h / 2;
    const viewportCenterY = pageState.viewportHeight / 2;
    const delta = Math.round(elementCenterY - viewportCenterY);
    const deltaX = el.rect.x < 0 || el.rect.x + el.rect.w > pageState.viewportWidth
      ? Math.round(el.rect.x + el.rect.w / 2 - pageState.viewportWidth / 2) : 0;
    await this._inputControl.execute('scroll', {
      x: Math.round(pageState.viewportWidth / 2),
      y: Math.round(pageState.viewportHeight / 2),
      delta_x: deltaX,
      delta_y: delta,
      duration_ms: 300,
    }, pageState.context);
  }

  /**
   * Applies human-like jitter to coordinates, avoiding the dead-zone at centre.
   */
  _jitterCoords(rect, cx, cy) {
    const padX = Math.max(3, Math.min(rect.w * 0.14, 12));
    const padY = Math.max(3, Math.min(rect.h * 0.18, 10));
    const deadX = Math.max(2, Math.min(8, rect.w * 0.1));
    const deadY = Math.max(2, Math.min(6, rect.h * 0.1));

    const randomBetween = (a, b) => a + Math.random() * (b - a);

    const jitterAxis = (min, max, center, dead, pad) => {
      const lo = [min + pad, center - dead];
      const hi = [center + dead, max - pad];
      const useLeft  = lo[1] > lo[0];
      const useRight = hi[1] > hi[0];
      if (useLeft && useRight) return Math.random() < 0.5
        ? randomBetween(lo[0], lo[1]) : randomBetween(hi[0], hi[1]);
      if (useLeft)  return randomBetween(lo[0], lo[1]);
      if (useRight) return randomBetween(hi[0], hi[1]);
      return center;
    };

    return {
      x: jitterAxis(rect.x, rect.x + rect.w, cx, deadX, padX),
      y: jitterAxis(rect.y, rect.y + rect.h, cy, deadY, padY),
    };
  }

  // ── misc helpers ───────────────────────────────────────────────────────────

  _rand(min, max) {
    return Math.floor(Math.random() * (max - min + 1)) + min;
  }

  _sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }
}
