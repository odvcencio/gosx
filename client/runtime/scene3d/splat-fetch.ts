import { validateSplatManifest, type SplatStreamManifest, type SplatStreamPage } from './splat-stream.ts';

const MAX_MANIFEST_BYTES = 24 * 1024 * 1024;
const abortIfNeeded = (signal: AbortSignal): void => {
  if (signal.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
};

async function readBounded(response: Response, limit: number, signal: AbortSignal): Promise<Uint8Array> {
  abortIfNeeded(signal);
  const reader = response.body?.getReader();
  if (!reader) {
    const length = response.headers.get('content-length');
    if (length == null || !/^\d+$/.test(length) || Number(length) > limit) {
      abortIfNeeded(signal);
      throw new Error('response too large');
    }
    const buffer = await response.arrayBuffer();
    abortIfNeeded(signal);
    if (buffer.byteLength > limit) throw new Error('response too large');
    return new Uint8Array(buffer);
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      abortIfNeeded(signal);
      const part = await reader.read();
      abortIfNeeded(signal);
      if (part.done) break;
      size += part.value.byteLength;
      if (size > limit) {
        await reader.cancel('response too large');
        throw new Error('response too large');
      }
      chunks.push(part.value);
    }
  } catch (error) {
    try { await reader.cancel(error); } catch { /* already closed */ }
    throw error;
  }
  if (chunks.length === 1) return chunks[0]!;
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

export async function fetchSplatManifest(fetchFn: typeof fetch, url: string, signal: AbortSignal): Promise<SplatStreamManifest> {
  abortIfNeeded(signal);
  const response = await fetchFn(url, { signal });
  abortIfNeeded(signal);
  if (!response.ok) throw new Error(`splat manifest request failed: ${response.status}`);
  const bytes = await readBounded(response, MAX_MANIFEST_BYTES, signal);
  abortIfNeeded(signal);
  let value: unknown;
  try { value = JSON.parse(new TextDecoder().decode(bytes)); }
  catch { throw new Error('invalid splat manifest JSON'); }
  abortIfNeeded(signal);
  return validateSplatManifest(value);
}

export async function fetchSplatPage(fetchFn: typeof fetch, url: string, page: SplatStreamPage, totalRecords: number, signal: AbortSignal): Promise<ArrayBuffer> {
  abortIfNeeded(signal);
  const start = page.offset;
  const count = page.count;
  if (!Number.isSafeInteger(start) || start < 0 || start % 48 !== 0 || !Number.isSafeInteger(count) || count < 1 || count > 65536 || !Number.isSafeInteger(totalRecords) || totalRecords < 0 || !Number.isSafeInteger(start + 48 * count) || start + 48 * count > totalRecords * 48 || !Number.isSafeInteger(totalRecords * 48)) throw new Error('invalid splat page bounds');
  const endExclusive = start + 48 * count;
  const expected = endExclusive - start;
  const response = await fetchFn(url, { headers: { Range: `bytes=${start}-${endExclusive - 1}` }, signal });
  abortIfNeeded(signal);
  if (response.status === 206) {
    const range = response.headers.get('content-range')?.match(/^bytes (\d+)-(\d+)\/(\d+)$/);
    if (!range || Number(range[1]) !== start || Number(range[2]) !== endExclusive - 1 || Number(range[3]) !== totalRecords * 48) {
      try { await response.body?.cancel('invalid Content-Range'); } catch { /* ignored */ }
      throw new Error('invalid splat Content-Range');
    }
  } else if (response.status === 200) {
    if (start !== 0 || expected !== totalRecords * 48) {
      try { await response.body?.cancel('server ignored Range'); } catch { /* ignored */ }
      throw new Error('server ignored Range');
    }
    const length = response.headers.get('content-length');
    if (length === null || !/^\d+$/.test(length) || Number(length) !== expected) {
      try { await response.body?.cancel('invalid Content-Length'); } catch { /* ignored */ }
      throw new Error('invalid splat Content-Length');
    }
  } else {
    try { await response.body?.cancel('unexpected status'); } catch { /* ignored */ }
    throw new Error(`splat page request failed: ${response.status}`);
  }
  const bytes = await readBounded(response, expected, signal);
  abortIfNeeded(signal);
  if (bytes.byteLength !== expected) throw new Error('invalid splat page length');
  return bytes.byteOffset === 0 && bytes.buffer instanceof ArrayBuffer && bytes.byteLength === bytes.buffer.byteLength
    ? bytes.buffer : bytes.slice().buffer as ArrayBuffer;
}
