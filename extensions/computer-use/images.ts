import type { ImageContent, ModelImageResizeOptions, TextContent, ToolResultMessage } from '@earendil-works/pi-ai';
import { formatDimensionNote, resizeImage, type ContextEvent } from '@earendil-works/pi-coding-agent';
import { getImageDimensions } from '@earendil-works/pi-tui';
import { promisify } from 'node:util';
import { crc32, inflate, type InputType, type ZlibOptions } from 'node:zlib';

const omitted = '[Screenshot omitted: the image could not be processed within the model image limits, so it was not sent.]';

function decodableSize(image: ImageContent) {
  const size = getImageDimensions(image.data, image.mimeType);
  return size && size.widthPx > 0 && size.heightPx > 0 && size.widthPx <= 32768 && size.heightPx <= 32768 && size.widthPx * size.heightPx <= 64_000_000 ? size : null;
}

const pngMagic = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const inflateInfo = promisify(inflate) as unknown as (data: InputType, options: ZlibOptions) => Promise<{ buffer: Buffer; engine: { bytesWritten: number } }>;

// Stands in for the decoder on the PNG subset grim writes: 8-bit RGB(A), not interlaced, IHDR/IDAT/IEND only.
// zlib accepts a few crafted deflate streams the decoder rejects, so only our own captures may be checked this way.
async function intactPng(bytes: Buffer) {
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(pngMagic)) return null;
  const idat: Buffer[] = [];
  let ended = false;
  for (let at = 8; at < bytes.length;) {
    if (ended || at + 12 > bytes.length) return null;
    const length = bytes.readUInt32BE(at), end = at + 12 + length, kind = bytes.toString('latin1', at + 4, at + 8);
    if (end > bytes.length || crc32(bytes.subarray(at + 4, end - 4)) !== bytes.readUInt32BE(end - 4)) return null;
    if (at === 8) { if (kind !== 'IHDR' || length !== 13) return null; }
    else if (kind === 'IDAT') idat.push(bytes.subarray(at + 8, end - 4));
    else if (kind === 'IEND' && length === 0) ended = true;
    else return null;
    at = end;
  }
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20), channels = bytes[25] === 2 ? 3 : bytes[25] === 6 ? 4 : 0;
  if (!ended || !width || !height || bytes[24] !== 8 || !channels || bytes[26] || bytes[27] || bytes[28]) return null;
  const stride = 1 + width * channels, data = Buffer.concat(idat);
  const rows = await inflateInfo(data, { info: true, maxOutputLength: stride * height }).catch(() => null);
  if (!rows || rows.engine.bytesWritten !== data.length || rows.buffer.length !== stride * height) return null;
  for (let row = 0; row < rows.buffer.length; row += stride) if (rows.buffer[row] > 4) return null;
  return true;
}

export async function boundImages(content: (TextContent | ImageContent)[], resize?: ModelImageResizeOptions, signal?: AbortSignal, ownCapture = false): Promise<(TextContent | ImageContent)[]> {
  const bounded: (TextContent | ImageContent)[] = [];
  for (const block of content) {
    if (block.type === 'text') { bounded.push(block); continue; }
    signal?.throwIfAborted();
    const size = decodableSize(block);
    if (!size) { bounded.push({ type: 'text', text: omitted }); continue; }
    const bytes = Buffer.from(block.data, 'base64'), limits = { maxWidth: 2000, maxHeight: 2000, maxBytes: 4.5 * 1024 * 1024, ...resize };
    if (ownCapture && block.mimeType === 'image/png' && size.widthPx <= limits.maxWidth && size.heightPx <= limits.maxHeight && Math.ceil(bytes.length / 3) * 4 < limits.maxBytes && await intactPng(bytes)) {
      bounded.push({ type: 'image', data: bytes.toString('base64'), mimeType: block.mimeType }); continue;
    }
    const resized = await resizeImage(bytes, block.mimeType, resize).catch(() => null);
    if (!resized) { bounded.push({ type: 'text', text: omitted }); continue; }
    bounded.push({ type: 'image', data: resized.data, mimeType: resized.mimeType });
    const note = formatDimensionNote(resized);
    if (note) bounded.push({ type: 'text', text: note });
  }
  signal?.throwIfAborted();
  return bounded;
}

const keptScreenshots = 3, pruneBatch = 3;
const pruned = '[Older screenshot removed from context; take a new one if needed.]';

export function pruneScreenshots(messages: ContextEvent['messages']): void {
  const shots = messages.filter((message): message is ToolResultMessage => message.role === 'toolResult' && message.toolName.startsWith('computer_'));
  const images = shots.reduce((total, message) => total + message.content.filter(block => block.type === 'image').length, 0);
  let drop = Math.floor((images - keptScreenshots) / pruneBatch) * pruneBatch;
  for (const message of shots) {
    if (drop <= 0) return;
    message.content = message.content.map(block => block.type === 'image' && drop-- > 0 ? { type: 'text' as const, text: pruned } : block);
  }
}
