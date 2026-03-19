'use strict';

const ProtoSpan   = require('./proto-span');
const WriterSpan  = require('./writer-span');
const RegularSpan = require('./regular-span');
const { generateHexId } = require('./span-helpers');

// ============================================================
// Helpers
// ============================================================

function bench(label, fn, iterations) {
  for (let i = 0; i < 1000; i++) fn(); // warmup
  const start = process.hrtime.bigint();
  for (let i = 0; i < iterations; i++) fn();
  const ns = Number(process.hrtime.bigint() - start);
  const ms = ns / 1e6;
  console.log(`  ${label}: ${ms.toFixed(2)} ms  (${((iterations / ms) * 1000).toFixed(0)} ops/s)`);
  return ms;
}

// ============================================================
// Main
// ============================================================

const N = 200_000;
const traceId      = generateHexId(16);
const spanId       = generateHexId(8);
const parentSpanId = generateHexId(8);
const spanName     = 'HTTP GET /api/users';
const startTime    = [Math.floor(Date.now() / 1000), 123456789]; // HrTime
const endTime      = [startTime[0], startTime[1] + 5_000_000];   // +5ms

console.log('╔══════════════════════════════════════════════════╗');
console.log('║   protobufjs/minimal Buffer Span — POC          ║');
console.log('╚══════════════════════════════════════════════════╝\n');

// ---- correctness -------------------------------------------

console.log('── Correctness ──────────────────────────────────');
const ps = new ProtoSpan(traceId, spanId, parentSpanId, spanName, startTime);
const rs = new RegularSpan(traceId, spanId, parentSpanId, spanName, startTime);
const wsp = new WriterSpan(traceId, spanId, parentSpanId, spanName, startTime);

console.log(`  traceId      ok: ${ps.traceId === traceId && wsp.traceId === traceId}`);
console.log(`  spanId       ok: ${ps.spanId === spanId && wsp.spanId === spanId}`);
console.log(`  parentSpanId ok: ${ps.parentSpanId === parentSpanId && wsp.parentSpanId === parentSpanId}`);
console.log(`  name         ok: ${ps.name === spanName && wsp.name === spanName}`);

ps.updateName('HTTP POST /api/users');
wsp.updateName('HTTP POST /api/users');
console.log(`  updateName   ok: ${ps.name === 'HTTP POST /api/users' && wsp.name === 'HTTP POST /api/users'}`);
ps.updateName(spanName);
wsp.updateName(spanName);

// Attributes
ps.setAttribute('http.method', 'GET');
ps.setAttribute('http.status_code', 200);
ps.setAttribute('http.route', '/api/users');
ps.setAttribute('net.peer.port', 8080);
ps.setAttribute('success', true);
rs.setAttribute('http.method', 'GET');
rs.setAttribute('http.status_code', 200);
rs.setAttribute('http.route', '/api/users');
rs.setAttribute('net.peer.port', 8080);
rs.setAttribute('success', true);
wsp.setAttribute('http.method', 'GET');
wsp.setAttribute('http.status_code', 200);
wsp.setAttribute('http.route', '/api/users');
wsp.setAttribute('net.peer.port', 8080);
wsp.setAttribute('success', true);
console.log(`  attributes   ok: ${JSON.stringify(ps.attributes) === JSON.stringify(rs.attributes) && JSON.stringify(wsp.attributes) === JSON.stringify(rs.attributes)}`);

// Dropped counts
ps.setDroppedAttributesCount(3);
ps.setDroppedEventsCount(1);
ps.setDroppedLinksCount(2);
rs.setDroppedAttributesCount(3);
rs.setDroppedEventsCount(1);
rs.setDroppedLinksCount(2);
wsp.setDroppedAttributesCount(3);
wsp.setDroppedEventsCount(1);
wsp.setDroppedLinksCount(2);
console.log(`  droppedCounts ok: ${ps.droppedAttributesCount === 3 && ps.droppedEventsCount === 1 && ps.droppedLinksCount === 2 && wsp.droppedAttributesCount === 3 && wsp.droppedEventsCount === 1 && wsp.droppedLinksCount === 2}`);

