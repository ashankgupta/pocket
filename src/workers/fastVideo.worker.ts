import {
  ALL_FORMATS,
  BlobSource,
  BufferTarget,
  Conversion,
  Input,
  Mp4OutputFormat,
  Output,
  Quality,
} from 'mediabunny';

type Request = { id: number; file: Blob; targetBytes: number };

type Progress = { id: number; type: 'progress'; progress: number };
type Result = { id: number; type: 'result'; bytes: Uint8Array; width: number; height: number; attempts: number };
type Failure = { id: number; type: 'error'; message: string };

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

async function runOnce(
  file: Blob,
  bitrate: number,
  width: number,
  height: number,
  onProgress: (progress: number) => void,
) {
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  const target = new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat(), target });

  const conversion = await Conversion.init({
    input,
    output,
    tracks: 'primary',
    tags: {},
    video: {
      codec: 'avc',
      width,
      height,
      fit: 'contain',
      quality: new Quality({ bitrate }),
      hardwareAcceleration: 'no-preference',
      keyFrameInterval: 3,
    },
    audio: { quality: new Quality({ bitrate: 64_000 }) },
  });

  if (!conversion.isValid) {
    const reasons = conversion.discardedTracks.map((t) => t.reason).join(', ');
    throw new Error(`Fast mode cannot convert this video (${reasons || 'unsupported codec'}).`);
  }

  conversion.onProgress = (progress) => onProgress(progress);
  await conversion.execute();
  if (!target.buffer) throw new Error('Fast mode produced no output.');
  return new Uint8Array(target.buffer);
}

self.onmessage = async (event: MessageEvent<Request>) => {
  const { id, file, targetBytes } = event.data;
  const send = (message: Progress | Result | Failure) => self.postMessage(message);

  try {
    // Fail fast on browsers without WebCodecs H.264 support — caller falls back to Wasm.
    if (typeof VideoEncoder === 'undefined' || typeof VideoDecoder === 'undefined') {
      throw new Error('WebCodecs is not supported in this browser.');
    }

    const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
    const duration = await input.computeDuration();
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw new Error('No video track found.');
    const sourceWidth = await track.getDisplayWidth();
    const sourceHeight = await track.getDisplayHeight();

    const ratio = targetBytes / Math.max(file.size, 1);
    const scale = Math.min(1, Math.max(0.35, Math.sqrt(ratio) * 1.15));
    const width = even(sourceWidth * scale);
    const height = even(sourceHeight * scale);

    const totalBitrate = (targetBytes * 8) / Math.max(duration, 0.1);
    let bitrate = Math.max(150_000, Math.min(Math.floor(totalBitrate * 0.82), 12_000_000));

    send({ id, type: 'progress', progress: 0.01 });

    for (let attempt = 0; attempt < 2; attempt += 1) {
      // Each attempt owns half the progress bar.
      const base = attempt / 2;
      const bytes = await runOnce(file, bitrate, width, height, (progress) => {
        send({
          id,
          type: 'progress',
          progress: Math.min(0.98, base + progress / 2),
        });
      });
      send({ id, type: 'progress', progress: Math.min(0.98, (attempt + 1) / 2) });

      if (bytes.byteLength <= targetBytes) {
        send({ id, type: 'result', bytes, width, height, attempts: attempt + 1 });
        return;
      }
      // Still too big: halve the bitrate and shrink the frame once more.
      bitrate = Math.floor(bitrate * 0.55);
    }

    send({ id, type: 'error', message: 'Fast mode could not reach the target size.' });
  } catch (error) {
    send({
      id,
      type: 'error',
      message: error instanceof Error ? error.message : String(error),
    });
  }
};
