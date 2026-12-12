export function screenshot(canvas: Pick<HTMLCanvasElement, "toBlob">): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error("Cannot capture a screenshot.")), "image/png");
  });
}

export interface Recording {
  ended: Promise<Blob>;
  stop: () => void;
}

export function recordCanvas(canvas: Pick<HTMLCanvasElement, "captureStream">): Recording {
  if (typeof MediaRecorder === "undefined" || !canvas.captureStream)
    throw new Error("This browser cannot record canvas video. Use Chrome or Edge.");
  const mimeType = ["video/webm;codecs=vp8", "video/webm;codecs=vp9", "video/webm", "video/mp4"]
    .find((type) => MediaRecorder.isTypeSupported(type));
  if (!mimeType) throw new Error("This browser has no supported video recording format.");
  const stream = canvas.captureStream();
  const cleanup = () => stream.getTracks().forEach((track) => track.stop());
  try {
    const recorder = new MediaRecorder(stream, { mimeType });
    const chunks: Blob[] = [];
    let failure: Error | undefined;
    const ended = new Promise<Blob>((resolve, reject) => {
      recorder.ondataavailable = ({ data }) => { if (data.size) chunks.push(data); };
      recorder.onerror = () => { failure = new Error("Video recording failed."); };
      recorder.onstop = () => {
        cleanup();
        if (failure) reject(failure);
        else if (!chunks.length) reject(new Error("The recording contains no video."));
        else resolve(new Blob(chunks, { type: recorder.mimeType }));
      };
    });
    recorder.start(1000);
    return { ended, stop: () => { if (recorder.state !== "inactive") recorder.stop(); } };
  } catch (e) {
    cleanup();
    throw e;
  }
}

export function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
