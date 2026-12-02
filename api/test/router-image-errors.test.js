import assert from 'node:assert/strict';
import test from 'node:test';
import { routerImageFailure } from '../src/services/router-image-errors.js';

test('recognizes the provider spending-cap error in an HTTP 200 response', () => {
  const body = { error: { code: 402, message: 'Spend cap exceeded (daily limit). Try again later or contact support.' } };
  assert.deepEqual(routerImageFailure(200, body), {
    problem: 'PROVIDER_LIMIT_REACHED',
    detail: 'RouterAI spending limit reached',
  });
  assert.equal(routerImageFailure(402, body).problem, 'PROVIDER_LIMIT_REACHED');
});

test('keeps other failures and successful images distinct from the spending cap', () => {
  assert.equal(routerImageFailure(200, { data: [{ b64_json: 'image' }] }), null);
  assert.equal(routerImageFailure(402, { error: { code: 402, message: 'Insufficient funds' } }).problem, 'GENERATION_FAILED');
  assert.equal(routerImageFailure(503, null).problem, 'GENERATION_FAILED');
});
