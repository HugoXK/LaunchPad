// Voice attachments of the management assistant (#56, section 3.3): what a recording's own bytes say about it, how
// its transcript is asked for and kept, what a message binds, and that the model never receives audio itself. The
// containers here are the structurally minimal ones a real recorder writes — an EBML walk for WebM, pages for Ogg,
// a movie header for MP4, frames for MP3, chunks for WAV — built byte by byte, so the parsers answer for the bytes
// a player would trust, never for a guess.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { existsSync, readdirSync } from 'node:fs';
import { managementFixture, settled } from '../../../fixtures/management-fixture.mjs';
import { managementResourcePath, sweepExpiredManagementResources } from '../../../../dist/management/resources.js';
import { audioDuration, audioDurationLimit, audioIsWhole, audioMimes, audioResourceBytes, detectedAudioMime, messageAudioLimit } from '../../../../dist/management/audio.js';
import { speechTranscriptionService, transcriptCharLimit } from '../../../../dist/management/transcription.js';

const MiB = 1024 * 1024;

// ── The five containers, each minimal but structurally whole ──────────────────────────────────────────────────
/** An EBML size vint for `n`: its own length's one-bits, then the number in the bits that remain. */
const sizeVint = n => {
  for (let length = 1; length <= 4; length++) {
    const room = 2 ** (7 * length) - 1;
    if (n <= room) {
      const out = Buffer.alloc(length);
      let value = n;
      for (let index = length - 1; index >= 0; index--) { out[index] = value & 0xff; value = Math.floor(value / 256); }
      out[0] = (0x80 >> (length - 1)) | (out[0] & 0xff);
      return out;
    }
  }
  throw new Error('size too large for the fixture');
};
/** An EBML data vint for `n`: the marker of its own length, then the number in the bits that remain. */
const dataVint = n => {
  for (let length = 1; length <= 4; length++) {
    const room = 2 ** (7 * length);
    if (n < room) {
      const out = Buffer.alloc(length);
      let value = n;
      for (let index = length - 1; index >= 0; index--) { out[index] = value & 0xff; value = Math.floor(value / 256); }
      out[0] = (0x80 >> (length - 1)) | (out[0] & (0xff >> length));
      return out;
    }
  }
  throw new Error('value too large for the fixture');
};
const element = (id, payload) => Buffer.concat([Buffer.from(id), sizeVint(payload.length), payload]);
/** One WebM cluster: the timecode element, then SimpleBlocks whose 16-bit times are relative to it. */
const cluster = (timecode, blockTimes) => element([0x1f, 0x43, 0xb6, 0x75],
  Buffer.concat([element([0xe7], (() => { const out = Buffer.alloc(Math.max(1, Math.ceil(Math.log2(timecode + 1) / 8) || 1)); out.writeUIntBE(timecode, 0, out.length); return out; })()),
    ...blockTimes.map(time => element([0xa3],
      Buffer.concat([dataVint(1), (() => { const out = Buffer.alloc(3); out.writeInt16BE(time, 0); return out; })()])))]));
/** A WebM the recorder a browser uses writes: the header, a segment of unknown size, an Info that carries the default
 * millisecond scale (and a duration only when the test asks for one), a track entry naming its type and codec, and
 * clusters of 20-millisecond blocks. */
const webmRecording = (clusters, { duration = null, codec = 'A_OPUS', docType = 'webm', trackType = 2 } = {}) => {
  const header = Buffer.concat([element([0x42, 0x86], Buffer.from([0x01])),
    element([0x42, 0xf7], Buffer.from([0x01])), element([0x42, 0xf2], Buffer.from([0x01])),
    element([0x42, 0xf3], Buffer.from([0x04])), element([0x42, 0x82], Buffer.from(docType, 'latin1')),
    element([0x42, 0x87], Buffer.from([0x02])), element([0x42, 0x85], Buffer.from([0x02]))]);
  return Buffer.concat([
    Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), sizeVint(header.length), header,
    Buffer.from([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]),
    element([0x15, 0x49, 0xa9, 0x66], Buffer.concat([
      element([0x2a, 0xd7, 0xb1], (() => { const out = Buffer.alloc(4); out.writeUInt32BE(1_000_000, 0); return out; })()),
      ...(duration !== null ? [element([0x44, 0x89], (() => { const out = Buffer.alloc(4); out.writeFloatBE(duration, 0); return out; })())] : []),
    ])),
    element([0x16, 0x54, 0xae, 0x6b], element([0xae], Buffer.concat([element([0xd7], dataVint(1)), element([0x83], Buffer.from([trackType])), element([0x86], Buffer.from(codec, 'latin1'))]))),
    ...clusters,
  ]);
};
/** The one-recorder-cluster form: `count` blocks of 20 ms from the cluster's own timecode. */
const webm = (seconds, options = {}) => webmRecording([cluster(0, Array.from({ length: Math.max(1, Math.round(seconds * 50)) }, (_, index) => index * 20))], options);

