'use strict';

const {
  Writer,
  hexToBytes,
  bytesToHex,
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
  writeAttribute,
  ID_TRACE_SIZE,
  ID_SPAN_SIZE,
  ID_PARENT_SIZE,
  TIME_SIZE,
} = require('./span-helpers');

/**
 * WriterSpan — same strategy as ProtoSpan, using protobufjs Writer.
 *
 * Uses the Writer API for buffer construction instead of direct buffer
 * manipulation. Each instance creates its own Writer and calls finish()
 * immediately, producing identical bytes to ProtoSpan.
 *
 * Trade-off: cleaner code at the cost of Writer overhead (linked-list
 * ops, intermediate allocations for hexToBytes, extra copy on finish).
 */
class WriterSpan {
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
    const w = Writer.create();

    // trace_id: field 1, wire type 2 (length-delimited), 16 bytes
    w.uint32(TAG_TRACE_ID).bytes(hexToBytes(traceId));
    // span_id: field 2, wire type 2 (length-delimited), 8 bytes
    w.uint32(TAG_SPAN_ID).bytes(hexToBytes(spanId));
    // parent_span_id: field 4, wire type 2 (length-delimited), 8 bytes
    if (hasParent) {
      w.uint32(TAG_PARENT_SPAN_ID).bytes(hexToBytes(parentSpanId));
    }
    // name: field 5, wire type 2 (length-delimited)
    w.uint32(TAG_NAME).string(name);
    // start_time_unix_nano: field 7, wire type 1 (64-bit fixed)
    w.uint32(TAG_START_TIME).fixed64(hrTimeToLongBits(startTime));
    // end_time_unix_nano: field 8, wire type 1 (64-bit fixed) — placeholder
    w.uint32(TAG_END_TIME).fixed64({ low: 0, high: 0 });

    const buf = w.finish();
    this._fixedBuf = buf;
    this._fixedLen = buf.length;
    this._ended = false;
    this._hasParent = hasParent;

    // endTime is always the last TIME_SIZE bytes
    this._endTimeOffset = buf.length - TIME_SIZE;
    this._baseLen = buf.length - TIME_SIZE;

    // Attributes stored as a plain object — deferred serialization only at export
    this._attributes = null;
    if (initialAttributes) {
      this._attributes = { ...initialAttributes };
    }

    // Dropped counts — only serialized at export when non-zero
    this._droppedAttributesCount = 0;
    this._droppedEventsCount = 0;
    this._droppedLinksCount = 0;
  }

  // ---------- getters (decode from _fixedBuf on demand) ----------
  // Same buffer layout as ProtoSpan — Writer produces identical bytes.

  get traceId()      { return bytesToHex(this._fixedBuf, 2, 16); }
  get spanId()       { return bytesToHex(this._fixedBuf, 20, 8); }
  get parentSpanId() {
    return this._hasParent ? bytesToHex(this._fixedBuf, 30, 8) : '';
  }
  get name() {
    const nameStart = ID_TRACE_SIZE + ID_SPAN_SIZE + (this._hasParent ? ID_PARENT_SIZE : 0);
    let pos = nameStart + 1;
    let len = 0, shift = 0, b;
    do { b = this._fixedBuf[pos++]; len |= (b & 0x7f) << shift; shift += 7; } while (b >= 0x80);
    return this._fixedBuf.toString('utf8', pos, pos + len);
  }
  get startTime() {
    const off = this._endTimeOffset - TIME_SIZE;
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

  get attributes() {
    return this._attributes ?? {};
  }

  get droppedAttributesCount() { return this._droppedAttributesCount; }
  get droppedEventsCount()     { return this._droppedEventsCount; }
  get droppedLinksCount()      { return this._droppedLinksCount; }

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

  /** End the span — direct buffer write (Writer is append-only). */
  end(endTime) {
    const bits = hrTimeToLongBits(endTime);
    const off = this._endTimeOffset;
    this._fixedBuf.writeUInt32LE(bits.low, off + 1);
    this._fixedBuf.writeUInt32LE(bits.high, off + 5);
    this._ended = true;
  }

  updateName(newName) {
    // Rebuild via Writer — extract IDs and times from existing buffer
    const w = Writer.create();
    w.uint32(TAG_TRACE_ID).bytes(this._fixedBuf.subarray(2, 18));
    w.uint32(TAG_SPAN_ID).bytes(this._fixedBuf.subarray(20, 28));
    if (this._hasParent) {
      w.uint32(TAG_PARENT_SPAN_ID).bytes(this._fixedBuf.subarray(30, 38));
    }
    w.uint32(TAG_NAME).string(newName);
    // Re-encode startTime from existing buffer
    const sOff = this._endTimeOffset - TIME_SIZE;
    w.uint32(TAG_START_TIME).fixed64({
      low:  this._fixedBuf.readUInt32LE(sOff + 1),
      high: this._fixedBuf.readUInt32LE(sOff + 5),
    });
    // Re-encode endTime (preserve value if ended, zeros if not)
    const eOff = this._endTimeOffset;
    w.uint32(TAG_END_TIME).fixed64({
      low:  this._fixedBuf.readUInt32LE(eOff + 1),
      high: this._fixedBuf.readUInt32LE(eOff + 5),
    });

    const buf = w.finish();
    this._fixedBuf = buf;
    this._fixedLen = buf.length;
    this._endTimeOffset = buf.length - TIME_SIZE;
    this._baseLen = buf.length - TIME_SIZE;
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

  /** Pre-serialized base fields + encode attributes via Writer. */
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
    // Encode attributes and dropped counts using a fresh Writer
    const w = Writer.create();
    if (hasAttrs) {
      for (let i = 0; i < keys.length; i++) {
        writeAttribute(w, keys[i], this._attributes[keys[i]]);
      }
    }
    if (dc1) w.uint32(TAG_DROPPED_ATTRIBUTES_COUNT).uint32(dc1);
    if (dc2) w.uint32(TAG_DROPPED_EVENTS_COUNT).uint32(dc2);
    if (dc3) w.uint32(TAG_DROPPED_LINKS_COUNT).uint32(dc3);
    return Buffer.concat([
      this._fixedBuf.subarray(0, baseLen),
      w.finish(),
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

module.exports = WriterSpan;
