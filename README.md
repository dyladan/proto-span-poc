# Buffer-Backed Span POC — Findings

## Motivation

The OpenTelemetry JS SDK currently stores span data as plain JavaScript objects (strings, arrays, Maps) and serializes them into protobuf at export time using `protobufjs`. This means every span pays the cost of serialization during export — a hot path that dominates batch processing latency.

This POC explores an alternative: **store span data in protobuf wire format from the start**, so that export becomes a near-zero-cost buffer copy instead of a full serialization pass.

## Approach

Three span implementations are compared, all producing **byte-identical** protobuf output for the same inputs:

| Implementation | Strategy | File |
|---|---|---|
| **ProtoSpan** | Direct buffer manipulation — writes proto bytes by hand, **zero external dependencies** | `proto-span.js` |
| **WriterSpan** | Same pre-serialized strategy, but using protobufjs `Writer` API | `writer-span.js` |
| **RegularSpan** | Baseline — plain JS objects, serialized at export via shared `Writer` | `regular-span.js` |

Shared constants, hex utilities, and encoding helpers live in `span-helpers.js`. The benchmark/test runner is `span-bench.js`.

### Proto fields implemented

From `opentelemetry-proto/opentelemetry/proto/trace/v1/trace.proto`:

| Field | Number | Wire type | Encoding |
|---|---|---|---|
| `trace_id` | 1 | length-delimited | 16 bytes |
| `span_id` | 2 | length-delimited | 8 bytes |
| `parent_span_id` | 4 | length-delimited | 8 bytes (omitted for root spans) |
| `name` | 5 | length-delimited | UTF-8 string |
| `start_time_unix_nano` | 7 | 64-bit fixed | HrTime → nanoseconds |
| `end_time_unix_nano` | 8 | 64-bit fixed | HrTime → nanoseconds |
| `attributes` | 9 | length-delimited (repeated) | KeyValue messages |
| `dropped_attributes_count` | 10 | varint | uint32 |
| `dropped_events_count` | 12 | varint | uint32 |
| `dropped_links_count` | 14 | varint | uint32 |

### Key design decisions

- **IDs, name, and timestamps** are written into a single contiguous `Buffer` at construction time. `end()` is two `writeUInt32LE` calls into a known offset.
- **Attributes** are stored as a plain JS object (`{}`) and serialized only at export time. This avoids the overhead of encoding attributes that may be overwritten, and keeps `setAttribute()` as cheap as a property assignment.
- **Dropped counts** (`dropped_attributes_count`, `dropped_events_count`, `dropped_links_count`) are stored as plain integer fields and serialized at export only when non-zero.
- **Root spans** omit the `parent_span_id` field entirely, saving 10 bytes per span (tag + length prefix + 8 bytes).
- **`toProtobuf()`** returns a `Buffer` / `Uint8Array` containing the complete `Span` message, ready to embed in a parent message via `writer.uint32(tag).bytes(span.toProtobuf())`.
- **ProtoSpan has no dependency on `protobufjs`** — it uses only Node.js `Buffer` APIs for all encoding. The proto wire format is simple enough to write by hand (varints, fixed-width integers, length-delimited fields). `protobufjs/minimal` (~6 KB minified) is only needed by WriterSpan and RegularSpan for comparison. It is CJS-only (no ESM distribution).

## Benchmark results

Node.js v20.11.0, macOS, 200,000 iterations per test. Run with:

```bash
node --expose-gc span-bench.js
```

### 1) Create + end + 5 initial attributes (no export)

Measures construction cost only — no serialization.

| | Time | Ops/s | vs Regular |
|---|---|---|---|
| ProtoSpan | 69 ms | 2.91M | 0.92x |
| WriterSpan | 119 ms | 1.68M | 0.53x |
| RegularSpan | 63 ms | 3.16M | — |

ProtoSpan is roughly tied with RegularSpan for creation. WriterSpan is ~2x slower due to per-instance Writer allocation, linked-list ops, and `finish()` copy.

### 2) Full protobuf lifecycle — setAttribute (not upfront)

Create → 5× `setAttribute()` → end → `toProtobuf()`.

| | Time | Ops/s | vs Regular |
|---|---|---|---|
| **ProtoSpan** | **243 ms** | **824K** | **1.52x faster** |
| WriterSpan | 335 ms | 598K | 1.10x faster |
| RegularSpan | 368 ms | 543K | — |

### 3) Full protobuf lifecycle — initial attributes (upfront)

Create with 5 attrs in constructor → end → `toProtobuf()`.

| | Time | Ops/s | vs Regular |
|---|---|---|---|
| **ProtoSpan** | **232 ms** | **862K** | **1.69x faster** |
| WriterSpan | 303 ms | 661K | 1.30x faster |
| RegularSpan | 392 ms | 510K | — |