/** An Ogg page: its capture, the segment table, and the payload. */
const oggPage = (granule, payload, end = true) => {
  const header = Buffer.alloc(27);
  Buffer.from('OggS', 'latin1').copy(header, 0);
  header.writeUInt8(end ? 0x04 : 0x00, 5);
  header.writeBigUInt64LE(BigInt(granule), 6);
  header.writeUInt32LE(0, 14);
  header.writeUInt8(1, 26);
  return Buffer.concat([header, Buffer.from([payload.length]), payload]);
};
/** An Ogg of Opus: the ID header, the comment, and one data page whose granule says how long it is. */
const oggRecording = seconds => Buffer.concat([
  oggPage(0, Buffer.concat([Buffer.from('OpusHead', 'latin1'), Buffer.from([1]), Buffer.from([1]), Buffer.from([0x38, 0x01]), Buffer.from([0, 0, 0]), Buffer.from([0, 0])]), false),
  oggPage(0, Buffer.concat([Buffer.from('OpusTags', 'latin1'), Buffer.alloc(4)]), false),
  oggPage(Math.round(seconds * 48000), Buffer.from([0x00, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00])),
]);
/** A flac-in-Ogg page: same container, a codec this slice does not take. */
const oggFlac = Buffer.concat([
  oggPage(0, Buffer.concat([Buffer.from('\x7fFLAC', 'latin1'), Buffer.from([0x80, 0x00])]), false),
  oggPage(48000, Buffer.from('\x00\x02\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00', 'latin1')),
]);

/** An MP4 box: four bytes of size, the type, then the payload. */
const mp4Box = (type, payload) => { const out = Buffer.alloc(8); out.writeUInt32BE(8 + payload.length, 0); out.write(type, 4, 'latin1'); return Buffer.concat([out, payload]); };
/** An M4A: the file type box with an audio brand, and a movie box whose header carries its timescale and duration. */
const mp4Recording = (seconds, { brand = 'M4A ', sound = true } = {}) => {
  // The movie header's version 0 fields: creation, modification, then the timescale and the duration it counts by.
  const mvhd = Buffer.alloc(100);
  mvhd.writeUInt8(0, 0);
  mvhd.writeUInt32BE(1000, 12);
  mvhd.writeUInt32BE(Math.round(seconds * 1000), 16);
  const stsd = Buffer.alloc(64);
  const sample = Buffer.alloc(48);
  sample.write('mp4a', 0, 'latin1');
  sample.writeUInt16LE(1, 24); sample.writeUInt16LE(16, 28); sample.writeUInt16LE(16, 30);
  sample.set(Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0x40]), 32);
  stsd.writeUInt32BE(1, 0);
  sample.copy(stsd, 8);
  return Buffer.concat([
    mp4Box('ftyp', Buffer.concat([Buffer.from(brand, 'latin1'), Buffer.from([0, 0, 0, 0]), Buffer.from('isom', 'latin1')])),
    mp4Box('moov', Buffer.concat([mp4Box('mvhd', mvhd), ...(sound ? [mp4Box('trak', mp4Box('mdia', mp4Box('minf', mp4Box('stbl', mp4Box('stsd', stsd)))))] : [])])),
  ]);
};
/** A video MP4: a sound handler and a picture one, which this slice refuses. */
const mp4Video = Buffer.concat([mp4Box('ftyp', Buffer.concat([Buffer.from('isom', 'latin1'), Buffer.from([0, 0, 0, 0]), Buffer.from('isom', 'latin1')])),
  mp4Box('moov', Buffer.concat([mp4Box('mvhd', (() => { const out = Buffer.alloc(100); out.writeUInt32BE(1000, 12); out.writeUInt32BE(1000, 16); return out; })()),
    mp4Box('trak', Buffer.from('soun', 'latin1')), mp4Box('trak', Buffer.from('vide', 'latin1'))]))]);

/** One MP3 frame: the header a Layer III 64 kbps 44100 Hz file carries, and exactly the bytes that header says. */
const mp3Frame = () => Buffer.concat([Buffer.from([0xff, 0xfb, 0x50, 0x00]), Buffer.alloc(204)]);
/** An MP3 of `seconds`: the frames' own duration, closed by the tag a file may end with. */
const mp3Recording = (seconds, { tag = false } = {}) => {
  const frames = Math.max(1, Math.round(seconds * 44100 / 1152));
  const body = Buffer.concat(Array.from({ length: frames }, () => mp3Frame()));
  return Buffer.concat([body, ...(tag ? [Buffer.concat([Buffer.from('TAG', 'latin1'), Buffer.alloc(125)])] : [])]);
};
/** An MP3 that opens with the tag a file may carry, before its first frame: a ten-byte header whose size field says
 * the tag is empty. */
const mp3Tagged = () => Buffer.concat([Buffer.concat([Buffer.from('ID3', 'latin1'), Buffer.from([0x04, 0x00, 0x00]), Buffer.alloc(4)]), mp3Recording(2)]);

