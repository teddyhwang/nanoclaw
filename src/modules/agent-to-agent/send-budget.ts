import { WINDOW_MS } from './circuit.js';

/** Per-process sliding window. Charge before enqueue or wake and reserve
 * the maximum transfer upfront so concurrent sends cannot overrun a cap. */
export const MAX_FILES = 8;
export const MAX_FILE_BYTES = 8 * 1024 * 1024;
export const MAX_MESSAGE_FILE_BYTES = 2 * MAX_FILE_BYTES;
export const MAX_EDGE_SENDS = 8;
export const MAX_FILE_SENDS = 4;
export const MAX_GROUP_SENDS = 24;

export class SendBudget {
  private readonly events = new Map<string, Array<{ at: number; files: boolean }>>();
  clear() {
    this.events.clear();
  }
  reserve(from: string, to: string, files: boolean, now = Date.now()): boolean {
    const keys = [
      ['edge', from, to],
      ['out', from],
      ['in', to],
    ].map((parts) => JSON.stringify(parts));
    for (const [key, items] of this.events) {
      if (items.at(-1)!.at <= now - WINDOW_MS) this.events.delete(key);
    }
    if (this.events.size > 4096) return false;
    const windows = keys.map((k) => (this.events.get(k) ?? []).filter((item) => item.at > now - WINDOW_MS));
    if (
      windows[0].length >= MAX_EDGE_SENDS ||
      windows[1].length >= MAX_GROUP_SENDS ||
      windows[2].length >= MAX_GROUP_SENDS
    )
      return false;
    if (files && windows[0].filter((item) => item.files).length >= MAX_FILE_SENDS) return false;
    keys.forEach((key, i) => this.events.set(key, [...windows[i], { at: now, files }]));
    return true;
  }
}
export const sendBudget = new SendBudget();
