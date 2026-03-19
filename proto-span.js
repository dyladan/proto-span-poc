'use strict';

const {
  bytesToHex,
  hexToBytesInto,
  TAG_TRACE_ID,
  TAG_SPAN_ID,
  TAG_PARENT_SPAN_ID,
  TAG_NAME,
  TAG_START_TIME,
  TAG_END_TIME,
  TAG_DROPPED_ATTRIBUTES_COUNT,
  TAG_DROPPED_EVENTS_COUNT,
  TAG_DROPPED_LINKS_COUNT,
  hrTimeToLongBits,
  nanosToHrTime,
  nanosToString,
  varint32Size,
  writeVarint32,
  attributeByteSize,
  writeAttributeDirect,
  ID_TRACE_SIZE,
  ID_SPAN_SIZE,
  ID_PARENT_SIZE,
  TIME_SIZE,
} = require('./span-helpers');

/**
 * ProtoSpan — all state stored as pre-serialized proto bytes.
 *
 * Direct buffer manipulation for maximum performance. IDs, name,
 * and timestamps are written into a single contiguous buffer at
 * construction time. Attributes are stored as a plain JS object
 * and serialized only at export time.
 */
class ProtoSpan {
  /**
   * @param {string}   traceId      32-char hex
   * @param {string}   spanId       16-char hex
   * @param {string}   parentSpanId 16-char hex, or '' for root
   * @param {string}   name         span name
   * @param {number[]} startTime    HrTime [seconds, nanos]
   * @param {Object}   [initialAttributes]  key/value pairs known at creation
   */
  constructor(traceId, spanId, parentSpanId, name, startTime, initialAttributes) {
    const hasParent = !!parentSpanId;
    const nameUtf8 = Buffer.byteLength(name);
    const nameTagSize = 1 + varint32Size(nameUtf8) + nameUtf8;

    // Layout: [traceId | spanId | parent? | name | startTime | endTime(reserved)]
    // Attributes are NOT in this buffer — they're stored as a plain object and
    // serialized only at export time, since they may change over span lifetime.
    const idsSize = ID_TRACE_SIZE + ID_SPAN_SIZE + (hasParent ? ID_PARENT_SIZE : 0);
    const fixedSize = idsSize + nameTagSize + TIME_SIZE + TIME_SIZE;
    const buf = Buffer.allocUnsafe(fixedSize);
    let pos = 0;

    // trace_id: field 1, wire type 2 (length-delimited), 16 bytes
    buf[pos++] = TAG_TRACE_ID; buf[pos++] = 16;
    hexToBytesInto(buf, pos, traceId); pos += 16;

    // span_id: field 2, wire type 2 (length-delimited), 8 bytes
    buf[pos++] = TAG_SPAN_ID; buf[pos++] = 8;
    hexToBytesInto(buf, pos, spanId); pos += 8;

    // parent_span_id: field 4, wire type 2 (length-delimited), 8 bytes
    if (hasParent) {
      buf[pos++] = TAG_PARENT_SPAN_ID; buf[pos++] = 8;
      hexToBytesInto(buf, pos, parentSpanId); pos += 8;
    }

    // name: field 5, wire type 2 (length-delimited), varint-prefixed UTF-8
    buf[pos++] = TAG_NAME;
    pos = writeVarint32(buf, pos, nameUtf8);
    buf.write(name, pos, nameUtf8, 'utf8'); pos += nameUtf8;

    // start_time_unix_nano: field 7, wire type 1 (64-bit fixed)
    const startBits = hrTimeToLongBits(startTime);
    buf[pos++] = TAG_START_TIME;
    buf.writeUInt32LE(startBits.low, pos); pos += 4;
    buf.writeUInt32LE(startBits.high, pos); pos += 4;

    // end_time_unix_nano: field 8, wire type 1 (64-bit fixed) — reserved slot
    this._endTimeOffset = pos;
    buf[pos++] = TAG_END_TIME;
    buf.writeUInt32LE(0, pos); pos += 4;
    buf.writeUInt32LE(0, pos); pos += 4;

    this._fixedBuf = buf;
    this._fixedLen = fixedSize;
    this._ended = false;
    this._hasParent = hasParent;

    // baseLen excludes the endTime slot
    this._baseLen = fixedSize - TIME_SIZE;

    // Attributes stored as a plain object — deferred serialization only at export.
    // Plain objects are cheaper than Map when keys are always strings, and V8
    // can optimize them into struct-like hidden classes when keys are consistent.
    this._attributes = null;

    // Seed with initial attributes if provided (shallow copy)
    if (initialAttributes) {
      this._attributes = { ...initialAttributes };
    }

    // Dropped counts — only serialized at export when non-zero
    this._droppedAttributesCount = 0;
    this._droppedEventsCount = 0;
    this._droppedLinksCount = 0;
  }

  // ---------- getters (decode from _fixedBuf on demand) ----------