/** A WAV: the RIFF header announcing the whole file, a format chunk whose payload carries the byte rate where the
 * format itself puts it, and a data chunk of exactly the size it says. */
const wavRecording = seconds => {
  const byteRate = 8000;
  const data = Buffer.alloc(Math.round(seconds * byteRate));
  const format = Buffer.alloc(16);
  format.writeUInt16LE(1, 0); format.writeUInt16LE(1, 2);
  format.writeUInt32LE(8000, 4); format.writeUInt32LE(byteRate, 8);
  format.writeUInt16LE(1, 12); format.writeUInt16LE(8, 14);
  const payload = Buffer.concat([Buffer.from('WAVE', 'latin1'), Buffer.from('fmt ', 'latin1'),
    (() => { const size = Buffer.alloc(4); size.writeUInt32LE(16, 0); return size; })(), format,
    Buffer.from('data', 'latin1'), (() => { const size = Buffer.alloc(4); size.writeUInt32LE(data.length, 0); return size; })(), data]);
  return Buffer.concat([Buffer.from('RIFF', 'latin1'), (() => { const size = Buffer.alloc(4); size.writeUInt32LE(payload.length, 0); return size; })(), payload]);
};

/** A whole PNG of the size it says: the signature, one header chunk, and the end chunk with the CRC every file ends by. */
const pngImage = (width = 2, height = 2) => {
  const chunk = (type, payload, crc = Buffer.alloc(4)) => Buffer.concat([(() => { const size = Buffer.alloc(4); size.writeUInt32BE(payload.length, 0); return size; })(),
    Buffer.from(type, 'latin1'), payload, crc]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr.writeUInt8(8, 8); ihdr.writeUInt8(6, 9);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IEND', Buffer.alloc(0), Buffer.from([0xae, 0x42, 0x60, 0x82]))]);
};

// ── What the bytes say, what they are, and how long they are ─────────────────────────────────────────────────
test('the five formats are told by their own bytes, and a codec or brand this slice refuses is refused', () => {
  assert.equal(detectedAudioMime(webm(2)), 'audio/webm');
  assert.equal(detectedAudioMime(oggRecording(2)), 'audio/ogg');
  assert.equal(detectedAudioMime(mp4Recording(2)), 'audio/mp4');
  assert.equal(detectedAudioMime(mp3Recording(2)), 'audio/mpeg');
  assert.equal(detectedAudioMime(wavRecording(2)), 'audio/wav');
  // A WebM of a codec that is not Opus, an Ogg of FLAC, a video MP4, a text file and a PNG: none of them is a
  // recording this slice takes, whatever the request calls them.
  assert.equal(detectedAudioMime(webm(0.02, { codec: 'A_VORBIS' })), null);
  // A Matroska of the same shape is a different container, and a picture track is a refusal whatever else the
  // container carries; a document without a track for its sound is sound with nowhere to belong.
  assert.equal(detectedAudioMime(webm(0.02, { docType: 'matroska' })), null);
  assert.equal(detectedAudioMime(webm(0.02, { trackType: 1 })), null);
  assert.equal(detectedAudioMime(webmRecording([]).subarray(0, webmRecording([]).indexOf(Buffer.from([0x16, 0x54, 0xae, 0x6b])))), null);
  assert.equal(detectedAudioMime(oggFlac), null);
  assert.equal(detectedAudioMime(mp4Video), null);
  assert.equal(detectedAudioMime(Buffer.from('just words', 'utf8')), null);
  assert.equal(detectedAudioMime(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), null);
  assert.equal(audioMimes.size, 5);
});

test('a duration is read from the bytes the container itself carries, and never guessed', () => {
  // WebM: the scale the Info element carries is the default millisecond; the duration it states is counted in it,
  // and a streaming container that states none is measured by its clusters: the last block's time, plus one frame.
  assert.equal(audioDuration(webmRecording([cluster(0, [0, 980])], { duration: 2500 }), 'audio/webm'), 2.5);
  assert.equal(audioDuration(webm(2), 'audio/webm'), 2);
  // Ogg: the last page's granule at the rate Opus counts.
  assert.equal(Math.round(audioDuration(oggRecording(3), 'audio/ogg')), 3);
  // MP4: the movie header's own timescale and duration.
  assert.equal(audioDuration(mp4Recording(4.5), 'audio/mp4'), 4.5);
  // MP3: the frames each header says, tag or no tag.
  assert.equal(Math.round(audioDuration(mp3Recording(2), 'audio/mpeg')), 2);
  assert.equal(Math.round(audioDuration(mp3Tagged(), 'audio/mpeg')), 2);
  // WAV: the data chunk divided by the byte rate the format chunk announces.
  assert.equal(audioDuration(wavRecording(1), 'audio/wav'), 1);
});

test('a whole recording has the structure its format requires, and a cut one is not whole', () => {
  for (const [data, mime] of [[webm(2), 'audio/webm'], [oggRecording(2), 'audio/ogg'], [mp4Recording(2), 'audio/mp4'], [mp3Recording(2), 'audio/mpeg'], [wavRecording(1), 'audio/wav']]) {
    assert.equal(audioIsWhole(data, mime), true);
  }
  assert.equal(audioIsWhole(webm(2).subarray(0, webmRecording([]).length), 'audio/webm'), false);
  assert.equal(audioIsWhole(mp4Recording(2, { sound: false }), 'audio/mp4'), false);
  // An MP3 that stops between frames, with no closing tag, was cut.
  assert.equal(audioIsWhole(mp3Recording(2).subarray(0, 208 * 3 + 20), 'audio/mpeg'), false);
  assert.equal(audioResourceBytes, 25 * MiB);
  assert.equal(audioDurationLimit, 600);
  assert.equal(messageAudioLimit, 2);
  assert.equal(speechTranscriptionService({}), null);
  assert.equal(speechTranscriptionService({ BOT_SPEECH_TRANSCRIBE_URL: 'not a url' }), null);
  assert.equal(transcriptCharLimit, 32 * 1024);
});

// ── Upload, binding, reading, sweeping ───────────────────────────────────────────────────────────────────────
const conversation = async (client, scope = 'project:101') => (await client('/api/management/conversations', 'POST', { scope })).value.conversation.id;
const upload = async (f, client, id, data, { filename = 'note.webm', type = 'audio/webm' } = {}) => {
  const response = await fetch(`${f.h.admin}/api/management/conversations/${id}/resources?filename=${encodeURIComponent(filename)}`, {
    method: 'POST', headers: { 'Content-Type': type, Cookie: client.cookie(), 'X-CSRF-Token': client.csrf() }, body: data });
  return { status: response.status, value: await response.json().catch(() => null), headers: response.headers };
};
const read = async (f, client, resource) => {
  const response = await fetch(`${f.h.admin}/api/management/resources/${resource}`, { headers: { Cookie: client.cookie() } });
  return { status: response.status, headers: response.headers, data: response.status === 200 ? Buffer.from(await response.arrayBuffer()) : null, value: response.status === 200 ? null : await response.json().catch(() => null) };
};
const send = (client, id, body) => client(`/api/management/conversations/${id}/messages`, 'POST', body);
const rows = async (f, id) => (await f.h.store.pg.sql`SELECT * FROM management_resources WHERE conversation_id=${id} ORDER BY created_at,id`)
  .map(row => ({ ...row, metadata: typeof row.metadata === 'string' ? JSON.parse(row.metadata) : (row.metadata ?? {}) }));
const files = f => existsSync(f.h.store.managementResourcesDir) ? readdirSync(f.h.store.managementResourcesDir, { recursive: true }).filter(name => name.endsWith('.enc')) : [];
const answerWith = (f, text = '好的。') => {
  f.modelState.respond = (body, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: text } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
  };
};
const refusedUpload = async (f, client, id, data, options, status, code, reason) => {
  const refused = await upload(f, client, id, data, options);
  assert.equal(refused.status, status, JSON.stringify(refused.value));
  assert.equal(refused.value.error, code);
  if (reason !== undefined) assert.equal(refused.value.detail?.reason, reason, code);
  return refused;
};

