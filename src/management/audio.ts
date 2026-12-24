// Voice attachments of the management assistant (#56, section 3.3): what the bytes say a recording is, whether it is
// whole, and how long its own container says it is. Nothing is decoded and nothing is guessed: the numbers a player
// would trust are read from the same bytes a player would read them from, and a header that does not say is not a
// duration — exactly as a picture's dimensions come only from its own header.

/** One voice recording, whatever the request says it is: 25 MiB of bytes. */
export const audioResourceBytes = 25 * 1024 * 1024;
/** The longest recording a message may carry, as the design of #56 decided. */
export const audioDurationLimit = 600;
/** One message: at most two voice recordings, within the eight attachments and 30 MiB every message may carry. */
export const messageAudioLimit = 2;
/** The formats this slice accepts, decided by the bytes alone. */
export const audioMimes = new Set(['audio/webm', 'audio/ogg', 'audio/mp4', 'audio/mpeg', 'audio/wav']);

const ebmlSignature = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);
const oggSignature = Buffer.from('OggS', 'latin1');
const clusterId = Buffer.from([0x1f, 0x43, 0xb6, 0x75]);
const timecodeId = Buffer.from([0xe7]);
const simpleBlockId = Buffer.from([0xa3]);
const docTypeId = Buffer.from([0x42, 0x82]);
const trackEntryId = Buffer.from([0xae]);
const trackTypeId = Buffer.from([0x83]);
const codecIdId = Buffer.from([0x86]);
const segmentId = Buffer.from([0x18, 0x53, 0x80, 0x67]);
const infoId = Buffer.from([0x15, 0x49, 0xa9, 0x66]);
const tracksId = Buffer.from([0x16, 0x54, 0xae, 0x6b]);
const timestampScaleId = Buffer.from([0x2a, 0xd7, 0xb1]);
const durationId = Buffer.from([0x44, 0x89]);
const opusHead = Buffer.from('OpusHead', 'latin1');

/** The length of an EBML variable-length integer: where its first one-bit sits, so `1xxxxxxx` is one byte and
 * `0001xxxx` is four. A byte without a one-bit in it is not a length anything has: the search itself must stop,
 * because the bytes of a block's payload can be anything at all. */
function vintLength(byte: number): number {
  let count = 1, value = byte;
  while (!(value & 0x80)) { if (count >= 8) return 0; count++; value = (value << 1) & 0xff; }
  return count;
}

/** One element of an EBML container: its id bytes, the offset its payload starts at, and the payload's size, or null
 * when the bytes do not carry a whole element. A size of every one-bit is an unknown size, which only a master
 * element of a live recording has; the caller steps into it instead of over it. */
function readElement(data: Buffer, offset: number): { id: Buffer; payload: number; size: number | null } | null {
  if (offset >= data.length) return null;
  const idLength = vintLength(data[offset]!);
  if (!idLength || offset + idLength >= data.length) return null;
  const id = data.subarray(offset, offset + idLength);
  const sizeAt = offset + idLength;
  if (sizeAt >= data.length) return null;
  const sizeLength = vintLength(data[sizeAt]!);
  if (!sizeLength || sizeAt + sizeLength > data.length) return null;
  let size = data[sizeAt]! & (0xff >> sizeLength);
  for (let index = 1; index < sizeLength; index++) size = size * 256 + data[sizeAt + index]!;
  // Every size bit one: the element's length is unknown, so the payload runs to whatever ends it. A power, not a
  // shift: a shift wraps at thirty-two bits and an eight-byte size is longer than that.
  const unknown = size === 2 ** (7 * sizeLength) - 1;
  return { id, payload: sizeAt + sizeLength, size: unknown ? null : size };
}

/**
 * What the bytes say a recording is, or null when they are none of the five accepted formats. The container is
 * decided by its own magic and its own codec name: a video, a FLAC or an Opus file the design did not choose is
 * refused whatever its name or its declared type says.
 */
