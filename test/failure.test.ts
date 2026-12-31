import assert from 'node:assert/strict';
import test from 'node:test';
import { describeAgentFailure } from '../src/adapters/failure.js';

test('provider failure descriptions recognize actionable errors without sharing raw payloads', () => {
  const cases = [
    ['usage_limit_exceeded; try again at 5:18 PM', 'usage_limit'],
    ['HTTP 429: rate limit', 'rate_limit'],
    ['HTTP 401: invalid API key', 'auth'],
    ['model_not_found', 'model'],
    ['fetch failed: ECONNRESET', 'network'],
    ['unrecognized failure', 'unknown'],
  ] as const;
  for (const [input, expected] of cases) {
    const result = describeAgentFailure(input + ' PRIVATE_BACKEND_DETAIL');
    assert.equal(result.code, expected);
    assert.doesNotMatch(result.summary, /PRIVATE_BACKEND_DETAIL/);
  }
  assert.match(describeAgentFailure(cases[0][0]).summary, /5:18 PM/);
  assert.doesNotMatch(describeAgentFailure('usage limit; try again at 99:99 PM').summary, /99:99/);
});
