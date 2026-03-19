'use strict';

/**
 * Shared helpers for the buffer-backed span POC.
 *
 * Fields (from opentelemetry-proto trace.proto):
 *   bytes    trace_id              = 1;  // 16 bytes
 *   bytes    span_id               = 2;  // 8 bytes
 *   bytes    parent_span_id        = 4;  // 8 bytes
 *   string   name                  = 5;  // variable length
 *   fixed64  start_time_unix_nano  = 7;  // HrTime → nanoseconds
 *   fixed64  end_time_unix_nano    = 8;  // HrTime → nanoseconds
 *   uint32   dropped_attributes_count = 10;
 *   uint32   dropped_events_count     = 12;
 *   uint32   dropped_links_count      = 14;
 */

const { Writer } = require('protobufjs/minimal');

// ============================================================
// Hex ↔ bytes helpers
// ============================================================

const HEX_CHARS = new Array(256);
for (let i = 0; i < 256; i++) HEX_CHARS[i] = i.toString(16).padStart(2, '0');

const HEX_VALUES = new Uint8Array(128);
for (let i = 0; i < 10; i++) HEX_VALUES[0x30 + i] = i;       // '0'-'9'
for (let i = 0; i < 6; i++)  HEX_VALUES[0x41 + i] = 10 + i;  // 'A'-'F'
for (let i = 0; i < 6; i++)  HEX_VALUES[0x61 + i] = 10 + i;  // 'a'-'f'

function hexToBytes(hex) {
  const buf = Buffer.allocUnsafe(hex.length >> 1);
  for (let i = 0; i < hex.length; i += 2) {
    buf[i >> 1] = (HEX_VALUES[hex.charCodeAt(i)] << 4) | HEX_VALUES[hex.charCodeAt(i + 1)];
  }
  return buf;
}

function bytesToHex(buf, offset, length) {
  let hex = '';
  for (let i = 0; i < length; i++) hex += HEX_CHARS[buf[offset + i]];
  return hex;
}

/** Write hex string directly into buf at byte offset. */
function hexToBytesInto(buf, offset, hex) {
  for (let i = 0; i < hex.length; i += 2) {
    buf[offset + (i >> 1)] = (HEX_VALUES[hex.charCodeAt(i)] << 4) | HEX_VALUES[hex.charCodeAt(i + 1)];
  }
}

// ============================================================
// Protobuf field tags  (field_number << 3 | wire_type)
// Wire type 2 = length-delimited
// ============================================================

const TAG_TRACE_ID       = (1 << 3 | 2); // 0x0a  wire type 2 (length-delimited)
const TAG_SPAN_ID        = (2 << 3 | 2); // 0x12
const TAG_PARENT_SPAN_ID = (4 << 3 | 2); // 0x22
const TAG_NAME           = (5 << 3 | 2); // 0x2a
const TAG_START_TIME     = (7 << 3 | 1); // 0x39  wire type 1 (64-bit)
const TAG_END_TIME       = (8 << 3 | 1); // 0x41
const TAG_ATTRIBUTES     = (9 << 3 | 2); // 0x4a  repeated KeyValue
const TAG_DROPPED_ATTRIBUTES_COUNT = (10 << 3 | 0); // 0x50  uint32
const TAG_DROPPED_EVENTS_COUNT     = (12 << 3 | 0); // 0x60  uint32
const TAG_DROPPED_LINKS_COUNT      = (14 << 3 | 0); // 0x70  uint32

// KeyValue submessage tags
const KV_TAG_KEY   = (1 << 3 | 2); // 0x0a  string
const KV_TAG_VALUE = (2 << 3 | 2); // 0x12  AnyValue submessage

// AnyValue oneof tags
const AV_TAG_STRING = (1 << 3 | 2); // 0x0a  string
const AV_TAG_BOOL   = (2 << 3 | 0); // 0x10  varint
const AV_TAG_INT    = (3 << 3 | 0); // 0x18  varint (int64)
const AV_TAG_DOUBLE = (4 << 3 | 1); // 0x21  64-bit

// Reusable writer — reset between uses (single-threaded Node.js)
const writer = Writer.create();

// ============================================================
// HrTime helpers
// ============================================================

/**
 * OTel HrTime = [seconds, nanos].  Convert to {low, high} uint32 pair
 * representing nanoseconds since epoch, suitable for protobufjs fixed64.
 */
