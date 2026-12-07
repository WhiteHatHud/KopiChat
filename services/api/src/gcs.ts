import type { Readable } from 'node:stream';
import { inspectWavHeader, sliceWavByteRange, wrapPcmAsWav, type WavLayout } from '@kopichat/core';
import type { Storage } from 'firebase-admin/storage';

export interface MediaReader {
  /** Opens a recording from private storage. No storage URL is returned to the browser. */
  open(gsUri: string): Promise<Readable>;
}

export class GcsMediaReader implements MediaReader {
  constructor(private readonly storage: Pick<Storage, 'bucket'>, private readonly allowedBucket: string) {}

  async open(gsUri: string): Promise<Readable> {
    const match = /^gs:\/\/([^/]+)\/(.+)$/.exec(gsUri);
    if (!match) throw new Error('Invalid gs:// recording reference');
    if (match[1] !== this.allowedBucket) throw new Error('Recording is outside the configured recordings bucket');
    const bucket = this.storage.bucket(this.allowedBucket);
    const name = match[2]!;
    const [metadata] = await bucket.file(name).getMetadata();
    return bucket.file(name, { generation: metadata.generation }).createReadStream();
  }
}

/**
 * The part of a WAV recording between `startMs` and `endMs`, as a standalone WAV clip.
 * Reading stops once the clip has been read, so an answer early in a long call does not download the whole call.
 */
export async function extractWavClip(stream: Readable, startMs: number, endMs: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let length = 0;
  let layout: WavLayout | null = null;
  for await (const chunk of stream) {
    chunks.push(chunk as Buffer);
    length += (chunk as Buffer).length;
    layout ??= inspectWavHeader(Buffer.concat(chunks));
    if (layout && length >= sliceWavByteRange(layout, startMs, endMs).end) break;
  }
  if (!layout) throw new Error('Recording is not a readable WAV file');
  const all = Buffer.concat(chunks);
  const { start, end } = sliceWavByteRange(layout, startMs, endMs);
  const frameBytes = 2 * layout.channels;
  const available = Math.max(0, Math.min(end, all.length) - start);
  return wrapPcmAsWav(layout, all.subarray(start, start + available - (available % frameBytes)));
}
