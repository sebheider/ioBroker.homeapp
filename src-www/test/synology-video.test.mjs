import { test } from 'node:test';
import assert from 'node:assert/strict';
import { VideoRecords, videoMessage } from '../src/lib/synologyVideo.ts';

test('video records survive arbitrary HTTP chunk boundaries and retain message metadata', () => {
  const header = Buffer.from('mediaType=1&key=1');
  const message = Buffer.alloc(4 + header.length + 3);
  message.writeUInt32BE(header.length + 4);
  header.copy(message, 4);
  message.set([1, 2, 3], 4 + header.length);
  const wire = Buffer.alloc(4 + message.length);
  wire.writeUInt32BE(message.length);
  message.copy(wire, 4);
  const records = new VideoRecords();
  const received = [];
  for (const byte of wire) records.push(Uint8Array.of(byte), (record) => received.push(videoMessage(record)));
  assert.equal(received.length, 1);
  assert.equal(received[0].fields.get('mediaType'), '1');
  assert.deepEqual([...received[0].body], [1, 2, 3]);
});

test('video records and headers reject invalid lengths', () => {
  assert.throws(() => new VideoRecords().push(Uint8Array.of(255, 255, 255, 255), () => {}));
  assert.throws(() => videoMessage(Uint8Array.of(0, 0, 0, 9)));
});
