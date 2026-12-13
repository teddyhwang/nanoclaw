import { it, expect } from 'bun:test';
import fs from 'node:fs';
import { inboxPath, readInboxFile } from './inbox-file.js';
import { inboxFolderName } from './attachment-safety.generated.js';

it('matches the host-generated folder exactly, including hashed resource names', () => {
  const id = 'rooms/fixture/messages/1';
  const relative = 'inbox/' + inboxFolderName(id) + '/notes.txt';
  expect(inboxPath(relative, id)).toBe('/workspace/' + relative);
  expect(inboxPath(relative, 'other')).toBeNull();
  for (const invalid of [
    'inbox/m/../text',
    'inbox/../file',
    'inbox/m/.',
    '/inbox/m/file',
    '/workspace/inbox/m/file',
    'inbox/m/a\\b',
  ])
    expect(inboxPath(invalid, 'm')).toBeNull();
});
it('opens only a bounded regular file under the pinned inbox, with no link following', () => {
  const root = fs.mkdtempSync('/tmp/inbox-check-');
  try {
    const folder = root + '/inbox/m';
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(folder + '/ok', 'test');
    fs.writeFileSync(root + '/outside', 'fixture');
    fs.symlinkSync(root + '/outside', folder + '/link');
    fs.symlinkSync(root, root + '/inbox/other');
    expect(readInboxFile('m', 'inbox/m/ok', 4, root)?.toString()).toBe('test');
    expect(readInboxFile('m', 'inbox/m/ok', 3, root)).toBeNull();
    expect(readInboxFile('m', 'inbox/m/link', 64, root)).toBeNull();
    expect(readInboxFile('other', 'inbox/other/outside', 64, root)).toBeNull();
    fs.linkSync(root + '/outside', folder + '/hard');
    expect(readInboxFile('m', 'inbox/m/hard', 64, root)).toBeNull();
    fs.renameSync(root + '/inbox', root + '/moved');
    fs.symlinkSync(root + '/moved', root + '/inbox');
    expect(readInboxFile('m', 'inbox/m/ok', 4, root)).toBeNull();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
