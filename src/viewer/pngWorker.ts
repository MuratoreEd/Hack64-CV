// Turns a picture into a PNG. Off the page's own thread not just to keep it
// smooth: there the browser only encodes when it has nothing else to do, and
// next to a view that is always drawing, a 4K picture took seven seconds
// instead of a fifth of one.

self.onmessage = async (e: MessageEvent<{ id: number; picture: ImageBitmap }>) => {
  const { id, picture } = e.data;
  const post = (png: Blob | null): void => (self as unknown as Worker).postMessage({ id, png });
  try {
    const canvas = new OffscreenCanvas(picture.width, picture.height);
    canvas.getContext("2d")!.drawImage(picture, 0, 0);
    picture.close();
    post(await canvas.convertToBlob({ type: "image/png" }));
  } catch {
    post(null);
  }
};
