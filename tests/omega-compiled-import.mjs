import assert from 'node:assert/strict';
import { OmegaSdkCoordinatorAdapter } from '../dist/integrations/omega/omega-sdk-coordinator.js';

assert.equal(typeof OmegaSdkCoordinatorAdapter, 'function');
console.log('Compiled Omega adapter imported successfully through Node.js.');
