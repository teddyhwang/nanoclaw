import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { VISIT_CARD } from './card-parts-fixture.js';
import { cardAsText, cardPartText, cardProblems } from './card-parts.js';

describe('card-parts', () => {
  it('is the same file as the agent runner copy', () => {
    const host = readFileSync(new URL('./card-parts.ts', import.meta.url), 'utf8');
    const runner = readFileSync(
      new URL('../../container/agent-runner/src/mcp-tools/card-parts.ts', import.meta.url),
      'utf8',
    );
    expect(runner, 'edit both copies of card-parts.ts together').toBe(host);
  });
});

describe('cardPartText', () => {
  it('turns a table into one bullet per row, labelled by its first cell', () => {
    const table = VISIT_CARD.children[0] as never;
    expect(cardPartText(table)).toBe(
      [
        '- Tue, Dec. 1: Morning / Afternoon: 4 p.m. arrival; Evening: Dinner at your place',
        '- Wed, Dec. 2: Morning / Afternoon: Free time; Evening: Mercado with Ted’s mom',
        '- Thu, Dec. 3: Morning / Afternoon: 9:30 a.m. pickleball · Kalguksu lunch; Evening: Nicole cooks dinner',
        '- Fri, Dec. 4: Morning / Afternoon: 9:30 a.m. padel · Lunch open; Evening: Adults’ night out · Nome tentative · No karaoke',
        '- Sat, Dec. 5: Morning / Afternoon: Lunch by Ted’s mom · STACKT Holiday Hills + The Well; Evening: Downtown dinner TBD',
        '- Sun, Dec. 6: Morning / Afternoon: Plans and departure TBD; Evening: —',
      ].join('\n'),
    );
    expect(cardPartText(table, { markdown: true }).split('\n')[0]).toBe(
      '- **Tue, Dec. 1**: Morning / Afternoon: 4 p.m. arrival; Evening: Dinner at your place',
    );
  });

  it('escapes Markdown in cells and keeps the caption', () => {
    const part = { type: 'Table', props: { headers: ['a', 'b'], rows: [['x*y', 'p_q']], caption: 'Note' } };
    expect(cardPartText(part, { markdown: true })).toBe('Note\n- **x\\*y**: b: p\\_q');
  });

  it('lists chart points under the chart title', () => {
    const bar = {
      type: 'Chart',
      props: {
        title: 'Latency',
        chart: { type: 'bar', categories: ['1x', '20x'], series: [{ name: 'Before', values: [40, 990] }] },
      },
    };
    expect(cardPartText(bar)).toBe('Latency\n- 1x: Before: 40\n- 20x: Before: 990');
    const pie = {
      type: 'Chart',
      props: { title: 'Time', chart: { type: 'pie', segments: [{ label: 'Render', value: 55 }] } },
    };
    expect(cardPartText(pie, { markdown: true })).toBe('**Time**\n- **Render**: 55');
  });
});

describe('cardAsText', () => {
  it('keeps every part, not only the title', () => {
    const text = cardAsText(VISIT_CARD);
    expect(text.startsWith('Han, Katy & Cole’s Visit · Dec. 1–6\n\n- Tue, Dec. 1:')).toBe(true);
    expect(text).toContain('Sat, Dec. 5');
  });
});

describe('cardProblems per channel', () => {
  const longTable = {
    title: 'Long',
    children: [
      {
        type: 'Table',
        props: { headers: ['a', 'b'], rows: Array.from({ length: 30 }, (_, i) => [`row ${i}`, 'x'.repeat(200)]) },
      },
    ],
  };

  it('accepts the visit card on Telegram', () => {
    expect(cardProblems(VISIT_CARD, 'telegram')).toEqual([]);
  });

  it('refuses a card longer than a Telegram message, saying what to do', () => {
    const [problem] = cardProblems(longTable, 'telegram');
    expect(problem).toMatch(/as telegram shows it.*at most 4096 there\. Shorten it/);
    expect(cardProblems(longTable, 'slack')).toEqual([]);
    expect(cardProblems(longTable)).toEqual([]);
  });
});
