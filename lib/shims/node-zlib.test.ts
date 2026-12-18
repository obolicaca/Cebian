import { deflate } from 'pako';
import { describe, expect, it } from 'vitest';
import { constants, gunzipSync, gzipSync } from '@/lib/shims/node-zlib';

const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

function expectErrorCode(fn: () => unknown, ErrorCtor: ErrorConstructor | RangeErrorConstructor | TypeErrorConstructor, code: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(ErrorCtor);
  expect((caught as { code?: string }).code).toBe(code);
}

describe('node:zlib browser shim', () => {
  it('round-trips UTF-8 text, binary bytes, empty payloads, subarrays, and typed views', () => {
    const text = '你好，Cebian Virtual Shell! 🚀\nline 2\n';
    const compressed = gzipSync(text);
    // RFC 1952 gzip 魔数：0x1f 0x8b
    expect(compressed[0]).toBe(0x1f);
    expect(compressed[1]).toBe(0x8b);
    expect(decode(gunzipSync(compressed))).toBe(text);

    const binary = new Uint8Array(256);
    for (let i = 0; i < 256; i++) binary[i] = i;
    expect(Array.from(gunzipSync(gzipSync(binary)))).toEqual(Array.from(binary));

    // 带非零 byteOffset 的 Uint8Array 切片，验证压缩与解压均按视图范围而非整块底层 buffer 处理
    const slice = binary.subarray(20, 84);
    const gzSlice = gzipSync(slice);
    const padded = new Uint8Array(gzSlice.byteLength + 32);
    padded.fill(0xff);
    padded.set(gzSlice, 17);
    expect(Array.from(gunzipSync(padded.subarray(17, 17 + gzSlice.byteLength)))).toEqual(Array.from(slice));

    const emptyCompressed = gzipSync(new Uint8Array(0));
    expect(gunzipSync(emptyCompressed).byteLength).toBe(0);

    const view = new DataView(binary.buffer, 16, 32);
    expect(Array.from(gunzipSync(gzipSync(view)))).toEqual(Array.from(binary.subarray(16, 48)));
    expect(Array.from(gunzipSync(gzipSync(binary.buffer)))).toEqual(Array.from(binary));
  });

  it('supports compression level constants and multi-member gzip streams across chunk boundaries', () => {
    const payload = 'cebian-shell-compression-test-'.repeat(200);
    const fast = gzipSync(payload, { level: constants.Z_BEST_SPEED });
    const best = gzipSync(payload, { level: constants.Z_BEST_COMPRESSION });
    const stored = gzipSync(payload, { level: constants.Z_NO_COMPRESSION });
    const defaultLevel = gzipSync(payload, { level: constants.Z_DEFAULT_COMPRESSION });
    const truncatedFloat = gzipSync(payload, { level: 1.9 });
    const nanLevel = gzipSync(payload, { level: Number.NaN });

    expect(best.byteLength).toBeLessThanOrEqual(fast.byteLength);
    expect(best.byteLength).toBeLessThan(stored.byteLength);
    for (const candidate of [fast, best, stored, defaultLevel, truncatedFloat, nanLevel]) {
      expect(decode(gunzipSync(candidate))).toBe(payload);
    }

    // 跨 pako 64 KiB 默认分块边界的多成员串联 gzip 流（70 KiB + 70 KiB）
    const part1 = gzipSync('A'.repeat(70 * 1024));
    const part2 = gzipSync('B'.repeat(70 * 1024));
    const combined = new Uint8Array(part1.byteLength + part2.byteLength);
    combined.set(part1, 0);
    combined.set(part2, part1.byteLength);
    const expanded = decode(gunzipSync(combined));
    expect(expanded.length).toBe(140 * 1024);
    expect(expanded.startsWith('AAAA')).toBe(true);
    expect(expanded.endsWith('BBBB')).toBe(true);
  });

  it('enforces maxOutputLength during streaming inflate/deflate and validates option bounds', () => {
    const oneMiB = new Uint8Array(1024 * 1024);
    const bomb = gzipSync(oneMiB);
    expect(bomb.byteLength).toBeLessThan(4096);

    expectErrorCode(() => gunzipSync(bomb, { maxOutputLength: 512 }), RangeError, 'ERR_BUFFER_TOO_LARGE');
    expectErrorCode(() => gunzipSync(bomb, { maxOutputLength: 1024 }), RangeError, 'ERR_BUFFER_TOO_LARGE');
    expectErrorCode(() => gunzipSync(bomb, { maxOutputLength: 65536 }), RangeError, 'ERR_BUFFER_TOO_LARGE');

    // 多成员串联炸弹（末成员仅 4 字节，总输出 128 KiB + 4），验证流式累计计数拦截
    const multiPart1 = gzipSync(new Uint8Array(128 * 1024));
    const multiPart2 = gzipSync('tail');
    const multiBomb = new Uint8Array(multiPart1.byteLength + multiPart2.byteLength);
    multiBomb.set(multiPart1, 0);
    multiBomb.set(multiPart2, multiPart1.byteLength);
    expectErrorCode(() => gunzipSync(multiBomb, { maxOutputLength: 4096 }), RangeError, 'ERR_BUFFER_TOO_LARGE');

    // 刚好命中上限（含 1024 边界）应成功，少 1 字节即拦截
    const exact1024 = gzipSync('x'.repeat(1024));
    expect(gunzipSync(exact1024, { maxOutputLength: 1024 }).byteLength).toBe(1024);
    expectErrorCode(() => gunzipSync(exact1024, { maxOutputLength: 1023 }), RangeError, 'ERR_BUFFER_TOO_LARGE');

    const exact = gzipSync('12345');
    expect(decode(gunzipSync(exact, { maxOutputLength: 5 }))).toBe('12345');
    expectErrorCode(() => gunzipSync(exact, { maxOutputLength: 4 }), RangeError, 'ERR_BUFFER_TOO_LARGE');
    expect(gunzipSync(gzipSync(''), { maxOutputLength: 0 }).byteLength).toBe(0);

    expectErrorCode(() => gzipSync('hello', { maxOutputLength: 4 }), RangeError, 'ERR_BUFFER_TOO_LARGE');
    expectErrorCode(() => gunzipSync(exact, { maxOutputLength: -1 }), RangeError, 'ERR_OUT_OF_RANGE');
    expectErrorCode(() => gunzipSync(exact, { maxOutputLength: Number.NaN }), RangeError, 'ERR_OUT_OF_RANGE');
    expectErrorCode(() => gunzipSync(exact, { maxOutputLength: Number.POSITIVE_INFINITY }), RangeError, 'ERR_OUT_OF_RANGE');

    expectErrorCode(() => gzipSync('hello', { level: -2 }), RangeError, 'ERR_OUT_OF_RANGE');
    expectErrorCode(() => gzipSync('hello', { level: 10 }), RangeError, 'ERR_OUT_OF_RANGE');
    expectErrorCode(() => gzipSync('hello', { level: Number.POSITIVE_INFINITY }), RangeError, 'ERR_OUT_OF_RANGE');
    expectErrorCode(() => gzipSync(null as unknown as string), TypeError, 'ERR_INVALID_ARG_TYPE');
  });

  it('rejects non-gzip, corrupted CRC32/ISIZE, truncated, and empty inputs on gunzipSync', () => {
    const zlibWrapped = deflate(new TextEncoder().encode('plain zlib, not gzip'));
    expect(() => gunzipSync(zlibWrapped)).toThrow();

    expect(() => gunzipSync(new TextEncoder().encode('not compressed'))).toThrow();
    expect(() => gunzipSync(new Uint8Array(0))).toThrow();

    const valid = gzipSync('truncated payload test');
    expect(() => gunzipSync(valid.subarray(0, 10))).toThrow();

    const badCrc = new Uint8Array(valid);
    badCrc[badCrc.length - 8] ^= 0xff;
    expectErrorCode(() => gunzipSync(badCrc), Error, 'Z_DATA_ERROR');

    const badIsize = new Uint8Array(valid);
    badIsize[badIsize.length - 1] ^= 0xff;
    expectErrorCode(() => gunzipSync(badIsize), Error, 'Z_DATA_ERROR');
  });

  it('backfills globalThis.Buffer on demand when running without Node globals', () => {
    const originalBuffer = globalThis.Buffer;
    try {
      // 模拟浏览器 / MV3 Service Worker 无全局 Buffer 的环境
      Reflect.deleteProperty(globalThis, 'Buffer');
      expect(globalThis.Buffer).toBeUndefined();

      const gz = gzipSync('browser-runtime-check');
      expect(globalThis.Buffer).toBeDefined();
      expect(decode(gunzipSync(gz))).toBe('browser-runtime-check');
    } finally {
      globalThis.Buffer = originalBuffer;
    }
  });
});