test('a recording is uploaded as its own kind, kept sealed under its id, and read back inline by its owner', async t => {
  const f = await managementFixture(t), { h, admin } = f;
  answerWith(f);
  const id = await conversation(admin);
  const recording = webm(2);
  const uploaded = await upload(f, admin, id, recording, { filename: '现场说明.webm' });
  assert.equal(uploaded.status, 201, JSON.stringify(uploaded.value));
  assert.deepEqual({ kind: uploaded.value.kind, mime: uploaded.value.mime, filename: uploaded.value.filename, bytes: uploaded.value.bytes, state: uploaded.value.state, transcript_state: uploaded.value.transcript_state, duration: uploaded.value.duration },
    { kind: 'audio', mime: 'audio/webm', filename: '现场说明.webm', bytes: recording.length, state: 'ready', transcript_state: 'none', duration: 2 });
  // The row carries what its bytes said and how long they are; the transcript columns are what a picture never uses.
  const [row] = await rows(f, id);
  assert.equal(row.kind, 'audio');
  assert.equal(row.transcript_state, 'none');
  assert.equal(row.transcript_sealed, null);
  assert.deepEqual(row.metadata, { duration: 2 });
  assert.equal(existsSync(managementResourcePath(h.store, uploaded.value.resource_id)), true);
  // The owner reads the bytes back inline, with the headers a private recording needs; another person does not find it.
  const back = await read(f, admin, uploaded.value.resource_id);
  assert.equal(back.status, 200);
  assert.deepEqual(back.data, recording);
  assert.equal(back.headers.get('content-type'), 'audio/webm');
  assert.match(back.headers.get('content-disposition'), /^inline; filename="[^"]*"; filename\*=UTF-8''/);
  assert.equal(back.headers.get('cache-control'), 'private, no-store');
  const stranger = await f.member('stranger', { repository_ids: ['101'] });
  assert.equal((await read(f, stranger.client, uploaded.value.resource_id)).status, 404);
});

