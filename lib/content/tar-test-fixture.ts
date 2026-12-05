import { gzipSync, strToU8 } from 'fflate';

function tarEntry(path: string, bytes: Uint8Array, type = '0') {
  const entry = new Uint8Array(512 + Math.ceil(bytes.length / 512) * 512);
  entry.set(strToU8(path));
  entry.set(strToU8(bytes.length.toString(8).padStart(11, '0')), 124);
  entry.fill(32, 148, 156);
  entry[156] = type.charCodeAt(0);
  entry.set(strToU8('ustar'), 257);
  const checksum = entry.subarray(0, 512).reduce((total, byte) => total + byte, 0);
  entry.set(strToU8(checksum.toString(8).padStart(6, '0') + '\0 '), 148);
  entry.set(bytes, 512);
  return entry;
}

async function gzipTar(...entries: Uint8Array[]) {
  const tar = new Uint8Array(await new Blob([...entries.map((entry) => entry.slice().buffer), new Uint8Array(1024)]).arrayBuffer());
  return gzipSync(tar);
}

export { gzipTar, tarEntry };
