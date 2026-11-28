// Stamps a server address and enrollment token into the Android agent APK (like Setup.exe's appended config),
// so a phone that installs the APK from a client's download link enrolls itself on first launch.
//
// The values go into an extra ID-value pair ("HPT1") inside the APK Signing Block. That block is not covered by
// the v2/v3 signatures (verifiers skip unknown IDs, and the digest of the End of Central Directory uses the
// block's start offset, which doesn't move), so the APK stays validly signed by the same key and installs as an
// update over earlier copies. Only the EOCD's "central directory offset" changes.

const MAGIC = Buffer.from('APK Sig Block 42', 'ascii');
const CONFIG_ID = 0x31545048; // "HPT1"
const PADDING_ID = 0x42726577; // apksigner's verity padding pair: keeps the block a multiple of 4096 bytes

function findEocd(buf) {
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) return i;
  }
  throw new Error('Not a ZIP/APK (no end of central directory)');
}

/** Parses the APK Signing Block: { start, cdOffset, eocd, pairs: [{id, value}] } */
export function readSigningBlock(apk) {
  const eocd = findEocd(apk);
  const cdOffset = apk.readUInt32LE(eocd + 16);
  if (cdOffset < 32 || !apk.subarray(cdOffset - 16, cdOffset).equals(MAGIC)) throw new Error('APK has no v2+ signing block');
  const size = Number(apk.readBigUInt64LE(cdOffset - 24));
  const start = cdOffset - size - 8;
  if (start < 0 || Number(apk.readBigUInt64LE(start)) !== size) throw new Error('Corrupt APK signing block');
  const pairs = [];
  let p = start + 8;
  const end = cdOffset - 24;
  while (p + 12 <= end) {
    const len = Number(apk.readBigUInt64LE(p));
    if (len < 4 || p + 8 + len > end) throw new Error('Corrupt APK signing block entry');
    pairs.push({ id: apk.readUInt32LE(p + 8), value: apk.subarray(p + 12, p + 8 + len) });
    p += 8 + len;
  }
  return { start, cdOffset, eocd, pairs };
}

/** Returns a copy of the APK with {server, token} stamped in (replacing any earlier stamp). */
export function stampApk(apk, server, token) {
  const { start, cdOffset, eocd, pairs } = readSigningBlock(apk);
  const hadPadding = pairs.some((x) => x.id === PADDING_ID);
  const keep = pairs.filter((x) => x.id !== CONFIG_ID && x.id !== PADDING_ID);
  keep.push({ id: CONFIG_ID, value: Buffer.from(`${server}\n${token}\n`, 'utf8') });
  const enc = (x) => {
    const b = Buffer.alloc(12 + x.value.length);
    b.writeBigUInt64LE(BigInt(4 + x.value.length), 0);
    b.writeUInt32LE(x.id, 8);
    x.value.copy(b, 12);
    return b;
  };
  let body = Buffer.concat(keep.map(enc));
  if (hadPadding) {
    // total block = 8 (size) + pairs + 8 (size) + 16 (magic); pad it back to a multiple of 4096
    const total = 32 + body.length + 12;
    const pad = (4096 - (total % 4096)) % 4096;
    body = Buffer.concat([body, enc({ id: PADDING_ID, value: Buffer.alloc(pad) })]);
  }
  const size = BigInt(body.length + 24);
  const head = Buffer.alloc(8); head.writeBigUInt64LE(size);
  const foot = Buffer.alloc(24); foot.writeBigUInt64LE(size); MAGIC.copy(foot, 8);
  const block = Buffer.concat([head, body, foot]);
  const cd = Buffer.from(apk.subarray(cdOffset, eocd));
  const tail = Buffer.from(apk.subarray(eocd));
  tail.writeUInt32LE(start + block.length, 16); // new central directory offset
  return Buffer.concat([apk.subarray(0, start), block, cd, tail]);
}

/** {server, token} stamped into an APK, or null. */
export function readStamp(apk) {
  const pair = readSigningBlock(apk).pairs.find((x) => x.id === CONFIG_ID);
  if (!pair) return null;
  const [server, token] = pair.value.toString('utf8').split('\n');
  return { server, token };
}