test('a recording is refused for what its bytes are, how long they say they are, and how big they are', async t => {
  const f = await managementFixture(t), { admin } = f;
  const id = await conversation(admin);
  const refuse = (data, options, status, code, reason) => refusedUpload(f, admin, id, data, options, status, code, reason);
  // Not one of the five formats: a video MP4, an Ogg of FLAC, plain text.
  await refuse(mp4Video, { filename: 'clip.mp4', type: 'audio/mp4' }, 415, 'attachment_unsupported_type');
  await refuse(oggFlac, { filename: 'song.ogg', type: 'audio/ogg' }, 415, 'attachment_unsupported_type');
  await refuse(Buffer.from('a voice note', 'utf8'), { filename: 'note.txt', type: 'text/plain' }, 415, 'attachment_unsupported_type');
  // A Matroska of Opus and a WebM with a picture track: not recordings this slice takes, whatever they are called.
  await refuse(webm(1, { docType: 'matroska' }), { filename: 'note.mkv', type: 'video/webm' }, 415, 'attachment_unsupported_type');
  await refuse(webm(1, { trackType: 1 }), { filename: 'clip.webm', type: 'video/webm' }, 415, 'attachment_unsupported_type');
  // The declared type disagrees with the bytes, and is not one of the bytes' own container's aliases.
  await refuse(webm(2), { filename: 'note.wav', type: 'audio/wav' }, 400, 'attachment_invalid', 'declared_mismatch');
  // A header alone is not a recording.
  await refuse(Buffer.alloc(0), { filename: 'empty.webm' }, 400, 'attachment_invalid', 'empty');
  await refuse(webm(2).subarray(0, webmRecording([]).length), { filename: 'cut.webm' }, 400, 'attachment_invalid', 'incomplete');
  await refuse(mp3Recording(2).subarray(0, 208 * 2 + 10), { filename: 'cut.mp3', type: 'audio/mpeg' }, 400, 'attachment_invalid', 'incomplete');
  // Longer than the ten minutes the design allows.
  const long = await refuse(mp3Recording(700), { filename: 'long.mp3', type: 'audio/mpeg' }, 400, 'attachment_invalid', 'duration');
  assert.equal(long.value.detail?.seconds >= 700, true, JSON.stringify(long.value));
  // Bigger than the 25 MiB a recording may be, refused before its body ends.
  await refuse(Buffer.concat([webm(2), Buffer.alloc(audioResourceBytes - webm(2).length + 1)]), { filename: 'big.webm' }, 413, 'attachment_too_large');
  // Nothing of the refusals was kept.
  assert.deepEqual(await rows(f, id), []);
  assert.deepEqual(files(f), []);
});

test('a file an operating system names by a container alias is the recording its bytes say it is', async t => {
  const f = await managementFixture(t), { admin } = f;
  const id = await conversation(admin);
  // Browsers and operating systems name these files by what their containers are called elsewhere: a .webm is
  // video/webm, a .wav is audio/x-wav, an .m4a is audio/x-m4a, an .mp3 is audio/mp3, an .opus is audio/opus. The
  // bytes stay the judge of what the recording is; the alias is only the file's own name for the same container.
  for (const [data, filename, type, mime] of [
    [webm(1), 'note.webm', 'video/webm', 'audio/webm'],
    [wavRecording(1), 'note.wav', 'audio/x-wav', 'audio/wav'],
    [mp4Recording(1), 'note.m4a', 'audio/x-m4a', 'audio/mp4'],
    [mp3Recording(1), 'note.mp3', 'audio/mp3', 'audio/mpeg'],
    [oggRecording(1), 'note.opus', 'audio/opus', 'audio/ogg'],
  ]) {
    const uploaded = await upload(f, admin, id, data, { filename, type });
    assert.equal(uploaded.status, 201, JSON.stringify(uploaded.value));
    assert.equal(uploaded.value.kind, 'audio');
    assert.equal(uploaded.value.mime, mime);
  }
  // An alias of a different container is still a disagreement about the bytes, and is refused as one.
  await refusedUpload(f, admin, id, wavRecording(1), { filename: 'note.webm', type: 'video/webm' }, 400, 'attachment_invalid', 'declared_mismatch');
});

