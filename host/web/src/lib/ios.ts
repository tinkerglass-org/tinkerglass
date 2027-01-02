/** iPhone, iPad, iPod: no browser there has WebUSB, every one is Safari underneath (iPadOS also says "Macintosh", but has touch). */
export const isIos = (): boolean => typeof navigator !== "undefined" &&
  (/iPhone|iPad|iPod/.test(navigator.userAgent) || /Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