function hrTimeToLongBits(hrTime) {
  const nanos = BigInt(hrTime[0]) * 1_000_000_000n + BigInt(hrTime[1]);
  return {
    low:  Number(BigInt.asUintN(32, nanos)),
    high: Number(BigInt.asUintN(32, nanos >> 32n)),
  };
}

/** Convert BigInt nanoseconds → HrTime [seconds, nanos]. */
function nanosToHrTime(nanos) {
  const sec = Number(nanos / 1_000_000_000n);
  const ns  = Number(nanos % 1_000_000_000n);
  return [sec, ns];
}

/** BigInt nanos → string (for JSON export). */
function nanosToString(nanos) {
  return nanos.toString();
}

// ============================================================
// Direct attribute encoding helpers (bypass protobufjs Writer)
// ============================================================

function varint32Size(v) {
  return v < 0x80 ? 1 : v < 0x4000 ? 2 : v < 0x200000 ? 3 : v < 0x10000000 ? 4 : 5;
}

function writeVarint32(buf, pos, v) {
  while (v > 0x7f) { buf[pos++] = (v & 0x7f) | 0x80; v >>>= 7; }
  buf[pos++] = v;
  return pos;
}

/** Size of a signed int64 varint. Negative values always take 10 bytes. */
function int64VarintSize(v) {
  if (v < 0) return 10;
  if (v < 0x80) return 1;
  if (v < 0x4000) return 2;
  if (v < 0x200000) return 3;
  if (v < 0x10000000) return 4;
  if (v < 0x800000000) return 5;
  if (v < 0x40000000000) return 6;
  if (v < 0x2000000000000) return 7;
  if (v < 0x100000000000000) return 8;
  return 9;
}

/** Write an int64 as varint. Fast path for 0..2^31-1, BigInt fallback otherwise. */
function writeInt64Varint(buf, pos, v) {
  if (v >= 0 && v <= 0x7fffffff) {
    while (v > 0x7f) { buf[pos++] = (v & 0x7f) | 0x80; v >>>= 7; }
    buf[pos++] = v;
    return pos;
  }
  // Large positive or negative: use BigInt for correctness
  let big = BigInt(v);
  if (big < 0n) big += 1n << 64n; // two's complement
  while (big > 0x7fn) { buf[pos++] = Number(big & 0x7fn) | 0x80; big >>= 7n; }
  buf[pos++] = Number(big);
  return pos;
}

/**
 * Compute the exact byte size of a KeyValue attribute in proto wire format.
 */
function attributeByteSize(key, value) {
  const keyUtf8 = Buffer.byteLength(key);
  const t = typeof value;
  let avPayload;
  if (t === 'string') {
    const valUtf8 = Buffer.byteLength(value);
    avPayload = 1 + varint32Size(valUtf8) + valUtf8;
  } else if (t === 'boolean') {
    avPayload = 2;
  } else if (t === 'number') {
    avPayload = Number.isInteger(value) ? 1 + int64VarintSize(value) : 9;
  } else {
    return 0;
  }
  const kvPayload = 1 + varint32Size(keyUtf8) + keyUtf8 + 1 + varint32Size(avPayload) + avPayload;
  return 1 + varint32Size(kvPayload) + kvPayload;
}

/**
 * Write a single KeyValue attribute directly into buf at pos.
 * Returns the new position after the written bytes.
 */
function writeAttributeDirect(buf, pos, key, value) {
  const keyUtf8 = Buffer.byteLength(key);
  const t = typeof value;

  // Compute AnyValue payload size
  let avPayload, avType, valUtf8;
  if (t === 'string') {
    avType = 0;
    valUtf8 = Buffer.byteLength(value);
    avPayload = 1 + varint32Size(valUtf8) + valUtf8;
  } else if (t === 'boolean') {
    avType = 1;
    avPayload = 2;
  } else if (t === 'number') {
    if (Number.isInteger(value)) {
      avType = 2;
      avPayload = 1 + int64VarintSize(value);
    } else {
      avType = 3;
      avPayload = 9;
    }
  }

  const kvPayload = 1 + varint32Size(keyUtf8) + keyUtf8 + 1 + varint32Size(avPayload) + avPayload;

  // TAG_ATTRIBUTES: field 9, wire type 2 — start KeyValue submessage
  buf[pos++] = TAG_ATTRIBUTES;
  pos = writeVarint32(buf, pos, kvPayload);
  // KV key: field 1, wire type 2 (string)
  buf[pos++] = KV_TAG_KEY;
  pos = writeVarint32(buf, pos, keyUtf8);
  pos += buf.write(key, pos, keyUtf8, 'utf8');
  // KV value: field 2, wire type 2 — start AnyValue submessage
  buf[pos++] = KV_TAG_VALUE;
  pos = writeVarint32(buf, pos, avPayload);

  switch (avType) {
    case 0: // AnyValue.string_value: field 1, wire type 2 (string)
      buf[pos++] = AV_TAG_STRING;
      pos = writeVarint32(buf, pos, valUtf8);
      pos += buf.write(value, pos, valUtf8, 'utf8');
      break;
    case 1: // AnyValue.bool_value: field 2, wire type 0 (varint)
      buf[pos++] = AV_TAG_BOOL;
      buf[pos++] = value ? 1 : 0;
      break;
    case 2: // AnyValue.int_value: field 3, wire type 0 (varint)
      buf[pos++] = AV_TAG_INT;
      pos = writeInt64Varint(buf, pos, value);
      break;
    case 3: // AnyValue.double_value: field 4, wire type 1 (64-bit fixed)
      buf[pos++] = AV_TAG_DOUBLE;
      buf.writeDoubleLE(value, pos);
      pos += 8;
      break;
  }
  return pos;
}