  get traceId()      { return bytesToHex(this._fixedBuf, 2, 16); }
  get spanId()       { return bytesToHex(this._fixedBuf, 20, 8); }
  get parentSpanId() {
    return this._hasParent ? bytesToHex(this._fixedBuf, 30, 8) : '';
  }
  get name() {
    // name starts after IDs: offset = 28 + (hasParent ? 10 : 0)
    const nameStart = ID_TRACE_SIZE + ID_SPAN_SIZE + (this._hasParent ? ID_PARENT_SIZE : 0);
    let pos = nameStart + 1; // skip tag byte (0x2a)
    // read varint length
    let len = 0, shift = 0, b;
    do { b = this._fixedBuf[pos++]; len |= (b & 0x7f) << shift; shift += 7; } while (b >= 0x80);
    return this._fixedBuf.toString('utf8', pos, pos + len);
  }
  get startTime() {
    const off = this._endTimeOffset - TIME_SIZE; // startTime is right before endTime slot
    const low  = this._fixedBuf.readUInt32LE(off + 1);
    const high = this._fixedBuf.readUInt32LE(off + 5);
    const nanos = BigInt(high >>> 0) * 0x100000000n + BigInt(low >>> 0);
    return nanosToHrTime(nanos);
  }
  get endTime() {
    if (!this._ended) return null;
    const off = this._endTimeOffset;
    const low  = this._fixedBuf.readUInt32LE(off + 1);
    const high = this._fixedBuf.readUInt32LE(off + 5);
    const nanos = BigInt(high >>> 0) * 0x100000000n + BigInt(low >>> 0);
    return nanosToHrTime(nanos);
  }

  /** Return attributes as a plain object. */
  get attributes() {
    return this._attributes ?? {};
  }

  get droppedAttributesCount() { return this._droppedAttributesCount; }
  get droppedEventsCount()     { return this._droppedEventsCount; }
  get droppedLinksCount()      { return this._droppedLinksCount; }

  /** Duration in nanoseconds as BigInt, or null if not ended. */
  get duration() {
    if (!this._ended) return null;
    const sOff = this._endTimeOffset - TIME_SIZE;
    const sLow  = this._fixedBuf.readUInt32LE(sOff + 1);
    const sHigh = this._fixedBuf.readUInt32LE(sOff + 5);
    const eOff = this._endTimeOffset;
    const eLow  = this._fixedBuf.readUInt32LE(eOff + 1);
    const eHigh = this._fixedBuf.readUInt32LE(eOff + 5);
    const startNs = BigInt(sHigh >>> 0) * 0x100000000n + BigInt(sLow >>> 0);
    const endNs   = BigInt(eHigh >>> 0) * 0x100000000n + BigInt(eLow >>> 0);
    return endNs - startNs;
  }

  // ---------- mutators ----------

  /** End the span — writes end_time directly into the reserved slot. */
  end(endTime) {
    const bits = hrTimeToLongBits(endTime);
    const off = this._endTimeOffset;
    this._fixedBuf.writeUInt32LE(bits.low, off + 1);
    this._fixedBuf.writeUInt32LE(bits.high, off + 5);
    this._ended = true;
  }

  updateName(newName) {
    // Must rebuild _fixedBuf since name length may change
    const nameUtf8 = Buffer.byteLength(newName);
    const nameTagSize = 1 + varint32Size(nameUtf8) + nameUtf8;
    const idsSize = ID_TRACE_SIZE + ID_SPAN_SIZE + (this._hasParent ? ID_PARENT_SIZE : 0);
    const newFixedSize = idsSize + nameTagSize + TIME_SIZE + TIME_SIZE;
    const newBuf = Buffer.allocUnsafe(newFixedSize);

    // Copy IDs (unchanged)
    this._fixedBuf.copy(newBuf, 0, 0, idsSize);

    // Write new name: field 5, wire type 2 (length-delimited), varint-prefixed UTF-8
    let pos = idsSize;
    newBuf[pos++] = TAG_NAME;
    pos = writeVarint32(newBuf, pos, nameUtf8);
    newBuf.write(newName, pos, nameUtf8, 'utf8'); pos += nameUtf8;

    // Copy startTime + endTime from old buffer
    const oldTimeStart = this._endTimeOffset - TIME_SIZE;
    this._fixedBuf.copy(newBuf, pos, oldTimeStart, oldTimeStart + TIME_SIZE + TIME_SIZE);
    this._endTimeOffset = pos + TIME_SIZE;

    this._fixedBuf = newBuf;
    this._fixedLen = newFixedSize;
    this._baseLen = newFixedSize - TIME_SIZE;
  }

  /** Store attribute — serialized only at export time. */
  setAttribute(key, value) {
    if (!this._attributes) this._attributes = {};
    this._attributes[key] = value;
  }

  setDroppedAttributesCount(n) { this._droppedAttributesCount = n; }
  setDroppedEventsCount(n)     { this._droppedEventsCount = n; }
  setDroppedLinksCount(n)      { this._droppedLinksCount = n; }