// End the spans
ps.end(endTime);
rs.end(endTime);
wsp.end(endTime);

const pProto = ps.toProtobuf();
const rProto = rs.toProtobuf();
const wProto = wsp.toProtobuf();
console.log(`  proto match  ok: ${Buffer.from(pProto).equals(Buffer.from(rProto)) && Buffer.from(wProto).equals(Buffer.from(rProto))}`);
console.log(`  proto hex:   ${Buffer.from(pProto).toString('hex')}`);
console.log(`  startTime    ok: ${ps.startTime[0] === startTime[0] && ps.startTime[1] === startTime[1] && wsp.startTime[0] === startTime[0] && wsp.startTime[1] === startTime[1]}`);
console.log(`  endTime      ok: ${ps.endTime[0] === endTime[0] && ps.endTime[1] === endTime[1] && wsp.endTime[0] === endTime[0] && wsp.endTime[1] === endTime[1]}`);
console.log(`  duration     ok: ${ps.duration === rs.duration && wsp.duration === rs.duration}  (${ps.duration} ns = ${Number(ps.duration) / 1e6} ms)`);
console.log(`  json match   ok: ${ps.toJSON() === rs.toJSON() && wsp.toJSON() === rs.toJSON()}`);

// Root span
const psRoot = new ProtoSpan(traceId, spanId, '', spanName, startTime);
const rsRoot = new RegularSpan(traceId, spanId, '', spanName, startTime);
const wspRoot = new WriterSpan(traceId, spanId, '', spanName, startTime);
psRoot.end(endTime);
rsRoot.end(endTime);
wspRoot.end(endTime);
console.log(`  root parentId  ok: ${psRoot.parentSpanId === '' && wspRoot.parentSpanId === ''}`);
console.log(`  root name      ok: ${psRoot.name === spanName && wspRoot.name === spanName}`);
console.log(`  root proto match: ${Buffer.from(psRoot.toProtobuf()).equals(Buffer.from(rsRoot.toProtobuf())) && Buffer.from(wspRoot.toProtobuf()).equals(Buffer.from(rsRoot.toProtobuf()))}`);
console.log(`  root saves ${pProto.length - psRoot.toProtobuf().length} bytes vs child span`);

// Initial attributes test
const INIT_ATTRS = { 'http.method': 'GET', 'http.status_code': 200, 'http.route': '/api/users' };
const psInit = new ProtoSpan(traceId, spanId, parentSpanId, spanName, startTime, INIT_ATTRS);
const wspInit = new WriterSpan(traceId, spanId, parentSpanId, spanName, startTime, INIT_ATTRS);
psInit.setAttribute('net.peer.port', 8080);
psInit.setAttribute('success', true);
wspInit.setAttribute('net.peer.port', 8080);
wspInit.setAttribute('success', true);
psInit.setDroppedAttributesCount(3);
psInit.setDroppedEventsCount(1);
psInit.setDroppedLinksCount(2);
wspInit.setDroppedAttributesCount(3);
wspInit.setDroppedEventsCount(1);
wspInit.setDroppedLinksCount(2);
psInit.end(endTime);
wspInit.end(endTime);
console.log(`  init attrs   ok: ${JSON.stringify(psInit.attributes) === JSON.stringify(rs.attributes) && JSON.stringify(wspInit.attributes) === JSON.stringify(rs.attributes)}`);
console.log(`  init proto   ok: ${Buffer.from(wspInit.toProtobuf()).equals(Buffer.from(psInit.toProtobuf()))}`);
console.log(`  init json    ok: ${psInit.toJSON() === rs.toJSON() && wspInit.toJSON() === rs.toJSON()}`);

console.log();

// ---- benchmarks --------------------------------------------

console.log(`── Benchmark (${N.toLocaleString()} iterations) ────────────\n`);

