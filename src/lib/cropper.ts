interface CropState {
  zoom: number;
  x: number;
  y: number;
}

/** Drag/zoom crop shared by the Photo and Passport tools. */
export class Cropper {
  private bitmap: ImageBitmap | null = null;
  private url: string | null = null;
  private state: CropState = { zoom: 1, x: 0, y: 0 };
  private aspect: number | null = null;
  private lastW = 0;
  private lastH = 0;
  private dragging = false;
  private startX = 0;
  private startY = 0;
  private originX = 0;
  private originY = 0;

  constructor(
    private readonly frame: HTMLElement,
    private readonly image: HTMLImageElement,
    private readonly zoomInput: HTMLInputElement,
  ) {
    frame.addEventListener('pointerdown', (event) => {
      if (!this.bitmap) return;
      this.dragging = true;
      this.startX = event.clientX;
      this.startY = event.clientY;
      this.originX = this.state.x;
      this.originY = this.state.y;
      frame.setPointerCapture(event.pointerId);
    });
    frame.addEventListener('pointermove', (event) => {
      if (!this.dragging) return;
      this.state.x = this.originX + (event.clientX - this.startX);
      this.state.y = this.originY + (event.clientY - this.startY);
      this.draw();
    });
    const stop = () => { this.dragging = false; };
    frame.addEventListener('pointerup', stop);
    frame.addEventListener('pointercancel', stop);

    zoomInput.addEventListener('input', () => {
      if (!this.bitmap) return;
      const { w, h } = this.dims();
      const oldScale = this.baseScale() * this.state.zoom;
      const centreX = (w / 2 - this.state.x) / oldScale;
      const centreY = (h / 2 - this.state.y) / oldScale;
      this.state.zoom = Number(zoomInput.value);
      const newScale = this.baseScale() * this.state.zoom;
      this.state.x = w / 2 - centreX * newScale;
      this.state.y = h / 2 - centreY * newScale;
      this.draw();
    });
  }

  get ready(): boolean {
    return this.bitmap !== null;
  }

  get naturalWidth(): number {
    return this.bitmap?.width ?? 0;
  }

  get naturalHeight(): number {
    return this.bitmap?.height ?? 0;
  }

  /** null means the photo's own shape; otherwise width / height. */
  setAspect(value: number | null): void {
    this.aspect = value;
    this.applyAspect();
    this.reset();
  }

  private applyAspect(): void {
    const ratio = this.aspect ?? (this.bitmap ? this.bitmap.width / this.bitmap.height : 1);
    this.frame.style.aspectRatio = String(ratio);
  }

  async load(blob: Blob): Promise<void> {
    const bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' });
    this.bitmap?.close();
    this.bitmap = bitmap;
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = URL.createObjectURL(blob);
    this.image.src = this.url;
    this.applyAspect();
    requestAnimationFrame(() => this.draw());
  }

  close(): void {
    this.bitmap?.close();
    this.bitmap = null;
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = null;
    this.image.removeAttribute('src');
  }

  reset(): void {
    this.state = { zoom: 1, x: 0, y: 0 };
    this.zoomInput.value = '1';
    this.draw();
  }

  /** Re-centre after the crop frame changes size (for example, switching tools). */
  redraw(): void {
    this.draw();
  }

  private dims(): { w: number; h: number } {
    return {
      w: this.frame.clientWidth || this.lastW || 1,
      h: this.frame.clientHeight || this.lastH || 1,
    };
  }

  private baseScale(): number {
    if (!this.bitmap) return 1;
    const { w, h } = this.dims();
    return Math.max(w / this.bitmap.width, h / this.bitmap.height);
  }

  private draw(): void {
    if (!this.bitmap) return;
    const { w, h } = this.dims();
    if (this.frame.clientWidth > 0) {
      this.lastW = this.frame.clientWidth;
      this.lastH = this.frame.clientHeight;
    }
    const scale = this.baseScale() * this.state.zoom;
    const width = this.bitmap.width * scale;
    const height = this.bitmap.height * scale;

    if (width <= w) this.state.x = (w - width) / 2;
    else this.state.x = Math.min(0, Math.max(w - width, this.state.x));
    if (height <= h) this.state.y = (h - height) / 2;
    else this.state.y = Math.min(0, Math.max(h - height, this.state.y));

    this.image.style.width = `${width}px`;
    this.image.style.height = `${height}px`;
    this.image.style.transform = `translate(${this.state.x}px, ${this.state.y}px)`;
  }

  /** Export exactly what is inside the frame, at the requested pixel size. */
  render(targetWidth: number, targetHeight: number): Promise<Blob | null> {
    if (!this.bitmap) return Promise.resolve(null);
    const canvas = document.createElement('canvas');
    canvas.width = targetWidth;
    canvas.height = targetHeight;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) return Promise.resolve(null);

    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const { w, h } = this.dims();
    const scaleX = canvas.width / w;
    const scaleY = canvas.height / h;
    const scale = this.baseScale() * this.state.zoom;
    ctx.drawImage(
      this.bitmap,
      this.state.x * scaleX,
      this.state.y * scaleY,
      this.bitmap.width * scale * scaleX,
      this.bitmap.height * scale * scaleY,
    );
    return new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.95));
  }
}

/** Rotate a photo losslessly in orientation, but re-encode (which strips metadata). */
export async function rotateBlob(blob: Blob, degrees: number): Promise<Blob> {
  const bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' });
  const quarterTurn = Math.abs(degrees) % 180 === 90;
  const canvas = document.createElement('canvas');
  canvas.width = quarterTurn ? bitmap.height : bitmap.width;
  canvas.height = quarterTurn ? bitmap.width : bitmap.height;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) {
    bitmap.close();
    throw new Error('This browser cannot rotate the photo.');
  }
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.translate(canvas.width / 2, canvas.height / 2);
  ctx.rotate((degrees * Math.PI) / 180);
  ctx.drawImage(bitmap, -bitmap.width / 2, -bitmap.height / 2);
  bitmap.close();
  const result = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.95));
  if (!result) throw new Error('This browser cannot rotate the photo.');
  return result;
}
