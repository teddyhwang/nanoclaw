import { expect, it } from 'vitest';
import { SendBudget } from './send-budget.js';
it('limits attachment transfers independently of text and expires the window', () => {
  const budget = new SendBudget();
  for (let i = 0; i < 4; i++) expect(budget.reserve('a', 'b', true, 100)).toBe(true);
  expect(budget.reserve('a', 'b', true, 101)).toBe(false);
  expect(budget.reserve('a', 'b', false, 102)).toBe(true);
  expect(budget.reserve('a', 'b', true, 60100)).toBe(true);
});
it('bounds fan-in and fan-out across distinct peers', () => {
  const budget = new SendBudget();
  for (let i = 0; i < 24; i++) {
    expect(budget.reserve('a', 'dest' + i, false)).toBe(true);
    expect(budget.reserve('src' + i, 'b', false)).toBe(true);
  }
  expect(budget.reserve('a', 'other', false)).toBe(false);
  expect(budget.reserve('other', 'b', false)).toBe(false);
  expect(budget.reserve('c', 'd', false)).toBe(true);
});