const BENCH_INIT_ATTRS = { 'http.method': 'GET', 'http.status_code': 200, 'http.route': '/api/users', 'net.peer.port': 8080, 'success': true };

console.log('1) Create + end + 5 init attrs (all upfront):');
const cBuf = bench('ProtoSpan  ', () => {
  const s = new ProtoSpan(traceId, spanId, parentSpanId, spanName, startTime, BENCH_INIT_ATTRS);
  s.end(endTime);
}, N);
const cWri = bench('WriterSpan ', () => {
  const s = new WriterSpan(traceId, spanId, parentSpanId, spanName, startTime, BENCH_INIT_ATTRS);
  s.end(endTime);
}, N);
const cReg = bench('RegularSpan', () => {
  const s = new RegularSpan(traceId, spanId, parentSpanId, spanName, startTime, BENCH_INIT_ATTRS);
  s.end(endTime);
}, N);
console.log(`  Proto  vs Regular: ${(cReg / cBuf).toFixed(2)}x`);
console.log(`  Writer vs Regular: ${(cReg / cWri).toFixed(2)}x  (> 1 = faster)\n`);

console.log('2) Create + end + 5 setAttribute + export protobuf (full lifecycle):');
const saBuf = bench('ProtoSpan  ', () => {
  const s = new ProtoSpan(traceId, spanId, parentSpanId, spanName, startTime);
  s.setAttribute('http.method', 'GET');
  s.setAttribute('http.status_code', 200);
  s.setAttribute('http.route', '/api/users');
  s.setAttribute('net.peer.port', 8080);
  s.setAttribute('success', true);
  s.end(endTime);
  s.toProtobuf();
}, N);
const saWri = bench('WriterSpan ', () => {
  const s = new WriterSpan(traceId, spanId, parentSpanId, spanName, startTime);
  s.setAttribute('http.method', 'GET');
  s.setAttribute('http.status_code', 200);
  s.setAttribute('http.route', '/api/users');
  s.setAttribute('net.peer.port', 8080);
  s.setAttribute('success', true);
  s.end(endTime);
  s.toProtobuf();
}, N);
const saReg = bench('RegularSpan', () => {
  const s = new RegularSpan(traceId, spanId, parentSpanId, spanName, startTime);
  s.setAttribute('http.method', 'GET');
  s.setAttribute('http.status_code', 200);
  s.setAttribute('http.route', '/api/users');
  s.setAttribute('net.peer.port', 8080);
  s.setAttribute('success', true);
  s.end(endTime);
  s.toProtobuf();
}, N);
console.log(`  Proto  vs Regular: ${(saReg / saBuf).toFixed(2)}x`);
console.log(`  Writer vs Regular: ${(saReg / saWri).toFixed(2)}x  (> 1 = faster)\n`);

console.log('3) Create + end + 5 init attrs + export protobuf (full lifecycle):');
const eBuf = bench('ProtoSpan  ', () => {
  const s = new ProtoSpan(traceId, spanId, parentSpanId, spanName, startTime, BENCH_INIT_ATTRS);
  s.end(endTime);
  s.toProtobuf();
}, N);
const eWri = bench('WriterSpan ', () => {
  const s = new WriterSpan(traceId, spanId, parentSpanId, spanName, startTime, BENCH_INIT_ATTRS);
  s.end(endTime);
  s.toProtobuf();
}, N);
const eReg = bench('RegularSpan', () => {
  const s = new RegularSpan(traceId, spanId, parentSpanId, spanName, startTime, BENCH_INIT_ATTRS);
  s.end(endTime);
  s.toProtobuf();
}, N);
console.log(`  Proto  vs Regular: ${(eReg / eBuf).toFixed(2)}x`);
console.log(`  Writer vs Regular: ${(eReg / eWri).toFixed(2)}x  (> 1 = faster)\n`);

