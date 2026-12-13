import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { crc32, deflateSync } from 'node:zlib';
import { getImageDimensions } from '@earendil-works/pi-tui';
import { boundImages } from './images.ts';
import { png, pngHeader } from '../../tests/fixtures/png.ts';

const smallJpeg = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAACAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABgf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCXAUUYf//Z';
const image = (bytes: Buffer, mimeType = 'image/png') => ({ type: 'image' as const, data: bytes.toString('base64'), mimeType });

const workerThreads = createRequire(import.meta.url)('node:worker_threads') as typeof import('node:worker_threads');
let decodes = 0;
workerThreads.Worker = class extends workerThreads.Worker { constructor(...args: ConstructorParameters<typeof workerThreads.Worker>) { decodes++; super(...args); } };
syncBuiltinESMExports();

function chunk(kind: string, data: Buffer) {
  const b = Buffer.alloc(data.length + 12); b.writeUInt32BE(data.length); b.write(kind, 4); data.copy(b, 8);
  b.writeUInt32BE(crc32(b.subarray(4, -4)), b.length - 4); return b;
}
function rgba(width: number, height: number, { rows = height, filter = 1, idats = 1, extra = [] as Buffer[] } = {}) {
  const header = pngHeader(width, height), stride = width * 4 + 1, raw = Buffer.alloc(stride * rows, 7);
  header[25] = 6; header.writeUInt32BE(crc32(header.subarray(12, 29)), 29);
  for (let at = 0; at < raw.length; at += stride) raw[at] = filter;
  const body = deflateSync(raw), cut = Math.ceil(body.length / idats);
  return Buffer.concat([header, ...extra, ...Array.from({ length: idats }, (_, i) => chunk('IDAT', body.subarray(i * cut, (i + 1) * cut))), chunk('IEND', Buffer.alloc(0))]);
}

test('oversized screenshots are downscaled to 2000 pixels with a coordinate note', async () => {
  const [bounded, note] = await boundImages([image(png(3000, 1500))]);
  assert.equal(bounded.type, 'image');
  assert.deepEqual(getImageDimensions(bounded.data, bounded.mimeType), { widthPx: 2000, heightPx: 1000 });
  assert.equal(note.type, 'text');
  assert.match(note.text, /original 3000x1500, displayed at 2000x1000\. Multiply coordinates by 1\.50/);
});

test('an image that cannot be processed is omitted with a note while text and other images survive', async () => {
  const good = image(png(40, 20));
  const result = await boundImages([{ type: 'text', text: 'accessibility tree' }, image(pngHeader(3000, 1500)), good]);
  assert.deepEqual(result.map(block => block.type), ['text', 'text', 'image']);
  assert.equal(result[0].type === 'text' && result[0].text, 'accessibility tree');
  assert.match(result[1].type === 'text' ? result[1].text : '', /Screenshot omitted: the image could not be processed/);
  assert.deepEqual(result[2], good);
});

test('a screenshot within 2000 pixels but over the 4.5 MB encoded limit is re-encoded below it', async () => {
  const noisy = image(png(1400, 1400, { noise: true }));
  assert.ok(noisy.data.length > 4_718_592, 'fixture must exceed the encoded limit');
  const [bounded] = await boundImages([noisy]);
  assert.equal(bounded.type, 'image');
  assert.ok(bounded.type === 'image' && bounded.data.length < 4_718_592);
});

test("the active model's tighter resize limits apply on the first pass", async () => {
  const [bounded, note] = await boundImages([image(png(3000, 1500))], { maxWidth: 1000, maxHeight: 1000 });
  assert.ok(bounded.type === 'image');
  assert.deepEqual(getImageDimensions(bounded.data, bounded.mimeType), { widthPx: 1000, heightPx: 500 });
  assert.match(note.type === 'text' ? note.text : '', /displayed at 1000x500\. Multiply coordinates by 3\.00/);
});

test('a request aborted while an image is processing is rejected, whether or not another image follows', async () => {
  for (const count of [1, 2]) {
    const control = new AbortController();
    const pending = boundImages(Array.from({ length: count }, () => image(png(3000, 1500))), undefined, control.signal);
    control.abort(new Error('request aborted'));
    await assert.rejects(pending, /request aborted/);
  }
});

