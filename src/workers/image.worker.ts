import { fitPhotoCore, type FitOptions, type FitResult } from '../lib/imageCore';

type Request = { id: number; file: Blob; options: FitOptions };

self.onmessage = async (event: MessageEvent<Request>) => {
  const { id, file, options } = event.data;
  try {
    const result: FitResult = await fitPhotoCore(file, options, (message) => {
      self.postMessage({ id, type: 'progress', message });
    });
    self.postMessage({ id, type: 'result', result });
  } catch (error) {
    self.postMessage({
      id,
      type: 'error',
      message: error instanceof Error ? error.message : String(error),
    });
  }
};
