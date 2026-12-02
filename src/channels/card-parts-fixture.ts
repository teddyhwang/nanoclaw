// Test fixture: a real send_card payload, shared by the card tests.

/** The send_card payload from the Nicole Telegram DM, 2026-12-01 (session sess-1782667109243-amplxp). */
export const VISIT_CARD: Record<string, unknown> & { children: unknown[] } = {
  title: 'Han, Katy & Cole’s Visit · Dec. 1–6',
  children: [
    {
      type: 'Table',
      props: {
        headers: ['Day', 'Morning / Afternoon', 'Evening'],
        rows: [
          ['Tue, Dec. 1', '4 p.m. arrival', 'Dinner at your place'],
          ['Wed, Dec. 2', 'Free time', 'Mercado with Ted’s mom'],
          ['Thu, Dec. 3', '9:30 a.m. pickleball · Kalguksu lunch', 'Nicole cooks dinner'],
          ['Fri, Dec. 4', '9:30 a.m. padel · Lunch open', 'Adults’ night out · Nome tentative · No karaoke'],
          ['Sat, Dec. 5', 'Lunch by Ted’s mom · STACKT Holiday Hills + The Well', 'Downtown dinner TBD'],
          ['Sun, Dec. 6', 'Plans and departure TBD', '—'],
        ],
      },
    },
  ],
};
