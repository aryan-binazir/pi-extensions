import type { ImageContent, ModelImageResizeOptions, TextContent } from '@earendil-works/pi-ai';
import { formatDimensionNote, resizeImage, type ContextEvent } from '@earendil-works/pi-coding-agent';
import { getImageDimensions } from '@earendil-works/pi-tui';

const omitted = '[Screenshot omitted: the image could not be processed within the model image limits, so it was not sent.]';

function decodable(image: ImageContent) {
  const size = getImageDimensions(image.data, image.mimeType);
  return !!size && size.widthPx > 0 && size.heightPx > 0 && size.widthPx <= 32768 && size.heightPx <= 32768 && size.widthPx * size.heightPx <= 64_000_000;
}

export async function boundImages(content: (TextContent | ImageContent)[], resize?: ModelImageResizeOptions, signal?: AbortSignal): Promise<(TextContent | ImageContent)[]> {
  const bounded: (TextContent | ImageContent)[] = [];
  for (const block of content) {
    if (block.type === 'text') { bounded.push(block); continue; }
    signal?.throwIfAborted();
    const resized = decodable(block) ? await resizeImage(Buffer.from(block.data, 'base64'), block.mimeType, resize).catch(() => null) : null;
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

export function pruneScreenshots(messages: ContextEvent['messages']): ContextEvent['messages'] | undefined {
  const images = (message: ContextEvent['messages'][number]) => message.role === 'toolResult' && message.toolName.startsWith('computer_') ? message.content.filter(block => block.type === 'image').length : 0;
  let drop = Math.floor((messages.reduce((total, message) => total + images(message), 0) - keptScreenshots) / pruneBatch) * pruneBatch;
  if (drop <= 0) return undefined;
  return messages.map(message => drop > 0 && message.role === 'toolResult' && images(message)
    ? { ...message, content: message.content.map(block => block.type === 'image' && drop-- > 0 ? { type: 'text' as const, text: pruned } : block) }
    : message);
}
