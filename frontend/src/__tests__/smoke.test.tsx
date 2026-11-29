import { describe, expect, it } from 'vitest';
import App from '../App';

// Phase 0 smoke test — proves the test pipeline works.
describe('PTT scaffold', () => {
  it('renders the app entry point', () => {
    expect(typeof App).toBe('function');
  });
});