test('a message binds at most two recordings, and a voice-only message needs a ready transcript', async t => {
  const f = await managementFixture(t), { h, admin } = f;
  answerWith(f);
  const id = await conversation(admin);
  const sql = h.store.pg.sql;
  // Five recordings: two for the message that stands, three the next message would take at once.
  const uploadFive = await Promise.all([0, 1, 2, 3, 4].map(() => upload(f, admin, id, webm(1))));
  const at = index => uploadFive[index].value.resource_id;
  // Two recordings with words are a message.
  const first = await send(admin, id, { source_message: 'two', content: '听这两段', attachments: [at(0), at(1)] });
  assert.equal(first.status, 201, JSON.stringify(first.value));
  await settled(admin, id, first.value.id);
  // Three recordings on one message is one too many, and no message is left behind.
  const messageCount = async () => Number((await sql`SELECT count(*)::int AS n FROM management_messages WHERE conversation_id=${id}`)[0].n);
  const count = await messageCount();
  const refused = await send(admin, id, { source_message: 'three', content: '听这三段', attachments: [at(2), at(3), at(4)] });
  assert.equal(refused.status, 400);
  assert.equal(refused.value.error, 'attachment_too_many');
  assert.equal(refused.value.detail.reason, 'recordings');
  assert.equal(await messageCount(), count);
  // A voice-only message without a ready transcript is not a message: the server says so exactly where it is bound.
  const voiceOnly = await send(admin, id, { source_message: 'voice-only', content: '', attachments: [at(2)] });
  assert.equal(voiceOnly.status, 400);
  assert.equal(voiceOnly.value.error, 'one_management_input_required');
  assert.equal(voiceOnly.value.detail.reason, 'audio_without_transcript');
  // A picture and a voice without words: the picture is an input, so the message stands.
  const picture = await upload(f, admin, id, pngImage(), { filename: 'pic.png', type: 'image/png' });
  assert.equal(picture.status, 201, JSON.stringify(picture.value));
  const mixed = await send(admin, id, { source_message: 'mixed', content: '', attachments: [picture.value.resource_id, at(2)] });
  assert.equal(mixed.status, 201, JSON.stringify(mixed.value));
  await settled(admin, id, mixed.value.id);
  // A message an operation was asked by is a message of words of its own: an unsounded voice beside it does not
  // need a ready transcript to be sent.
  const operation = await send(admin, id, { source_message: 'commanded', query: { operation: 'get_effective_config', target: { project_id: '101' }, arguments: {} }, attachments: [at(3)] });
  assert.equal(operation.status, 201, JSON.stringify(operation.value));
  await settled(admin, id, operation.value.id);
});

// ── Transcription: off, on, failed, ready ────────────────────────────────────────────────────────────────────
/** A stub transcription service: it answers `text` for a whole file, a refusal for one whose answer it withholds,
 * and waits when the test wants a request in flight. */
const stubService = async behaviour => {
  const seen = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    seen.push({ bytes: body.length, authorized: String(req.headers.authorization ?? '') });
    if (behaviour.slow) await new Promise(resolve => setTimeout(resolve, behaviour.slow));
    if (behaviour.status) { res.writeHead(behaviour.status, { 'Content-Type': 'application/json' }); res.end('{}'); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ text: behaviour.text ?? '一段已经转写好的录音。' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, url: `http://127.0.0.1:${server.address().port}`, seen };
};

test('a recording cannot be transcribed while the deployment runs no transcription service', async t => {
  const f = await managementFixture(t), { admin } = f;
  answerWith(f);
  const id = await conversation(admin);
  const recording = (await upload(f, admin, id, webm(2))).value.resource_id;
  const start = await admin(`/api/management/resources/${recording}/transcribe`, 'POST', {});
  assert.equal(start.status, 409);
  assert.equal(start.value.error, 'transcription_unavailable');
  const transcript = await admin(`/api/management/resources/${recording}/transcript`, 'GET');
  assert.equal(transcript.status, 200);
  assert.deepEqual(transcript.value, { state: 'none' });
  // A picture's transcript is asked for the same way, and the answer is the deployment's own state.
  const picture = await upload(f, admin, id, pngImage(), { filename: 'pic.png', type: 'image/png' });
  assert.equal(picture.status, 201);
  const pictureStart = await admin(`/api/management/resources/${picture.value.resource_id}/transcribe`, 'POST', {});
  assert.equal(pictureStart.status, 409);
  assert.equal(pictureStart.value.error, 'transcription_unavailable');
});

