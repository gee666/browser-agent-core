import { jest } from '@jest/globals';
import { ActionExecutor, ExecutorError } from '../../background/executor.js';

// ── fixtures ──────────────────────────────────────────────────────────────────

const defaultPageState = {
  elements: [
    { index: 0, rect: { x: 100, y: 100, w: 200, h: 40 }, inViewport: true,  text: '', attrs: {} },
    { index: 1, rect: { x: 100, y: 900, w: 200, h: 40 }, inViewport: false, text: '', attrs: {} },
  ],
  context: { screenX: 0, screenY: 0, innerWidth: 1280, innerHeight: 720 },
  viewportWidth: 1280,
  viewportHeight: 720,
  scrollX: 0,
  scrollY: 0,
};

// scrolledState: element 1 is now in-viewport after a scroll
const scrolledState = {
  ...defaultPageState,
  elements: [
    { index: 0, rect: { x: 100, y: 100, w: 200, h: 40 }, inViewport: true, text: '', attrs: {} },
    { index: 1, rect: { x: 100, y: 400, w: 200, h: 40 }, inViewport: true, text: '', attrs: {} },
  ],
};

// ── mock setup ─────────────────────────────────────────────────────────────────

let mockBridge;
let mockInputControl;

beforeEach(() => {
  mockBridge = {
    navigate:           jest.fn().mockResolvedValue(undefined),
    waitForPageSettle:  jest.fn().mockResolvedValue(undefined),
    getActiveTabId:     jest.fn().mockResolvedValue(1),
    getPageState:       jest.fn().mockResolvedValue(defaultPageState),
    scrollToPosition:         jest.fn().mockResolvedValue(undefined),
    scrollElementIntoView:    jest.fn().mockResolvedValue(true),
    focusElement:             jest.fn().mockResolvedValue(true),
    suppressContextMenuOnce:  jest.fn().mockResolvedValue(true),
    getElementValue:          jest.fn().mockResolvedValueOnce('').mockResolvedValue('hello'), // default: matches typed text
  };
  mockInputControl = { execute: jest.fn().mockResolvedValue(undefined) };

  jest.spyOn(ActionExecutor.prototype, '_sleep').mockResolvedValue(undefined);
  jest.spyOn(ActionExecutor.prototype, '_rand').mockReturnValue(0);
});

afterEach(() => {
  // Even when a bridge exposes legacy helpers, no input may call them.
  expect(mockBridge.focusElement).not.toHaveBeenCalled();
  expect(mockBridge.scrollElementIntoView).not.toHaveBeenCalled();
  expect(mockBridge.scrollToPosition).not.toHaveBeenCalled();
  jest.restoreAllMocks();
});

// ── helpers ────────────────────────────────────────────────────────────────────

function makeExecutor() {
  return new ActionExecutor({ bridge: mockBridge, inputControl: mockInputControl });
}

function inputCalls() {
  return mockInputControl.execute.mock.calls;
}

function inputCommandSequence() {
  return inputCalls().map(c => c[0]);
}

// ── tests ──────────────────────────────────────────────────────────────────────