  // ---------- export ----------

  /** Pre-serialized base fields + encode attributes on the fly. */
  toProtobuf() {
    const baseLen = this._ended ? this._fixedLen : this._baseLen;
    const keys = this._attributes ? Object.keys(this._attributes) : null;
    const hasAttrs = keys && keys.length > 0;
    const dc1 = this._droppedAttributesCount;
    const dc2 = this._droppedEventsCount;
    const dc3 = this._droppedLinksCount;
    const hasCounts = dc1 || dc2 || dc3;
    if (!hasAttrs && !hasCounts) {
      return this._fixedBuf.subarray(0, baseLen);
    }
    if (!hasAttrs) {
      // Only dropped counts, no attributes
      let dcSize = 0;
      if (dc1) dcSize += 1 + varint32Size(dc1);
      if (dc2) dcSize += 1 + varint32Size(dc2);
      if (dc3) dcSize += 1 + varint32Size(dc3);
      const dcBuf = Buffer.allocUnsafe(dcSize);
      let dpos = 0;
      if (dc1) { dcBuf[dpos++] = TAG_DROPPED_ATTRIBUTES_COUNT; dpos = writeVarint32(dcBuf, dpos, dc1); }
      if (dc2) { dcBuf[dpos++] = TAG_DROPPED_EVENTS_COUNT;     dpos = writeVarint32(dcBuf, dpos, dc2); }
      if (dc3) { dcBuf[dpos++] = TAG_DROPPED_LINKS_COUNT;      dpos = writeVarint32(dcBuf, dpos, dc3); }
      return Buffer.concat([
        this._fixedBuf.subarray(0, baseLen),
        dcBuf,
      ]);
    }
    // Encode attributes into a temporary buffer
    let attrSize = 0;
    for (let i = 0; i < keys.length; i++) attrSize += attributeByteSize(keys[i], this._attributes[keys[i]]);
    const attrBuf = Buffer.allocUnsafe(attrSize);
    let pos = 0;
    for (let i = 0; i < keys.length; i++) pos = writeAttributeDirect(attrBuf, pos, keys[i], this._attributes[keys[i]]);

    // Dropped counts — only include when non-zero
    if (!hasCounts) {
      return Buffer.concat([
        this._fixedBuf.subarray(0, baseLen),
        attrBuf,
      ]);
    }
    let dcSize = 0;
    if (dc1) dcSize += 1 + varint32Size(dc1);
    if (dc2) dcSize += 1 + varint32Size(dc2);
    if (dc3) dcSize += 1 + varint32Size(dc3);
    const dcBuf = Buffer.allocUnsafe(dcSize);
    let dpos = 0;
    if (dc1) { dcBuf[dpos++] = TAG_DROPPED_ATTRIBUTES_COUNT; dpos = writeVarint32(dcBuf, dpos, dc1); }
    if (dc2) { dcBuf[dpos++] = TAG_DROPPED_EVENTS_COUNT;     dpos = writeVarint32(dcBuf, dpos, dc2); }
    if (dc3) { dcBuf[dpos++] = TAG_DROPPED_LINKS_COUNT;      dpos = writeVarint32(dcBuf, dpos, dc3); }
    return Buffer.concat([
      this._fixedBuf.subarray(0, baseLen),
      attrBuf,
      dcBuf,
    ]);
  }

  /** Export as OTLP/JSON — decodes everything from buffers. */
  toJSON() {
    const obj = {
      traceId: this.traceId,
      spanId: this.spanId,
      parentSpanId: this.parentSpanId,
      name: this.name,
    };
    const sOff = this._endTimeOffset - TIME_SIZE;
    const sLow  = this._fixedBuf.readUInt32LE(sOff + 1);
    const sHigh = this._fixedBuf.readUInt32LE(sOff + 5);
    obj.startTimeUnixNano = nanosToString(
      BigInt(sHigh >>> 0) * 0x100000000n + BigInt(sLow >>> 0)
    );
    if (this._ended) {
      const eOff = this._endTimeOffset;
      const eLow  = this._fixedBuf.readUInt32LE(eOff + 1);
      const eHigh = this._fixedBuf.readUInt32LE(eOff + 5);
      obj.endTimeUnixNano = nanosToString(
        BigInt(eHigh >>> 0) * 0x100000000n + BigInt(eLow >>> 0)
      );
    }
    if (this._attributes && Object.keys(this._attributes).length > 0) {
      obj.attributes = this._attributes;
    }
    if (this._droppedAttributesCount) obj.droppedAttributesCount = this._droppedAttributesCount;
    if (this._droppedEventsCount)     obj.droppedEventsCount = this._droppedEventsCount;
    if (this._droppedLinksCount)      obj.droppedLinksCount = this._droppedLinksCount;
    return JSON.stringify(obj);
  }
}

module.exports = ProtoSpan;
