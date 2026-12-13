import { expect, it } from 'vitest';
import { PeerWakeCircuit } from './circuit.js';

it.each(['ababa', 'abcabca', 'abcdabcda'])('bounds repeated returns on %s despite unrelated traffic', (walk) => {
  const circuit = new PeerWakeCircuit();
  for (let i = 1; i < walk.length; i++) {
    expect(circuit.reserve(walk[i - 1], walk[i], 0)).toBe(true);
    expect(circuit.reserve('x', 'y', 0)).toBe(true);
  }
  expect(circuit.reserve('a', 'b', 1)).toBe(false);
  expect(circuit.reserve('a', 'a', 1)).toBe(true);
  expect(circuit.reserve('a', 'new', 1)).toBe(true);
  expect(circuit.reserve('x', 'y', 1)).toBe(true);
  expect(circuit.reserve('a', 'b', 59_999)).toBe(false);
  expect(circuit.reserve('a', 'b', 60_000)).toBe(true);
});

it('does not combine parallel arrivals or traverse edges backwards in time', () => {
  const circuit = new PeerWakeCircuit();
  for (let i = 0; i < 8; i++) expect(circuit.reserve('a', 'b', i)).toBe(true);
  expect(circuit.reserve('c', 'a', 9)).toBe(true);
  expect(circuit.reserve('b', 'c', 10)).toBe(true);
  expect(circuit.reserve('a', 'b', 11)).toBe(true);
  expect(circuit.reserve('b', 'a', 12)).toBe(true);
  expect(circuit.reserve('a', 'b', 13)).toBe(true);
  expect(circuit.reserve('b', 'a', 14)).toBe(false); // c → a → b → a → b → a
});