/**
 * Write a single KeyValue attribute into the Writer.
 * Supports string, number (int64 or double), and boolean values.
 */
function writeAttribute(w, key, value) {
  w.uint32(TAG_ATTRIBUTES).fork(); // start KeyValue
  w.uint32(KV_TAG_KEY).string(key);
  w.uint32(KV_TAG_VALUE).fork();   // start AnyValue
  const t = typeof value;
  if (t === 'string') {
    w.uint32(AV_TAG_STRING).string(value);
  } else if (t === 'number') {
    if (Number.isInteger(value)) {
      w.uint32(AV_TAG_INT).int64(value);
    } else {
      w.uint32(AV_TAG_DOUBLE).double(value);
    }
  } else if (t === 'boolean') {
    w.uint32(AV_TAG_BOOL).bool(value);
  }
  w.ldelim(); // end AnyValue
  w.ldelim(); // end KeyValue
}

/**
 * Encode all attributes from a Map into the Writer.
 */
function writeAttributes(w, attrs) {
  if (!attrs || attrs.size === 0) return;
  for (const [key, value] of attrs) {
    writeAttribute(w, key, value);
  }
}

/** Generate a random hex ID of the given byte length. */
function generateHexId(bytes) {
  let hex = '';
  for (let i = 0; i < bytes; i++) hex += HEX_CHARS[Math.floor(Math.random() * 256)];
  return hex;
}

// Fixed byte sizes for proto-encoded fields
const ID_TRACE_SIZE = 18;  // TAG(1) + len(1) + 16 bytes
const ID_SPAN_SIZE  = 10;  // TAG(1) + len(1) + 8 bytes
const ID_PARENT_SIZE = 10; // TAG(1) + len(1) + 8 bytes  (optional)
const TIME_SIZE = 9;       // TAG(1) + fixed64(8)
const DROPPED_COUNTS_SIZE = 6; // 3 fields × (TAG(1) + 1-byte varint(1))

module.exports = {
  Writer,
  // Hex helpers
  HEX_CHARS,
  hexToBytes,
  bytesToHex,
  hexToBytesInto,
  // Proto tags
  TAG_TRACE_ID,
  TAG_SPAN_ID,
  TAG_PARENT_SPAN_ID,
  TAG_NAME,
  TAG_START_TIME,
  TAG_END_TIME,
  TAG_ATTRIBUTES,
  TAG_DROPPED_ATTRIBUTES_COUNT,
  TAG_DROPPED_EVENTS_COUNT,
  TAG_DROPPED_LINKS_COUNT,
  KV_TAG_KEY,
  KV_TAG_VALUE,
  AV_TAG_STRING,
  AV_TAG_BOOL,
  AV_TAG_INT,
  AV_TAG_DOUBLE,
  // Shared writer (for RegularSpan)
  writer,
  // HrTime helpers
  hrTimeToLongBits,
  nanosToHrTime,
  nanosToString,
  // Direct encoding helpers
  varint32Size,
  writeVarint32,
  int64VarintSize,
  writeInt64Varint,
  attributeByteSize,
  writeAttributeDirect,
  // Writer-based encoding helpers
  writeAttribute,
  writeAttributes,
  // Utilities
  generateHexId,
  // Size constants
  ID_TRACE_SIZE,
  ID_SPAN_SIZE,
  ID_PARENT_SIZE,
  TIME_SIZE,
  DROPPED_COUNTS_SIZE,
};
