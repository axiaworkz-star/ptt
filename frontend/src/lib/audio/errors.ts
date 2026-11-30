/** Thrown when a required Web Audio / browser API is missing. */
export class AudioUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AudioUnsupportedError';
  }
}
