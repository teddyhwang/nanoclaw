/** Which attachments carry bytes eligible for paid media work. */
export function mediaKind(att: Record<string, unknown>): 'audio' | 'video' | undefined {
  if (typeof att.data !== 'string' || !att.data || typeof att.mimeType !== 'string') return;
  // Buffer.from tolerates junk and partial encodings. Require standard,
  // padded base64 for paid work without allocating another decoded copy.
  const data = att.data;
  if (data.length % 4 !== 0 || /[^a-zA-Z0-9+/=]/.test(data)) return;
  const padding = data.indexOf('=');
  if (padding !== -1 && padding !== data.length - (data.endsWith('==') ? 2 : 1)) return;
  const mime = att.mimeType.split(';', 1)[0].trim().toLowerCase();
  const generic = att.type === undefined || att.type === 'file' || att.type === 'document';
  if (
    (generic || att.type === 'audio' || att.type === 'voice') &&
    /^audio\/(ogg|mpeg|mp4|wav|webm|aac|flac|x-m4a)$/.test(mime)
  )
    return 'audio';
  if ((generic || att.type === 'video') && /^video\/(mp4|webm|quicktime)$/.test(mime)) return 'video';
}
