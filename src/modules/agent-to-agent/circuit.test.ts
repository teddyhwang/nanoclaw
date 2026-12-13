import { expect, it } from 'vitest';
import { allowsPeerWake, MAX_RESERVATIONS, type PeerRoute } from './circuit.js';

it.each(['ababa', 'abcabca', 'abcdabcda'])('bounds repeated returns on %s despite unrelated traffic', (walk) => {
  const routes: PeerRoute[] = [];
  for (let i = 1; i < walk.length; i++) {
    expect(allowsPeerWake(routes, walk[i - 1], walk[i])).toBe(true);
    routes.push({ source_group: walk[i - 1], target_group: walk[i] });
    expect(allowsPeerWake(routes, 'x', 'y')).toBe(true);
    routes.push({ source_group: 'x', target_group: 'y' });
  }
  expect(allowsPeerWake(routes, 'a', 'b')).toBe(false);
  expect(allowsPeerWake(routes, 'a', 'new')).toBe(true);
  expect(allowsPeerWake(routes, 'x', 'y')).toBe(true);
});

it('does not combine parallel arrivals or traverse edges backwards in time', () => {
  const routes: PeerRoute[] = [];
  for (const edge of [...Array<string>(8).fill('ab'), 'ca', 'bc', 'ab', 'ba', 'ab']) {
    expect(allowsPeerWake(routes, edge[0], edge[1])).toBe(true);
    routes.push({ source_group: edge[0], target_group: edge[1] });
  }
  expect(allowsPeerWake(routes, 'b', 'a')).toBe(false); // c → a → b → a → b → a
});

it('keeps the global reservation ceiling', () => {
  const routes = Array<PeerRoute>(MAX_RESERVATIONS).fill({ source_group: 'x', target_group: 'y' });
  expect(allowsPeerWake(routes, 'a', 'b')).toBe(false);
  expect(allowsPeerWake(routes.slice(1), 'a', 'b')).toBe(true);
});