console.log('4) Create + end + 5 init attrs + export JSON (full lifecycle):');
const jBuf = bench('ProtoSpan  ', () => {
  const s = new ProtoSpan(traceId, spanId, parentSpanId, spanName, startTime, BENCH_INIT_ATTRS);
  s.end(endTime);
  s.toJSON();
}, N);
const jWri = bench('WriterSpan ', () => {
  const s = new WriterSpan(traceId, spanId, parentSpanId, spanName, startTime, BENCH_INIT_ATTRS);
  s.end(endTime);
  s.toJSON();
}, N);
const jReg = bench('RegularSpan', () => {
  const s = new RegularSpan(traceId, spanId, parentSpanId, spanName, startTime, BENCH_INIT_ATTRS);
  s.end(endTime);
  s.toJSON();
}, N);
console.log(`  Proto  vs Regular: ${(jReg / jBuf).toFixed(2)}x`);
console.log(`  Writer vs Regular: ${(jReg / jWri).toFixed(2)}x  (> 1 = faster)\n`);

console.log('5) Read accessors (traceId + spanId + name + startTime + duration):');
const rBuf = bench('ProtoSpan  ', () => {
  ps.traceId; ps.spanId; ps.name; ps.startTime; ps.duration;
}, N);
const rWri = bench('WriterSpan ', () => {
  wsp.traceId; wsp.spanId; wsp.name; wsp.startTime; wsp.duration;
}, N);
const rReg = bench('RegularSpan', () => {
  rs.traceId; rs.spanId; rs.name; rs.startTime; rs.duration;
}, N);
console.log(`  Proto  vs Regular: ${(rReg / rBuf).toFixed(2)}x`);
console.log(`  Writer vs Regular: ${(rReg / rWri).toFixed(2)}x  (< 1 expected — parsing overhead)\n`);

// ---- memory ------------------------------------------------

console.log('── Memory (100k spans) ──────────────────────────');
{
  if (global.gc) global.gc();
  const before = process.memoryUsage().heapUsed;
  const arr = [];
  for (let i = 0; i < 100_000; i++) {
    const s = new ProtoSpan(generateHexId(16), generateHexId(8), generateHexId(8), spanName, startTime, BENCH_INIT_ATTRS);
    s.end(endTime);
    arr.push(s);
  }
  if (global.gc) global.gc();
  const after = process.memoryUsage().heapUsed;
  const bytes = (after - before) / 100_000;
  console.log(`  ProtoSpan:   ~${((after - before) / 1024 / 1024).toFixed(1)} MB  (${bytes.toFixed(0)} bytes/span)`);
  arr.length = 0;
}
{
  if (global.gc) global.gc();
  const before = process.memoryUsage().heapUsed;
  const arr = [];
  for (let i = 0; i < 100_000; i++) {
    const s = new WriterSpan(generateHexId(16), generateHexId(8), generateHexId(8), spanName, startTime, BENCH_INIT_ATTRS);
    s.end(endTime);
    arr.push(s);
  }
  if (global.gc) global.gc();
  const after = process.memoryUsage().heapUsed;
  const bytes = (after - before) / 100_000;
  console.log(`  WriterSpan:  ~${((after - before) / 1024 / 1024).toFixed(1)} MB  (${bytes.toFixed(0)} bytes/span)`);
  arr.length = 0;
}
{
  if (global.gc) global.gc();
  const before = process.memoryUsage().heapUsed;
  const arr = [];
  for (let i = 0; i < 100_000; i++) {
    const s = new RegularSpan(generateHexId(16), generateHexId(8), generateHexId(8), spanName, startTime, BENCH_INIT_ATTRS);
    s.end(endTime);
    arr.push(s);
  }
  if (global.gc) global.gc();
  const after = process.memoryUsage().heapUsed;
  const bytes = (after - before) / 100_000;
  console.log(`  RegularSpan: ~${((after - before) / 1024 / 1024).toFixed(1)} MB  (${bytes.toFixed(0)} bytes/span)`);
  arr.length = 0;
}

console.log('\n(Run with --expose-gc for accurate memory numbers)');
