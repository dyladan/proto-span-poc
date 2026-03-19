'use strict';

const {
  writer,
  hexToBytes,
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
  nanosToString,
  writeAttributes,
} = require('./span-helpers');

/**
 * RegularSpan — baseline for comparison.
 *
 * Stores all data as plain JS values. Serialization happens entirely
 * at export time using the shared Writer instance (reset between uses).
 */
class RegularSpan {
  constructor(traceId, spanId, parentSpanId, name, startTime, initialAttributes) {
    this._traceId = traceId;
    this._spanId = spanId;
    this._parentSpanId = parentSpanId;
    this._name = name;
    this._startTime = startTime;
    this._startTimeBits = hrTimeToLongBits(startTime);
    this._endTime = null;
    this._endTimeBits = null;
    this._attributes = null;
    if (initialAttributes) {
      this._attributes = new Map(Object.entries(initialAttributes));
    }
    this._droppedAttributesCount = 0;
    this._droppedEventsCount = 0;
    this._droppedLinksCount = 0;
  }

  get traceId()      { return this._traceId; }
  get spanId()       { return this._spanId; }
  get parentSpanId() { return this._parentSpanId; }
  get name()         { return this._name; }
  get startTime()    { return this._startTime; }
  get endTime()      { return this._endTime; }
  get attributes()   { return this._attributes ? Object.fromEntries(this._attributes) : {}; }

  get droppedAttributesCount() { return this._droppedAttributesCount; }
  get droppedEventsCount()     { return this._droppedEventsCount; }
  get droppedLinksCount()      { return this._droppedLinksCount; }

  get duration() {
    if (!this._endTimeBits) return null;
    const startNs = BigInt(this._startTimeBits.high >>> 0) * 0x100000000n + BigInt(this._startTimeBits.low >>> 0);
    const endNs   = BigInt(this._endTimeBits.high >>> 0) * 0x100000000n + BigInt(this._endTimeBits.low >>> 0);
    return endNs - startNs;
  }

  updateName(newName) { this._name = newName; }

  setAttribute(key, value) {
    if (!this._attributes) this._attributes = new Map();
    this._attributes.set(key, value);
  }

  setDroppedAttributesCount(n) { this._droppedAttributesCount = n; }
  setDroppedEventsCount(n)     { this._droppedEventsCount = n; }
  setDroppedLinksCount(n)      { this._droppedLinksCount = n; }

  end(endTime) {
    this._endTimeBits = hrTimeToLongBits(endTime);
    this._endTime = endTime;
  }

  toProtobuf() {
    writer.reset();
    writer.uint32(TAG_TRACE_ID).bytes(hexToBytes(this._traceId));
    writer.uint32(TAG_SPAN_ID).bytes(hexToBytes(this._spanId));
    if (this._parentSpanId) {
      writer.uint32(TAG_PARENT_SPAN_ID).bytes(hexToBytes(this._parentSpanId));
    }
    writer.uint32(TAG_NAME).string(this._name);
    writer.uint32(TAG_START_TIME).fixed64(this._startTimeBits);
    if (this._endTimeBits) {
      writer.uint32(TAG_END_TIME).fixed64(this._endTimeBits);
    }
    writeAttributes(writer, this._attributes);
    if (this._droppedAttributesCount) writer.uint32(TAG_DROPPED_ATTRIBUTES_COUNT).uint32(this._droppedAttributesCount);
    if (this._droppedEventsCount)     writer.uint32(TAG_DROPPED_EVENTS_COUNT).uint32(this._droppedEventsCount);
    if (this._droppedLinksCount)      writer.uint32(TAG_DROPPED_LINKS_COUNT).uint32(this._droppedLinksCount);
    return writer.finish();
  }

  /** Export as OTLP/JSON — hex strings are already available. */
  toJSON() {
    const obj = {
      traceId: this._traceId,
      spanId: this._spanId,
      parentSpanId: this._parentSpanId,
      name: this._name,
    };
    if (this._startTimeBits) {
      obj.startTimeUnixNano = nanosToString(
        BigInt(this._startTimeBits.high >>> 0) * 0x100000000n + BigInt(this._startTimeBits.low >>> 0)
      );
    }
    if (this._endTimeBits) {
      obj.endTimeUnixNano = nanosToString(
        BigInt(this._endTimeBits.high >>> 0) * 0x100000000n + BigInt(this._endTimeBits.low >>> 0)
      );
    }
    if (this._attributes && this._attributes.size > 0) {
      obj.attributes = Object.fromEntries(this._attributes);
    }
    if (this._droppedAttributesCount) obj.droppedAttributesCount = this._droppedAttributesCount;
    if (this._droppedEventsCount)     obj.droppedEventsCount = this._droppedEventsCount;
    if (this._droppedLinksCount)      obj.droppedLinksCount = this._droppedLinksCount;
    return JSON.stringify(obj);
  }
}

module.exports = RegularSpan;