test('small real JPEG and WebP screenshots pass through unchanged without a note', async () => {
  const jpeg = { type: 'image' as const, mimeType: 'image/jpeg', data: smallJpeg };
  const webp = { type: 'image' as const, mimeType: 'image/webp', data: 'UklGRjoAAABXRUJQVlA4IC4AAADQAQCdASoCAAIAAUAmJaACdLoB+AADsAD+7nZ//q0PlofLQ/c+/+QWlct3YAAA' };
  assert.deepEqual(await boundImages([jpeg, webp]), [jpeg, webp]);
});

test('an image whose header cannot be read or exceeds the decode limits is omitted without decoding', async () => {
  const jpeg = Buffer.from(smallJpeg, 'base64'), sof = jpeg.indexOf(Buffer.from([255, 192]));
  const filled = image(Buffer.concat([jpeg.subarray(0, sof), Buffer.from([255]), jpeg.subarray(sof)]), 'image/jpeg');
  assert.equal(getImageDimensions(filled.data, filled.mimeType), null, 'fixture header must be unreadable');
  const result = await boundImages([filled, image(pngHeader(10000, 10000)), image(pngHeader(40000, 10)), image(pngHeader(0, 10))]);
  assert.equal(result.length, 4);
  assert.ok(result.every(block => block.type === 'text' && /Screenshot omitted/.test(block.text)));
});

test('an intact screenshot in the PNG form grim writes, within the limits, is returned unchanged without starting the decoder', async () => {
  const shots = [image(rgba(1280, 720, { idats: 5 })), image(png(40, 20))], before = decodes;
  assert.deepEqual(await boundImages(shots, undefined, undefined, true), shots);
  assert.deepEqual(await boundImages(shots, { maxWidth: 1280, maxHeight: 720 }, undefined, true), shots);
  assert.equal(decodes, before);
});

test('images that are not our own capture always go to the decoder, which omits a deflate stream zlib alone would accept', async () => {
  const before = decodes, shot = image(png(40, 20));
  assert.deepEqual(await boundImages([shot]), [shot]);
  assert.equal(decodes - before, 1);
  const zlibOnly = { type: 'image' as const, mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAAG0lEQVR4AQAEAPv/AAoUHgXAAQUAAAAAoP+vAwBoAD0UpXOVAAAAAElFTkSuQmCC' };
  const [block] = await boundImages([zlibOnly]);
  assert.match(block.type === 'text' ? block.text : '', /Screenshot omitted/);
});

test('a truncated or corrupt in-limit capture is still handed to the decoder and omitted', async () => {
  const whole = rgba(64, 32, { idats: 2 }), badCrc = Buffer.from(whole), flipped = Buffer.from(whole);
  badCrc[badCrc.length - 20] ^= 1;
  flipped[45] ^= 4; flipped.writeUInt32BE(crc32(flipped.subarray(37, 41 + flipped.readUInt32BE(33))), 41 + flipped.readUInt32BE(33));
  const broken = { 'header only': pngHeader(64, 32), 'cut mid-IDAT': whole.subarray(0, 60), 'no IEND': whole.subarray(0, -12), 'bad CRC': badCrc, 'corrupt deflate stream, valid CRC': flipped, 'too few rows, valid CRCs': rgba(64, 32, { rows: 31 }), 'unknown filter type': rgba(64, 32, { filter: 9 }), 'malformed tRNS': rgba(64, 32, { extra: [chunk('tRNS', Buffer.from('x'))] }) };
  for (const [name, bytes] of Object.entries(broken)) {
    const before = decodes, [block] = await boundImages([image(bytes)], undefined, undefined, true);
    assert.match(block.type === 'text' ? block.text : '', /Screenshot omitted/, name);
    assert.ok(decodes > before, `${name}: the decoder must make the call`);
  }
});

test('mislabelled images are omitted and images over the model limits still go to the decoder', async () => {
  const mislabelled = await boundImages([{ type: 'image', mimeType: 'image/png', data: smallJpeg }, image(png(40, 20), 'image/jpeg')]);
  assert.equal(mislabelled.length, 2);
  assert.ok(mislabelled.every(block => block.type === 'text' && /Screenshot omitted/.test(block.text)));

  for (const limits of [{ maxWidth: 39 }, { maxHeight: 19 }, { maxBytes: image(png(40, 20)).data.length }, { maxWidth: undefined }, { maxBytes: undefined }]) {
    const before = decodes, [bounded] = await boundImages([image(png(40, 20))], limits, undefined, true);
    assert.ok(decodes > before, JSON.stringify(limits));
    assert.notDeepEqual(bounded, image(png(40, 20)), JSON.stringify(limits));
  }
});