export function detectedAudioMime(data: Buffer): string | null {
  if (data.length < 16) return null;
  if (data.subarray(0, 4).equals(ebmlSignature)) return webmIsOpusAudio(data) ? 'audio/webm' : null;
  if (data.subarray(0, 4).equals(oggSignature)) {
    return data.subarray(0, Math.min(data.length, 64 * 1024)).includes(opusHead) ? 'audio/ogg' : null;
  }
  if (data.subarray(4, 8).toString('latin1') === 'ftyp') return mp4IsAudio(data) ? 'audio/mp4' : null;
  if (mp3Start(data) >= 0) return 'audio/mpeg';
  if (data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WAVE') return 'audio/wav';
  return null;
}

/** An MP4 whose own boxes say it is a sound recording: an audio brand, or a sound handler and no picture one. */
function mp4IsAudio(data: Buffer): boolean {
  const brand = data.subarray(8, 12).toString('latin1');
  if (brand === 'M4A ' || brand === 'M4B ') return true;
  if (!['isom', 'iso2', 'mp41', 'mp42', 'dash'].includes(brand)) return false;
  return data.includes(Buffer.from('soun', 'latin1')) && !data.includes(Buffer.from('vide', 'latin1'));
}

/** Whether a WebM's own header and its own tracks say it is a recording: the DocType must name `webm` — a Matroska
 * of the same shape is a different container this slice did not choose — and every track entry must be a sound
 * track, one of them Opus. A picture track is a refusal whatever else the container carries, and its blocks never
 * reach the duration, which counts the blocks of a container this call has already called all sound. */
function webmIsOpusAudio(data: Buffer): boolean {
  const header = readElement(data, 0);
  if (!header || header.size === null) return false;
  let docType = '';
  const headerEnd = Math.min(data.length, header.payload + header.size);
  for (let offset = header.payload; offset < headerEnd;) {
    const element = readElement(data, offset);
    if (!element || element.size === null || element.payload + element.size > headerEnd) return false;
    if (element.id.equals(docTypeId)) docType = data.subarray(element.payload, element.payload + element.size).toString('latin1');
    offset = element.payload + element.size;
  }
  if (docType !== 'webm') return false;
  const segment = readElement(data, header.payload + header.size);
  if (!segment || !segment.id.equals(segmentId)) return false;
  const end = segment.size === null ? data.length : Math.min(data.length, segment.payload + segment.size);
  let audio = false;
  for (let offset = segment.payload; offset < end;) {
    const element = readElement(data, offset);
    if (!element || element.size === null) return false;
    if (element.id.equals(tracksId)) {
      // The tracks come before any sound; the first Tracks element is the muxer's own statement of them.
      const tracksEnd = Math.min(end, element.payload + element.size);
      for (let inner = element.payload; inner < tracksEnd;) {
        const entry = readElement(data, inner);
        if (!entry || entry.size === null) return false;
        if (entry.id.equals(trackEntryId)) {
          const entryEnd = Math.min(tracksEnd, entry.payload + entry.size);
          let type: number | null = null, codec = '';
          for (let field = entry.payload; field < entryEnd;) {
            const item = readElement(data, field);
            if (!item || item.size === null) return false;
            if (item.id.equals(trackTypeId)) type = readUintBE(data, item.payload, item.size);
            else if (item.id.equals(codecIdId)) codec = data.subarray(item.payload, item.payload + item.size).toString('latin1');
            field = item.payload + item.size;
          }
          // Track type 1 is a picture and 2 is sound: a track entry that is not a sound track, or that does not say
          // which it is, is a container this slice does not accept as a recording.
          if (type !== 2) return false;
          if (codec === 'A_OPUS') audio = true;
        }
        inner = entry.payload + entry.size;
      }
      return audio;
    }
    if (element.id.equals(clusterId)) return false; // sound without a track to belong to is not a recording
    offset = element.payload + element.size;
  }
  return false;
}

/** Where an MP3's first frame starts: behind the tag a file may open with, or -1 when there is no frame sync. */
function mp3Start(data: Buffer): number {
  if (data.subarray(0, 3).toString('latin1') === 'ID3') {
    if (data.length < 10) return -1;
    // The tag's size is seven bits of each of four bytes, so no byte of it can look like a frame sync.
    const size = ((data[6]! & 0x7f) << 21) | ((data[7]! & 0x7f) << 14) | ((data[8]! & 0x7f) << 7) | (data[9]! & 0x7f);
    return 10 + size;
  }
  return mp3FrameHeader(data, 0) ? 0 : -1;
}

/** The bitrates and rates a frame header may name, for the versions and layers this slice accepts. */
const layerThreeRates = [[32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320], [8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]];
const layerTwoRates = [32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384];
const sampleRates = [[44100, 48000, 32000], [22050, 24000, 16000], [11025, 12000, 8000]];

/** One MP3 frame header's facts, or null where the bytes do not start a frame this slice accepts. */
function mp3FrameHeader(data: Buffer, offset: number): { bytes: number; duration: number } | null {
  if (offset + 4 > data.length || data[offset] !== 0xff || (data[offset + 1]! & 0xe0) !== 0xe0) return null;
  const versionBits = (data[offset + 1]! >> 3) & 3, layerBits = (data[offset + 1]! >> 1) & 3;
  // Version 1 is reserved and so are layer 0 and layer I, which no accepted recording uses.
  if (versionBits === 1 || layerBits === 0 || layerBits === 3) return null;
  const mpeg1 = versionBits === 3, mpeg2 = versionBits === 2, rateGroup = mpeg1 ? 0 : mpeg2 ? 1 : 2;
  const layerTwo = layerBits === 2;
  const rateIndex = (data[offset + 2]! >> 4) & 0xf, sampleIndex = (data[offset + 2]! >> 2) & 3;
  if (rateIndex === 0 || rateIndex === 15 || sampleIndex === 3) return null;
  const rate = layerTwo ? layerTwoRates[rateIndex - 1]! : layerThreeRates[mpeg1 ? 0 : 1]![rateIndex - 1]!;
  const sampleRate = sampleRates[rateGroup]![sampleIndex]!;
  const padding = (data[offset + 2]! >> 1) & 1;
  // A Layer III frame carries 1152 samples at MPEG1 and 576 at MPEG2/2.5; a Layer II frame always carries 1152.
  const samples = layerTwo || mpeg1 ? 1152 : 576;
  const bytes = Math.floor(samples / 8 * rate * 1000 / sampleRate) + padding;
  if (bytes < 24) return null;
  return { bytes, duration: samples / sampleRate };
}

/**
 * Whether a recording of the detected type is whole. A header alone is not a recording: an EBML container needs a
 * cluster with a block, an Ogg one a page that ends inside the file, an MP4 its movie header, an MP3 frames that end
 * where the file does, a WAV the data chunk its RIFF header announces.
 */
export function audioIsWhole(data: Buffer, mime: string): boolean {
  if (mime === 'audio/webm') {
    // A recorder writes the track entry before any sound; a container with a cluster that says when a block is has
    // the structure a whole recording has. What a cut in the middle loses is the end of the last cluster, whose time
    // the duration below honestly under-reports rather than guesses.
    for (let at = data.indexOf(clusterId); at >= 0; at = data.indexOf(clusterId, at + 4)) {
      if (walkWebmCluster(data, at + 4)) return true;
    }
    return false;
  }
  if (mime === 'audio/ogg') {
    const last = data.lastIndexOf(oggSignature);
    if (last < 0) return false;
    // The last page must end inside the file: a page whose own segment table says it runs past the end was cut.
    const segments = data[last + 26]!;
    let length = 27 + segments;
    for (let index = 0; index < segments; index++) length += data[last + 27 + index]!;
    return last + length <= data.length;
  }
  if (mime === 'audio/mp4') {
    // A movie header and a sound track's own sample entry: a header without a track is an empty movie, not a recording.
    return data.includes(Buffer.from('mvhd', 'latin1')) && data.includes(Buffer.from('mp4a', 'latin1'));
  }
  if (mime === 'audio/mpeg') {
    const start = mp3Start(data);
    if (start < 0) return false;
    let offset = start, duration = 0;
    for (;;) {
      if (offset + 4 > data.length) break;
      const frame = mp3FrameHeader(data, offset);
      if (!frame) break;
      if (offset + frame.bytes > data.length) return false;
      duration += frame.duration; offset += frame.bytes;
    }
    if (duration <= 0) return false;
    // The frames end where the file does, or at the tag a file may close with; anything else was cut or padded.
    const remaining = data.length - offset;
    if (remaining === 0 || remaining < 2) return true;
    if (remaining >= 128 && data.subarray(offset, offset + 3).toString('latin1') === 'TAG') return true;
    return false;
  }
  if (mime === 'audio/wav') {
    if (data.length < 44 || data.readUInt32LE(4) + 8 > data.length) return false;
    return wavFacts(data) !== null;
  }
  return false;
}

/** The RIFF chunks a WAV carries: the rate its format chunk announces and the size of its data chunk. */
function wavFacts(data: Buffer): { byteRate: number; dataBytes: number } | null {
  let offset = 12, byteRate = 0;
  while (offset + 8 <= data.length) {
    const id = data.subarray(offset, offset + 4).toString('latin1'), size = data.readUInt32LE(offset + 4);
    if (id === 'fmt ') {
      if (size < 16 || offset + 8 + 16 > data.length) return null;
      byteRate = data.readUInt32LE(offset + 16);
      if (!byteRate) return null;
    } else if (id === 'data') {
      if (offset + 8 + size > data.length) return null;
      return { byteRate, dataBytes: size };
    }
    // Chunks sit on even offsets: an odd size is followed by one pad byte.
    offset += 8 + size + (size & 1);
  }
  return null;
}

/** The value of an element's payload as the plain big-endian integer Matroska stores its numbers as: a timecode, a
 * scale — a whole number of bytes, not a variable-length integer. */
function readUintBE(data: Buffer, offset: number, length: number): number | null {
  if (length < 1 || length > 6 || offset + length > data.length) return null;
  let value = 0;
  for (let index = 0; index < length; index++) value = value * 256 + data[offset + index]!;
  return value;
}

/** One WebM cluster: the time its last SimpleBlock starts, and how many blocks it carries. `idEnd` is where the
 * cluster's own size vint begins, which a recorder that streams writes as an unknown size — the children then run
 * to whatever ends them. */
function walkWebmCluster(data: Buffer, idEnd: number): { lastTime: number; blocks: number } | null {
  if (idEnd >= data.length) return null;
  const sizeLength = vintLength(data[idEnd]!);
  if (!sizeLength || idEnd + sizeLength > data.length) return null;
  let size = data[idEnd]! & (0xff >> sizeLength);
  for (let index = 1; index < sizeLength; index++) size = size * 256 + data[idEnd + index]!;
  const unknown = size === 2 ** (7 * sizeLength) - 1;
  const children = idEnd + sizeLength;
  const clusterEnd = unknown || size <= 0 ? data.length : Math.min(data.length, children + size);
  let offset = children, timecode: number | null = null, lastTime = 0, blocks = 0;
  while (offset < clusterEnd) {
    const element = readElement(data, offset);
    if (!element) break;
    const end = element.size === null ? clusterEnd : element.payload + element.size;
    if (element.id.equals(timecodeId)) {
      if (element.size === null) break;
      // The cluster's timecode is a plain big-endian integer counted in the segment's own scale.
      const value = readUintBE(data, element.payload, element.size);
      if (value === null) break;
      timecode = value;
    } else if (element.id.equals(simpleBlockId)) {
      // A block's payload opens with the track number as a variable-length integer, then the block's signed
      // 16-bit time relative to the cluster's timecode.
      const trackLength = element.payload < data.length ? vintLength(data[element.payload]!) : 0;
      if (timecode !== null && trackLength && element.payload + trackLength + 2 <= data.length) {
        lastTime = timecode + data.readInt16BE(element.payload + trackLength);
        blocks++;
      }
    }
    // An unknown size steps into the element's children instead of over it; a size that runs past the cluster ends
    // the walk where the recording itself was cut.
    if (element.size !== null && end > clusterEnd) break;
    if (element.size === null) { offset = element.payload; continue; }
    if (end <= offset) break;
    offset = end;
  }
  return blocks ? { lastTime, blocks } : null;
}

/** The segment's own statement of how long its audio is, read the way the file states it: the Info element before the
 * first cluster carries the scale the muxer counts time in — nearly every recorder leaves the default millisecond —
 * and the duration it claims, counted in that scale. The walk steps whole elements only, so a block's payload is
 * never mistaken for either; a statement that is not there, or not sane, leaves the clusters to speak. */
function webmStatedDuration(data: Buffer): { seconds: number | null; scale: number } {
  const nothing = { seconds: null as number | null, scale: 1_000_000 };
  const header = readElement(data, 0);
  if (!header || header.size === null) return nothing;
  const segment = readElement(data, header.payload + header.size);
  if (!segment || !segment.id.equals(segmentId)) return nothing;
  const end = segment.size === null ? data.length : Math.min(data.length, segment.payload + segment.size);
  let scale = 1_000_000, stated: number | null = null, offset = segment.payload;
  while (offset < end) {
    const element = readElement(data, offset);
    if (!element || element.id.equals(clusterId)) break;
    if (element.id.equals(infoId) && element.size !== null) {
      const infoEnd = Math.min(end, element.payload + element.size);
      let inner = element.payload;
      while (inner < infoEnd) {
        const child = readElement(data, inner);
        if (!child || child.size === null || child.payload + child.size > infoEnd) break;
        if (child.id.equals(timestampScaleId)) {
          const value = readUintBE(data, child.payload, child.size);
          if (value !== null && value > 0 && value <= 1e9) scale = value;
        } else if (child.id.equals(durationId)) {
          // The duration is a float of the element's own width, counted in the scale the Info element carries.
          if (child.size === 4) stated = data.readFloatBE(child.payload);
          else if (child.size === 8) stated = data.readDoubleBE(child.payload);
        }
        inner = child.payload + child.size;
      }
    }
    if (element.size === null) break;
    offset = element.payload + element.size;
  }
  const seconds = stated !== null && Number.isFinite(stated) && stated > 0 ? stated * scale / 1e9 : null;
  return { seconds: seconds !== null && seconds < 24 * 3600 ? seconds : null, scale };
}

/**
 * How long a recording of the detected type is, in seconds, or null when its container does not say. A WebM that
 * states its own duration says so in its segment info, counted in its own scale; one that does not — the streaming
 * container a browser records — is measured by its clusters: the time its last block starts, plus one frame. An Ogg's
 * last page counts its samples, an MP4's movie header its own duration, an MP3's frames sum to one, and a WAV's data
 * chunk divides by its byte rate.
 */
export function audioDuration(data: Buffer, mime: string): number | null {
  if (mime === 'audio/webm') {
    const { seconds, scale } = webmStatedDuration(data);
    if (seconds !== null) return seconds;
    let best = 0;
    for (let at = data.indexOf(clusterId); at >= 0; at = data.indexOf(clusterId, at + 4)) {
      const walk = walkWebmCluster(data, at + 4);
      if (walk) best = Math.max(best, walk.lastTime);
    }
    // The last block starts one frame before the recording ends: a frame a browser records is 20 milliseconds, and
    // the times the clusters carry are counted in the segment's own scale.
    const frame = 20_000_000 / scale;
    return best > 0 ? (best + frame) * scale / 1e9 : null;
  }
  if (mime === 'audio/ogg') {
    // Opus counts its granules at 48000 a second whatever it was encoded at; the first page says how many to skip.
    const last = data.lastIndexOf(oggSignature);
    if (last < 0 || last + 14 > data.length) return null;
    const granule = Number(data.readBigUInt64LE(last + 6));
    if (!granule) return null;
    const head = data.indexOf(opusHead);
    const skip = head >= 0 && head + 12 <= data.length ? data.readUInt16LE(head + 10) : 0;
    const seconds = (granule - skip) / 48000;
    return seconds > 0 ? seconds : null;
  }
  if (mime === 'audio/mp4') {
    const at = data.indexOf(Buffer.from('mvhd', 'latin1'));
    if (at < 0 || at + 8 > data.length) return null;
    // The header's own fields follow its version and flags: creation and modification first, then the timescale and
    // duration the movie counts its own time in — version 0 in 32 bits, version 1 in 64.
    const version = data[at + 4]!;
    if (version === 0) {
      if (at + 24 > data.length) return null;
      const timescale = data.readUInt32BE(at + 16), duration = data.readUInt32BE(at + 20);
      if (!timescale) return null;
      return duration > 0 ? duration / timescale : null;
    }
    if (version === 1) {
      if (at + 36 > data.length) return null;
      const timescale = data.readUInt32BE(at + 24), duration = Number(data.readBigUInt64BE(at + 28));
      if (!timescale) return null;
      return duration > 0 ? duration / timescale : null;
    }
    return null;
  }
  if (mime === 'audio/mpeg') {
    const start = mp3Start(data);
    if (start < 0) return null;
    let offset = start, duration = 0;
    while (offset + 4 <= data.length) {
      const frame = mp3FrameHeader(data, offset);
      if (!frame || offset + frame.bytes > data.length) break;
      duration += frame.duration; offset += frame.bytes;
    }
    return duration > 0 ? duration : null;
  }
  if (mime === 'audio/wav') {
    const facts = wavFacts(data);
    if (!facts || !facts.dataBytes) return null;
    return facts.dataBytes / facts.byteRate;
  }
  return null;
}
