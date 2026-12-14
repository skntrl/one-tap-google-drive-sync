const textEncoder = new TextEncoder();

export function toExactArrayBuffer(data: ArrayBuffer | Uint8Array | string): ArrayBuffer {
  if (typeof data === 'string') {
    const encoded = textEncoder.encode(data);
    const out = new Uint8Array(encoded.byteLength);
    out.set(encoded);
    return out.buffer;
  }
  if (data instanceof Uint8Array) {
    if (
      data.buffer instanceof ArrayBuffer &&
      data.byteOffset === 0 &&
      data.byteLength === data.buffer.byteLength
    ) {
      return data.buffer;
    }
    const out = new Uint8Array(data.byteLength);
    out.set(data);
    return out.buffer;
  }
  return data;
}

export async function sha256Hex(data: ArrayBuffer | Uint8Array | string): Promise<string> {
  const buffer = toExactArrayBuffer(data);
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export function generateId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