This is the most representative benchmark — attributes are often known at span creation (from instrumentation). ProtoSpan's export is nearly free (subarray + concat), while RegularSpan must serialize everything from scratch.

### 4) Full JSON lifecycle

Create with 5 attrs → end → `toJSON()`.

| | Time | Ops/s | vs Regular |
|---|---|---|---|
| ProtoSpan | 281 ms | 713K | 1.06x |
| WriterSpan | 340 ms | 588K | 0.88x |
| RegularSpan | 298 ms | 671K | — |

JSON export is roughly neutral — ProtoSpan must decode IDs from buffers back to hex, which offsets the savings. RegularSpan already has the strings ready.

### 5) Read accessors

Reading `traceId`, `spanId`, `name`, `startTime`, `duration` from an existing span.

| | Time | Ops/s | vs Regular |
|---|---|---|---|
| ProtoSpan | 45 ms | 4.4M | 0.03x |
| WriterSpan | 46 ms | 4.4M | 0.03x |
| RegularSpan | 1.3 ms | 152M | — |

Buffer-backed spans pay a decode cost on every accessor read (hex conversion, varint parsing). This is expected and acceptable — accessors are rarely called in production (mostly for debug logging or span processors that inspect specific fields).

### Memory (100k live spans)

| | Heap | Per span |
|---|---|---|
| **ProtoSpan** | **26 MB** | **273 bytes** |
| **WriterSpan** | **26 MB** | **275 bytes** |
| RegularSpan | 100 MB | 1,049 bytes |

Buffer-backed spans use **~4x less memory**. Each ProtoSpan is a single JS object + one `Buffer` + one small attributes object, vs RegularSpan's multiple string allocations, HrTime arrays, LongBits objects, and Map.

## Architecture

```
span-helpers.js          Shared constants, hex/varint/attribute encoding
├── proto-span.js        ProtoSpan  (direct buffer writes, no protobufjs dependency)
├── writer-span.js       WriterSpan (protobufjs Writer API)
├── regular-span.js      RegularSpan (plain JS objects baseline)
└── span-bench.js        Correctness tests + benchmarks
```

### ProtoSpan buffer layout

```
┌─────────────────────────────────────────── _fixedBuf ───────────────────────────────────────────┐
│ tag(0a) len(10) [trace_id 16B] │ tag(12) len(08) [span_id 8B] │ tag(22) len(08) [parent 8B]  │
│ tag(2a) varint(name_len) [name bytes...]                                                       │
│ tag(39) [start_time 8B LE]     │ tag(41) [end_time 8B LE]                                     │
└────────────────────────────────────────────────────────────────────────────────────────────────┘

Attributes: plain JS object, serialized at export via direct buffer writes
Dropped counts: plain JS integers, serialized as varint fields at export when non-zero
```

## Key takeaways

1. **Proto export is 1.5–1.7x faster** when span data is pre-serialized. The win comes from avoiding redundant work: IDs and timestamps are written once and reused as-is.

2. **Memory usage drops 4x** because a single `Buffer` replaces multiple JS string/array/object allocations per span.

3. **JSON export is roughly neutral** — decoding buffer data back to strings offsets the structural advantage. A production implementation could cache hex strings on first access if JSON export matters.

4. **Accessor overhead is real but acceptable** — reading `traceId` from a buffer is ~30x slower than reading a stored string, but still completes in ~230ns per call. In practice, most spans are created, ended, and exported without reading fields back.

5. **Direct buffer manipulation (ProtoSpan) beats the Writer API (WriterSpan)** by ~20-30% on export benchmarks, with identical memory usage. The Writer's linked-list allocation and `finish()` copy are measurable overhead.

6. **ProtoSpan needs no external dependencies** — all encoding is done with Node.js `Buffer` APIs. `protobufjs/minimal` is only used by WriterSpan and RegularSpan.

## Running

```bash
# Full run with accurate memory numbers
node --expose-gc span-bench.js

# Quick run (memory numbers will be approximate)
node span-bench.js
```

## What's not covered

This POC focuses on the span message itself. A production implementation would also need:

- **SpanKind**, **Status**, **Events**, **Links** fields
- **Resource** and **InstrumentationScope** in the parent messages
- **Array and map attribute values** (only string, int, double, bool are implemented)
- **Span limits** (max attributes, max attribute value length, etc.)
- **Thread safety** considerations for the shared Writer in RegularSpan
- **ESM compatibility** (protobufjs/minimal used by WriterSpan/RegularSpan is CJS-only; ProtoSpan has no such constraint)
- **Browser support** (`Buffer` → `Uint8Array` with TextEncoder for string encoding)