test('a transcription the owner starts lands sealed and ready, and is asked for only once', async t => {
  const f = await managementFixture(t), { h, admin } = f, sql = h.store.pg.sql;
  answerWith(f);
  const service = await stubService({});
  t.after(() => new Promise(resolve => { service.server.close(resolve); service.server.closeAllConnections(); }));
  process.env.BOT_SPEECH_TRANSCRIBE_URL = service.url;
  try {
    assert.ok(speechTranscriptionService());
    const id = await conversation(admin);
    const recording = (await upload(f, admin, id, webm(2))).value.resource_id;
    // A picture is not a recording at all, whatever its owner asks for.
    const picture = await upload(f, admin, id, pngImage(), { filename: 'pic.png', type: 'image/png' });
    assert.equal(picture.status, 201);
    const pictureStart = await admin(`/api/management/resources/${picture.value.resource_id}/transcribe`, 'POST', {});
    assert.equal(pictureStart.status, 400);
    assert.equal(pictureStart.value.error, 'transcription_not_audio');
    // The conversation list tells the console the deployment can transcribe.
    assert.equal((await admin('/api/management/conversations')).value.transcription_configured, true);
    const start = await admin(`/api/management/resources/${recording}/transcribe`, 'POST', {});
    assert.equal(start.status, 202, JSON.stringify(start.value));
    assert.equal(start.value.state, 'ready');
    assert.equal(service.seen.length, 1);
    assert.equal(service.seen[0].authorized, '');
    // The row says ready and keeps the sealed text; the transcript endpoint reads it back for the owner only.
    const [row] = await sql`SELECT transcript_state,transcript_sealed FROM management_resources WHERE id=${recording}`;
    assert.equal(row.transcript_state, 'ready');
    assert.ok(row.transcript_sealed);
    assert.equal(String(row.transcript_sealed).includes('一段已经转写好的录音。'), false);
    const transcript = await admin(`/api/management/resources/${recording}/transcript`, 'GET');
    assert.deepEqual(transcript.value, { state: 'ready', text: '一段已经转写好的录音。' });
    // Ready is idempotent: a second start does not call the service again.
    const again = await admin(`/api/management/resources/${recording}/transcribe`, 'POST', {});
    assert.equal(again.status, 202);
    assert.equal(again.value.state, 'ready');
    assert.equal(service.seen.length, 1);
    // A voice-only message with the ready transcript is a message, and the model reads the transcript, never audio.
    const sent = await send(admin, id, { source_message: 'spoken', content: '', attachments: [recording] });
    assert.equal(sent.status, 201, JSON.stringify(sent.value));
    await settled(admin, id, sent.value.id);
    const events = await admin(`/api/management/conversations/${id}/events`);
    const spoken = events.value.messages.find(message => message.id === sent.value.id);
    assert.equal(spoken.attachments[0].transcript_state, 'ready');
    assert.equal(spoken.attachments[0].transcript, '一段已经转写好的录音。');
    // The audio bytes never reached the model.
    const audio = await read(f, admin, recording);
    assert.equal(f.requests.some(request => JSON.stringify(request).includes((audio.data ?? Buffer.alloc(0)).toString('base64'))), false);
  } finally { delete process.env.BOT_SPEECH_TRANSCRIBE_URL; }
});

test('a transcription the service refuses is an explicit failure the owner may retry', async t => {
  const f = await managementFixture(t), { h, admin } = f, sql = h.store.pg.sql;
  answerWith(f);
  const failing = await stubService({ status: 503 });
  t.after(() => new Promise(resolve => { failing.server.close(resolve); failing.server.closeAllConnections(); }));
  process.env.BOT_SPEECH_TRANSCRIBE_URL = failing.url;
  try {
    const id = await conversation(admin);
    const recording = (await upload(f, admin, id, webm(2))).value.resource_id;
    const start = await admin(`/api/management/resources/${recording}/transcribe`, 'POST', {});
    assert.equal(start.status, 202, JSON.stringify(start.value));
    assert.deepEqual({ state: start.value.state, error: start.value.error }, { state: 'failed', error: 'transcription_service_error' });
    const [row] = await sql`SELECT transcript_state,transcript_sealed FROM management_resources WHERE id=${recording}`;
    assert.equal(row.transcript_state, 'failed');
    assert.equal(row.transcript_sealed, null);
    const transcript = await admin(`/api/management/resources/${recording}/transcript`, 'GET');
    assert.equal(transcript.value.state, 'failed');
    assert.ok(transcript.value.error);
    // The service recovers: the owner retries, and the attempt lands ready.
    const working = await stubService({});
    t.after(() => new Promise(resolve => { working.server.close(resolve); working.server.closeAllConnections(); }));
    process.env.BOT_SPEECH_TRANSCRIBE_URL = working.url;
    const retried = await admin(`/api/management/resources/${recording}/transcribe`, 'POST', {});
    assert.equal(retried.status, 202);
    assert.equal(retried.value.state, 'ready');
  } finally { delete process.env.BOT_SPEECH_TRANSCRIBE_URL; }
});