describe('ActionExecutor v2', () => {
  // 1. click produces mouse_move then mouse_click
  test('test_click_action_calls_mouse_move_then_click', async () => {
    const executor = makeExecutor();
    await executor.execute({ click: { index: 0 } }, defaultPageState);
    const commands = inputCommandSequence();
    expect(commands).toContain('mouse_move');
    expect(commands).toContain('mouse_click');
    expect(commands.indexOf('mouse_move')).toBeLessThan(commands.indexOf('mouse_click'));
  });

  // 2. Out-of-viewport targets use native wheel input before the click.
  test('test_click_out_of_viewport_uses_native_scroll', async () => {
    mockBridge.getPageState.mockResolvedValue(scrolledState);
    const executor = makeExecutor();
    await executor.execute({ click: { index: 1 } }, defaultPageState);
    expect(inputCommandSequence()).toEqual(['scroll', 'mouse_move', 'mouse_click']);
    expect(inputCalls()[0]).toEqual(['scroll', {
      x: 640, y: 360, delta_x: 0, delta_y: 560, duration_ms: 300,
    }, defaultPageState.context]);
    expect(executor._sleep.mock.calls.map(([ms]) => ms)).toEqual([600, 80, 100]);
  });

  // 3. out-of-viewport element causes bridge.getPageState to be called (re-fetch)
  test('test_click_out_of_viewport_refetches_page_state', async () => {
    mockBridge.getPageState.mockResolvedValue(scrolledState);
    const executor = makeExecutor();
    await executor.execute({ click: { index: 1 } }, defaultPageState);
    expect(mockBridge.getPageState).toHaveBeenCalled();
  });

  test('test_native_scroll_failure_propagates_without_dom_fallback_or_click', async () => {
    const error = new Error('Native input host unavailable');
    mockInputControl.execute.mockRejectedValue(error);
    const executor = makeExecutor();
    await expect(executor.execute({ click: { index: 1 } }, defaultPageState)).rejects.toBe(error);
    expect(inputCommandSequence()).toEqual(['scroll']);
    expect(mockBridge.getPageState).not.toHaveBeenCalled();
    expect(executor._sleep).not.toHaveBeenCalled();
  });

  test('test_native_scroll_above_viewport_uses_negative_relative_delta', async () => {
    const executor = makeExecutor();
    await executor._scrollToElement(1, 0, { rect: { x: 100, y: -100, w: 200, h: 40 } }, defaultPageState);
    expect(inputCalls()[0]).toEqual(['scroll', {
      x: 640, y: 360, delta_x: 0, delta_y: -440, duration_ms: 300,
    }, defaultPageState.context]);
  });

  test('test_native_scroll_uses_viewport_relative_rect_without_adding_scrollY', async () => {
    mockBridge.getPageState.mockResolvedValue(scrolledState);
    const executor = makeExecutor();
    const scrolledPageState = { ...defaultPageState, scrollY: 200, pageHeight: 2400 };
    const offscreenPageState = {
      ...scrolledPageState,
      elements: [
        defaultPageState.elements[0],
        { ...defaultPageState.elements[1], rect: { x: 100, y: 900, w: 200, h: 40 }, inViewport: false },
      ],
    };

    await executor.execute({ click: { index: 1 } }, offscreenPageState);

    // y=900 and h=40 are viewport-relative, so delta remains 920-360.
    expect(inputCalls()[0][0]).toBe('scroll');
    expect(inputCalls()[0][1].delta_y).toBe(560);
  });

  // 2c. element still out of viewport after max attempts → throws ExecutorError
  test('test_coords_outside_viewport_throws_after_max_attempts', async () => {
    // getPageState always returns element 1 as out-of-viewport
    mockBridge.getPageState.mockResolvedValue(defaultPageState);
    const executor = makeExecutor();
    await expect(executor.execute({ click: { index: 1 } }, defaultPageState))
      .rejects.toThrow(ExecutorError);
    // Only native scroll is attempted, at most MAX_SCROLL_ATTEMPTS (3) times.
    expect(inputCommandSequence()).toEqual(['scroll', 'scroll', 'scroll']);
    expect(executor._sleep.mock.calls.map(([ms]) => ms)).toEqual([600, 600, 600]);
  });

  test.each([
    [1500, 340, 960, 0],
    [-300, 340, -840, 0],
    [1500, 900, 960, 560],
  ])('native off-screen scroll handles both axes for rect (%i, %i)', async (x, y, deltaX, deltaY) => {
    const executor = makeExecutor();
    await executor._scrollToElement(1, 1, { rect: { x, y, w: 200, h: 40 } }, defaultPageState);
    expect(inputCalls()[0]).toEqual(['scroll', {
      x: 640, y: 360, delta_x: deltaX, delta_y: deltaY, duration_ms: 300,
    }, defaultPageState.context]);
  });

  test('horizontal native scroll refetches coordinates and retains click timing', async () => {
    const offscreen = { ...defaultPageState, elements: [{ index: 1, rect: { x: 1500, y: 340, w: 200, h: 40 }, inViewport: false }] };
    const fresh = { ...defaultPageState, elements: [{ ...defaultPageState.elements[0], index: 1 }] };
    mockBridge.getPageState.mockResolvedValue(fresh);
    const executor = makeExecutor(); jest.spyOn(executor, '_jitterCoords').mockReturnValue({ x: 200, y: 120 });
    await executor.execute({ click: { index: 1 } }, offscreen);
    expect(inputCommandSequence()).toEqual(['scroll', 'mouse_move', 'mouse_click']);
    expect(inputCalls()[0][1]).toMatchObject({ x: 640, y: 360, delta_x: 960, delta_y: 0, duration_ms: 300 });
    expect(inputCalls()[2][1]).toMatchObject({ x: 200, y: 120, hold_ms: 40 });
    expect(executor._sleep.mock.calls.map(([ms]) => ms)).toEqual([600, 80, 100]);
  });

  // unknown index — re-fetches page state once before throwing
  test('test_unknown_index_refetches_before_throwing', async () => {
    const executor = makeExecutor();
    // index 99 does not exist; getPageState still returns defaultPageState (no index 99)
    await expect(executor.execute({ click: { index: 99 } }, defaultPageState))
      .rejects.toThrow(ExecutorError);
    // Must have re-fetched
    expect(mockBridge.getPageState).toHaveBeenCalled();
  });

  // unknown index — succeeds after re-fetch provides the element
  test('test_unknown_index_succeeds_after_refetch', async () => {
    const executor = makeExecutor();
    // Simulate: original pageState has no index 5; re-fetch provides it in-viewport
    const stateWithIndex5 = {
      ...defaultPageState,
      elements: [
        ...defaultPageState.elements,
        { index: 5, rect: { x: 200, y: 200, w: 100, h: 30 }, inViewport: true, text: '', attrs: {} },
      ],
    };
    mockBridge.getPageState.mockResolvedValue(stateWithIndex5);
    await executor.execute({ click: { index: 5 } }, defaultPageState); // no index 5 in original
    const commands = inputCommandSequence();
    expect(commands).toContain('mouse_move');
    expect(commands).toContain('mouse_click');
  });

  // 4. navigate calls bridge.navigate and waitForPageSettle
  test('test_navigate_calls_bridge', async () => {
    const executor = makeExecutor();
    await executor.execute({ navigate: { url: 'https://x.com' } }, defaultPageState);
    expect(mockBridge.navigate).toHaveBeenCalledWith('https://x.com');
    expect(mockBridge.waitForPageSettle).toHaveBeenCalled();
    expect(mockInputControl.execute).not.toHaveBeenCalled();
  });

  // 5. type produces: mouse_move, mouse_click, press_shortcut (ctrl+a), press_key (Delete), type
  test('test_type_calls_select_all_then_delete_then_type', async () => {
    const executor = makeExecutor();
    await executor.execute({ type: { index: 0, text: 'hello' } }, defaultPageState);
    const commands = inputCommandSequence();
    expect(commands[0]).toBe('mouse_move');
    expect(commands[1]).toBe('mouse_click');
    expect(commands[2]).toBe('press_shortcut');
    expect(commands[3]).toBe('press_key');
    expect(commands[4]).toBe('type');

    // verify shortcut keys
    const shortcutCall = inputCalls().find(c => c[0] === 'press_shortcut');
    expect(shortcutCall[1].keys).toEqual(['control', 'a']);

    // verify delete key
    const deleteCall = inputCalls().find(c => c[0] === 'press_key');
    expect(deleteCall[1].key).toBe('Delete');

    // verify typed text
    const typeCall = inputCalls().find(c => c[0] === 'type');
    expect(typeCall[1].text).toBe('hello');
  });

  // 6. scroll down medium → delta_y: 500
  test('test_scroll_down_medium_calls_scroll', async () => {
    const executor = makeExecutor();
    await executor.execute({ scroll: { direction: 'down', amount: 'medium' } }, defaultPageState);
    const commands = inputCommandSequence();
    expect(commands).toContain('scroll');
    const scrollCall = inputCalls().find(c => c[0] === 'scroll');
    expect(scrollCall[1].delta_y).toBe(500);
  });

  // 7. scroll up small → delta_y: -200
  test('test_scroll_up_calls_negative_delta', async () => {
    const executor = makeExecutor();
    await executor.execute({ scroll: { direction: 'up', amount: 'small' } }, defaultPageState);
    const scrollCall = inputCalls().find(c => c[0] === 'scroll');
    expect(scrollCall[1].delta_y).toBe(-200);
  });

  // 8. wait sleeps for the specified milliseconds
  test('test_wait_sleeps', async () => {
    const sleepSpy = jest.spyOn(ActionExecutor.prototype, '_sleep').mockResolvedValue(undefined);
    const executor = makeExecutor();
    await executor.execute({ wait: { seconds: 2 } }, defaultPageState);
    expect(sleepSpy).toHaveBeenCalledWith(2000);
  });

  // 9. done returns the result object without touching inputControl
  test('test_done_returns_result_object', async () => {
    const executor = makeExecutor();
    const result = await executor.execute({ done: { success: true, message: 'ok' } }, defaultPageState);
    expect(result).toEqual({ done: true, success: true, message: 'ok' });
    expect(mockInputControl.execute).not.toHaveBeenCalled();
  });

  // Native clicking focuses the target; keep all existing settling delays.
  test('test_type_uses_native_click_focus_and_preserves_timing', async () => {
    mockBridge.getElementValue.mockResolvedValue('hello');
    const executor = makeExecutor();
    await executor.execute({ type: { index: 0, text: 'hello' } }, defaultPageState);
    expect(inputCommandSequence()).toEqual(['mouse_move', 'mouse_click', 'press_shortcut', 'press_key', 'type']);
    expect(inputCalls()[0][1].duration_ms).toBe(350);
    expect(inputCalls()[1][1]).toMatchObject({ button: 'left', count: 1, hold_ms: 40 });
    expect(inputCalls()[4][1]).toEqual({ text: 'hello', wpm: 55 });
    expect(executor._sleep.mock.calls.map(([ms]) => ms)).toEqual([80, 150, 80, 80, 80, 200]);
    for (const call of inputCalls()) expect(call[2]).toEqual(defaultPageState.context);
  });

  test('test_native_typing_click_failure_propagates_without_dom_focus_or_keyboard_input', async () => {
    const error = new Error('Native mouse click failed');
    mockInputControl.execute.mockResolvedValueOnce(undefined).mockRejectedValue(error);
    const executor = makeExecutor();
    await expect(executor.execute({ type: { index: 0, text: 'hello' } }, defaultPageState)).rejects.toBe(error);
    expect(inputCommandSequence()).toEqual(['mouse_move', 'mouse_click']);
    expect(executor._sleep.mock.calls.map(([ms]) => ms)).toEqual([80]);
    expect(mockBridge.getElementValue).toHaveBeenCalledTimes(1);
  });

  test('already filled fields are verified without clicking or clearing', async () => {
    mockBridge.getElementValue.mockReset().mockResolvedValue('hello');
    await makeExecutor().execute({ type: { index: 0, text: 'hello' } }, defaultPageState);
    expect(inputCalls()).toHaveLength(0);
  });

  test('polls delayed readback without rewriting, including a repeated planner step', async () => {
    mockBridge.getElementValue.mockResolvedValueOnce('').mockResolvedValueOnce('');
    const executor = makeExecutor();
    const fill = { type: { index: 0, text: 'hello' } };
    await executor.execute(fill, defaultPageState);
    await executor.execute(fill, defaultPageState);
    expect(inputCommandSequence()).toEqual(['mouse_move', 'mouse_click', 'press_shortcut', 'press_key', 'type']);
  });

  test('a transient lost read after success cannot trigger another delete', async () => {
    const executor = makeExecutor();
    const fill = { type: { index: 0, text: 'hello' } };
    await executor.execute(fill, defaultPageState);
    mockBridge.getElementValue.mockResolvedValueOnce(null);
    await executor.execute(fill, defaultPageState);
    expect(inputCalls().filter(c => c[0] === 'press_key')).toHaveLength(1);
  });

  test.each(['', 'wrong', null])('retries failed verification once across planner steps: %p', async value => {
    mockBridge.getElementValue.mockResolvedValue(value);
    const executor = makeExecutor();
    const fill = { type: { index: 0, text: 'hello' } };
    await expect(executor.execute(fill, defaultPageState)).rejects.toThrow(/verification failed/);
    await expect(executor.execute(fill, defaultPageState)).rejects.toThrow(/Repeated fill blocked/);
    expect(inputCalls().filter(c => c[0] === 'type')).toHaveLength(2);
  });

  test('an interrupted native fill restores focus and retries the partial value', async () => {
    const executor = makeExecutor();
    mockInputControl.recoverFocus = jest.fn();
    let value = '';
    mockBridge.getElementValue.mockReset().mockImplementation(async () => value);
    mockInputControl.execute.mockImplementation(async command => {
      if (command !== 'type') return;
      if (value === '') {
        value = 'hel';
        throw Object.assign(new Error('interrupted'), { code: 'E_SCRIPT_TAB' });
      }
      expect(mockInputControl.recoverFocus).toHaveBeenCalledTimes(1);
      value = 'hello';
    });
    await executor.execute({ type: { index: 0, text: 'hello' } }, defaultPageState);
    expect(value).toBe('hello');
    expect(inputCalls().filter(c => c[0] === 'type')).toHaveLength(2);
  });

  test('rechecks before clearing on retry and preserves a late update', async () => {
    mockBridge.getElementValue.mockReset().mockResolvedValue('hello');
    for (let i = 0; i < 5; i++) mockBridge.getElementValue.mockResolvedValueOnce('hel');
    await makeExecutor().execute({ type: { index: 0, text: 'hello' } }, defaultPageState);
    expect(mockBridge.getPageState).toHaveBeenCalled();
    expect(inputCalls().filter(c => c[0] === 'type')).toHaveLength(1);
  });

  test('does not retry at stale coordinates after navigation', async () => {
    mockBridge.getElementValue.mockResolvedValue('hel');
    mockBridge.getPageState.mockResolvedValue({ ...defaultPageState, url: 'another page' });
    await expect(makeExecutor().execute({ type: { index: 0, text: 'hello' } }, defaultPageState))
      .rejects.toThrow(/field changed/);
    expect(inputCalls().filter(c => c[0] === 'type')).toHaveLength(1);
  });

  test('test_sensitive_field_is_not_read_or_retried', async () => {
    mockBridge.getElementValueResult = jest.fn().mockResolvedValue({
      ok: false, value: null, reason: 'sensitive',
    });
    const executor = makeExecutor();
    await expect(executor.execute({ type: { index: 0, text: 'secret' } }, defaultPageState))
      .resolves.not.toThrow();
    expect(mockInputControl.execute.mock.calls.filter(c => c[0] === 'type')).toHaveLength(1);
  });

  // _typeSucceeded: null value is treated as failure (not positive confirmation).
  // Null covers lookup failure, stale index maps, reinjected content scripts,
  // or timeouts — none of which actually confirm typing landed.
  test('test_typeSucceeded_null_is_failure', () => {
    const executor = makeExecutor();
    expect(executor._typeSucceeded(null, 'anything')).toBe(false);
  });

  // _typeSucceeded: exact match
  test('test_typeSucceeded_exact_match', () => {
    const executor = makeExecutor();
    expect(executor._typeSucceeded('hello', 'hello')).toBe(true);
  });

  // _typeSucceeded: empty actual is failure
  test('test_typeSucceeded_empty_is_failure', () => {
    const executor = makeExecutor();
    expect(executor._typeSucceeded('', 'hello')).toBe(false);
  });

  test('test_typeSucceeded_accepts_common_site_formatting', () => {
    const executor = makeExecutor();
    expect(executor._typeSucceeded('(415) 555-0123', '4155550123')).toBe(true);
    expect(executor._typeSucceeded('AMSTERDAM', 'Amsterdam')).toBe(true);
  });

  test('test_clicks_are_explicit_left_clicks_and_arm_context_menu_guard', async () => {
    const executor = makeExecutor();
    await executor.execute({ click: { index: 0 } }, defaultPageState);
    expect(mockBridge.suppressContextMenuOnce).toHaveBeenCalledWith(1);
    const click = inputCalls().find(c => c[0] === 'mouse_click');
    expect(click[1]).toEqual(expect.objectContaining({ button: 'left', count: 1, hold_ms: 40 }));
  });

  test('rejects truncated values even when the prefix matches', () => {
    const executor = makeExecutor();
    const expected = 'A'.repeat(200);
    const actual   = 'A'.repeat(170); // 85% ≥ 80%
    expect(executor._typeSucceeded(actual, expected)).toBe(false);
    expect(executor._typeSucceeded('hello world', 'hello')).toBe(false);
    expect(executor._typeSucceeded('hello\u00a0world', 'hello\nworld')).toBe(true);
  });

  // 10. unknown action name throws ExecutorError
  test('test_unknown_action_throws', async () => {
    const executor = makeExecutor();
    await expect(executor.execute({ foobar: {} }, defaultPageState))
      .rejects.toThrow(ExecutorError);
  });

  // 11. action object with multiple keys throws ExecutorError
  test('test_multiple_keys_in_action_throws', async () => {
    const executor = makeExecutor();
    await expect(executor.execute({ click: { index: 0 }, scroll: {} }, defaultPageState))
      .rejects.toThrow(ExecutorError);
  });

  // 12. every inputControl.execute call receives pageState.context as the 3rd argument
  test('test_context_passed_to_every_inputcontrol_call', async () => {
    const executor = makeExecutor();
    await executor.execute({ click: { index: 0 } }, defaultPageState);
    for (const call of inputCalls()) {
      expect(call[2]).toEqual(defaultPageState.context);
    }
  });
});
