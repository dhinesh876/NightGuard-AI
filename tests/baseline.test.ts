import { describe, it, expect } from 'vitest';
import { healthCheck } from '../src/index.js';

describe('NightGuard-AI Baseline', () => {
  it('should verify test runner and healthCheck functionality', () => {
    expect(healthCheck()).toBe(true);
  });
});
