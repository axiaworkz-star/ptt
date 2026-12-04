/** Audio input device enumeration and hot-plug subscription (guarded). */

/** List available audio input devices; empty when the API is unavailable. */
export async function listAudioInputs(): Promise<MediaDeviceInfo[]> {
  if (typeof navigator === 'undefined') {
    return [];
  }
  const mediaDevices: MediaDevices | undefined = navigator.mediaDevices;
  if (!mediaDevices || typeof mediaDevices.enumerateDevices !== 'function') {
    return [];
  }
  try {
    const devices = await mediaDevices.enumerateDevices();
    return devices.filter((device) => device.kind === 'audioinput');
  } catch {
    return [];
  }
}

/** Subscribe to device add/remove events; returns a no-op when unsupported. */
export function subscribeDeviceChange(cb: () => void): () => void {
  if (typeof navigator === 'undefined') {
    return () => undefined;
  }
  const mediaDevices: MediaDevices | undefined = navigator.mediaDevices;
  if (!mediaDevices || typeof mediaDevices.addEventListener !== 'function') {
    return () => undefined;
  }
  const handler = (): void => cb();
  mediaDevices.addEventListener('devicechange', handler);
  return () => {
    mediaDevices.removeEventListener('devicechange', handler);
  };
}