test('a pending row the service never answered for is taken over, one at a time per person', async t => {
  const f = await managementFixture(t), { h, admin } = f, sql = h.store.pg.sql;
  answerWith(f);
  const slow = await stubService({ slow: 1200 });
  t.after(() => new Promise(resolve => { slow.server.close(resolve); slow.server.closeAllConnections(); }));
  process.env.BOT_SPEECH_TRANSCRIBE_URL = slow.url;
  try {
    const id = await conversation(admin);
    const recording = (await upload(f, admin, id, webm(1))).value.resource_id;
    const other = await conversation(admin);
    const second = (await upload(f, admin, other, webm(1))).value.resource_id;
    // The slow attempt holds the person's one slot; a second recording asked for at once is refused.
    const first = admin(`/api/management/resources/${recording}/transcribe`, 'POST', {});
    await new Promise(resolve => setTimeout(resolve, 150));
    const concurrent = await admin(`/api/management/resources/${second}/transcribe`, 'POST', {});
    assert.equal(concurrent.status, 409);
    assert.equal(concurrent.value.error, 'transcription_in_progress');
    const done = await first;
    assert.equal(done.value.state, 'ready');
    // A pending row a crash left behind is taken over once its window is over.
    await sql`UPDATE management_resources SET transcript_state='pending',updated_at=now()-interval '2 minutes' WHERE id=${second}`;
    const takeover = await admin(`/api/management/resources/${second}/transcribe`, 'POST', {});
    assert.equal(takeover.status, 202);
    assert.equal(takeover.value.state, 'ready');
    // A pending row inside its window is still a working request.
    const third = (await upload(f, admin, other, webm(1))).value.resource_id;
    await sql`UPDATE management_resources SET transcript_state='pending',updated_at=now() WHERE id=${third}`;
    const busy = await admin(`/api/management/resources/${third}/transcribe`, 'POST', {});
    assert.equal(busy.status, 409);
    assert.equal(busy.value.error, 'transcription_in_progress');
  } finally { delete process.env.BOT_SPEECH_TRANSCRIBE_URL; }
});

test('a deleted conversation hides its recordings and their transcripts, and the sweep keeps its word', async t => {
  const f = await managementFixture(t), { h, admin } = f;
  answerWith(f);
  const service = await stubService({});
  t.after(() => new Promise(resolve => { service.server.close(resolve); service.server.closeAllConnections(); }));
  process.env.BOT_SPEECH_TRANSCRIBE_URL = service.url;
  try {
    const id = await conversation(admin);
    const bound = (await upload(f, admin, id, webm(1))).value.resource_id;
    const sent = await send(admin, id, { source_message: 'keep', content: '听这段', attachments: [bound] });
    await settled(admin, id, sent.value.id);
    const unbound = (await upload(f, admin, id, webm(1))).value.resource_id;
    await admin(`/api/management/resources/${unbound}/transcribe`, 'POST', {});
    // The expiry sweep takes only what was never sent, exactly as it does for pictures.
    await h.store.pg.sql`UPDATE management_resources SET expires_at=now()-interval '1 minute' WHERE id=${unbound}`;
    const swept = await sweepExpiredManagementResources(h.store);
    assert.ok(swept.count >= 1);
    assert.equal(existsSync(managementResourcePath(h.store, unbound)), false);
    assert.equal(existsSync(managementResourcePath(h.store, bound)), true);
    // A deletion hides the bound recording at once, together with its transcript.
    assert.equal((await admin(`/api/management/conversations/${id}`, 'DELETE')).status, 204);
    assert.equal((await read(f, admin, bound)).status, 404);
    assert.equal((await admin(`/api/management/resources/${bound}/transcript`, 'GET')).status, 404);
    assert.equal((await admin(`/api/management/resources/${bound}/transcribe`, 'POST', {})).status, 404);
  } finally { delete process.env.BOT_SPEECH_TRANSCRIBE_URL; }
});

test('the model never receives audio: the turn is told the recording is metadata, not an image to view', async t => {
  const f = await managementFixture(t), { admin, modelState } = f;
  const id = await conversation(admin);
  const uploaded = await upload(f, admin, id, webm(2), { filename: '说明.webm' });
  const recording = uploaded.value.resource_id;
  const seen = [];
  modelState.respond = (body, res) => {
    seen.push(body);
    const message = seen.length === 1
      ? { role: 'assistant', content: null, tool_calls: [{ id: 'call-view', type: 'function', function: { name: 'view_management_image', arguments: JSON.stringify({ resource_id: recording }) } }] }
      : { role: 'assistant', content: '这段录音我没有听过。' };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
  };
  const sent = await send(admin, id, { source_message: 'with-voice', content: '这段说了什么？', attachments: [recording] });
  assert.equal(sent.status, 201, JSON.stringify(sent.value));
  await settled(admin, id, sent.value.id);
  assert.equal(seen.length, 2);
  // The request context names the recording with its kind and duration, and says its transcript is not there.
  const context = JSON.parse(seen[0].messages[1].content);
  assert.deepEqual(context.attachments, [{ resource_id: recording, kind: 'audio', name: '说明.webm', mime: 'audio/webm', bytes: uploaded.value.bytes, duration: 2, transcript_state: 'none' }]);
  // The tool that would have shown a picture answers that audio never reaches the model.
  const observation = JSON.parse(seen[1].messages.find(message => message.role === 'tool').content);
  assert.equal(observation.error, 'model_audio_input_unsupported');
  // No bytes of the recording were sent to the model in any form.
  const audio = await read(f, admin, recording);
  assert.equal(seen.some(request => JSON.stringify(request).includes((audio.data ?? Buffer.alloc(0)).toString('base64'))), false);
  assert.equal(seen.some(request => JSON.stringify(request).includes('data:audio')), false);
});
