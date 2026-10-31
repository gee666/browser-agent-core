import { CaptchaSolver } from '../background/captcha-solver.js';
import { jest } from '@jest/globals';

describe('CaptchaSolver', () => {
  let mockBridge;
  let solver;

  beforeEach(() => {
    mockBridge = {
      evaluateJs: jest.fn(),
      getActiveTabId: jest.fn().mockResolvedValue(1),
    };
    solver = new CaptchaSolver({ bridge: mockBridge, logger: console });
  });

  describe('hasCaptcha', () => {
    it('should detect no CAPTCHA when none present', async () => {
      mockBridge.evaluateJs.mockResolvedValue({
        turnstileCount: 0,
        challengeIframeCount: 0,
        captchaDivCount: 0,
        hasTurnstile: false,
        sitekey: null,
      });

      const result = await solver.hasCaptcha(1);

      expect(result.hasTurnstile).toBe(false);
      expect(mockBridge.evaluateJs).toHaveBeenCalled();
    });

    it('should detect Cloudflare Turnstile when present', async () => {
      mockBridge.evaluateJs.mockResolvedValue({
        turnstileCount: 1,
        challengeIframeCount: 0,
        captchaDivCount: 0,
        hasTurnstile: true,
        sitekey: '1x00000000000000000000BB',
      });

      const result = await solver.hasCaptcha(1);

      expect(result.hasTurnstile).toBe(true);
      expect(result.sitekey).toBe('1x00000000000000000000BB');
    });

    it('should handle evaluation errors gracefully', async () => {
      mockBridge.evaluateJs.mockRejectedValue(new Error('Evaluation failed'));

      const result = await solver.hasCaptcha(1);

      expect(result.hasTurnstile).toBe(false);
    });
  });

  describe('solve', () => {
    it('should return already_solving when solving in progress', async () => {
      solver._solving = true;

      const result = await solver.solve(1);

      expect(result.solved).toBe(false);
      expect(result.reason).toBe('already_solving');
    });

    it('should return no_captcha_found when no CAPTCHA detected', async () => {
      mockBridge.evaluateJs
        .mockResolvedValueOnce({ hasTurnstile: false }) // hasCaptcha check
        .mockResolvedValueOnce({ loaded: false, solved: false }); // widget status

      const result = await solver.solve(1);

      expect(result.solved).toBe(false);
      expect(result.reason).toBe('no_captcha_found');
    });

    it('should recognize already solved Turnstile', async () => {
      mockBridge.evaluateJs
        .mockResolvedValueOnce({ hasTurnstile: true, turnstileCount: 1 }) // hasCaptcha check
        .mockResolvedValueOnce({ loaded: true, solved: true, responseLength: 200 }); // widget status

      const result = await solver.solve(1);

      expect(result.solved).toBe(true);
      expect(result.method).toBe('already_solved');
    });

    it('should reset state after solving attempt', async () => {
      mockBridge.evaluateJs
        .mockResolvedValueOnce({ hasTurnstile: false });

      await solver.solve(1);

      expect(solver._solving).toBe(false);
    });
  });

  describe('waitForCaptcha', () => {
    it('should return immediately when CAPTCHA is present', async () => {
      mockBridge.evaluateJs.mockResolvedValue({
        hasTurnstile: true,
        turnstileCount: 1,
      });

      const result = await solver.waitForCaptcha(1, { timeout: 5000, interval: 100 });

      expect(result.hasTurnstile).toBe(true);
    });

    it('should return no CAPTCHA after timeout', async () => {
      mockBridge.evaluateJs.mockResolvedValue({
        hasTurnstile: false,
        turnstileCount: 0,
      });

      const result = await solver.waitForCaptcha(1, { timeout: 100, interval: 50 });

      expect(result.hasTurnstile).toBe(false);
    });
  });

  describe('reset', () => {
    it('should reset solver state', () => {
      solver._solving = true;
      solver._solveAttempts = 5;

      solver.reset();

      expect(solver._solving).toBe(false);
      expect(solver._solveAttempts).toBe(0);
    });
  });
});
