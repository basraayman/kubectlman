import { describe, expect, it } from 'vitest';
import { asks, names, severalOf, whenOf } from '../src/map/words.js';

describe('the words of a map', () => {
  it('say a schedule the way somebody would', () => {
    for (const [schedule, words] of [
      ['0 3 * * *', 'every day at 3:00'], ['30 14 * * *', 'every day at 14:30'], ['*/5 * * * *', 'every 5 minutes'], ['* * * * *', 'every minute'], ['*/1 * * * *', 'every minute'],
      ['0 * * * *', 'every hour'], ['15 * * * *', 'every hour, at 15 past'], ['0 */6 * * *', 'every 6 hours'], ['0 9 * * 1-5', 'on weekdays at 9:00'], ['0 9 * * 1', 'every Monday at 9:00'],
      ['0 0 1 * *', 'on day 1 of the month at 0:00'], ['@daily', 'every day at 0:00'], ['@hourly', 'every hour'], ['0 9 * * 7', 'every Sunday at 9:00'],
      // What is hard to say is better left as it is.
      ['0 9,17 * 3 *', 'on 0 9,17 * 3 *'], ['5 4 1 * 1', 'on 5 4 1 * 1'], ['nonsense', 'on nonsense'], ['', 'on no schedule yet'],
    ] as const) expect([schedule, whenOf(schedule)]).toEqual([schedule, words]);
    expect(whenOf('0 3 * * *', 'Europe/Amsterdam')).toBe('every day at 3:00, Europe/Amsterdam');
  });

  it('name a few, and say how many more there are', () => {
    expect([[], ['a'], ['a', 'b'], ['a', 'b', 'c']].map((list) => names(list))).toEqual(['', 'a', 'a and b', 'a, b and c']);
    expect(names(['a', 'b', 'c', 'd'], 2)).toBe('a, b and 2 more');
    expect(['Ingress', 'NetworkPolicy', 'Gateway', 'Pod'].map(severalOf)).toEqual(['Ingresses', 'NetworkPolicies', 'Gateways', 'Pods']);
  });

  it('say what a selector asks for', () => {
    expect(asks({ matchLabels: { app: 'web', tier: 'front' } })).toBe('app=web and tier=front');
    expect(asks({ matchExpressions: [{ key: 'tier', operator: 'In', values: ['a', 'b'] }, { key: 'x', operator: 'Exists' }, { key: 'y', operator: 'DoesNotExist' }] })).toMatch(/tier.*a.*b.*x.*y/);
  });
});
