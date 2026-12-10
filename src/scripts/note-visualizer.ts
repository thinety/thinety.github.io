const NOTE_NAMES = ["A", "A#", "B", "C", "C#", "D", "D#", "E", "F", "F#", "G", "G#"] as const;

const NUM_NOTES = 88; // All standard piano keys: A0 (27.5 Hz) to C8

interface CameraState {
  x: number;
  y: number;
  scale: number;
  isDragging: boolean;
  lastMouseX: number;
  lastMouseY: number;
}

function getNoteLabel(index: number): string {
  const name = NOTE_NAMES[index % 12] ?? "?";
  const octave = Math.floor((index + 9) / 12);
  return `${name}${octave}`;
}

export class NoteVisualizer {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private audioCtx: AudioContext | null = null;
  private mediaStream: MediaStream | null = null;
  private rafId: number | null = null;
  private latestNotes: Float32Array = new Float32Array(NUM_NOTES);
  private smoothedNotes: Float32Array = new Float32Array(NUM_NOTES);
  private camera: CameraState = {
    x: 0,
    y: 0,
    scale: 1,
    isDragging: false,
    lastMouseX: 0,
    lastMouseY: 0,
  };

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const context = canvas.getContext("2d");
    if (!context) {
      throw new Error("Could not initialize 2D canvas context");
    }
    this.ctx = context;

    this.bindEvents();
    this.resizeCanvas();
    this.startRenderLoop();
  }

  public async startAudio(): Promise<void> {
    if (this.audioCtx) {
      await this.audioCtx.resume();
      return;
    }

    const audioCtx = new AudioContext({ sampleRate: 48000 });
    this.audioCtx = audioCtx;

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          // Keep sustained musical notes intact: these filters are intended
          // for speech and would remove or gate tonal content.
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      });
      this.mediaStream = stream;

      const source = audioCtx.createMediaStreamSource(stream);
      const wasmBytes = await fetch("/pkg/wasm_cqt_bg.wasm").then((response) => {
        if (!response.ok) {
          throw new Error(`Failed to load wasm: ${response.status}`);
        }
        return response.arrayBuffer();
      });

      await audioCtx.audioWorklet.addModule("/worklets/cqt-worklet.js");

      const cqtNode = new AudioWorkletNode(audioCtx, "cqt-processor", {
        processorOptions: {
          wasmBytes,
          sampleRate: audioCtx.sampleRate,
        },
      });

      cqtNode.port.onmessage = (event: MessageEvent<Float32Array>) => {
        if (event.data instanceof Float32Array && event.data.length === NUM_NOTES) {
          this.latestNotes = event.data;
        }
      };

      source.connect(cqtNode);
      // The worklet writes no output, but the node must be part of the graph
      // going to the destination or browsers are free to stop pulling it.
      cqtNode.connect(audioCtx.destination);

      await audioCtx.resume();
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  public destroy(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.mediaStream?.getTracks().forEach((track) => track.stop());
    this.mediaStream = null;
    void this.audioCtx?.close();
    this.audioCtx = null;
    window.removeEventListener("resize", this.resizeCanvas);
  }

  private bindEvents(): void {
    window.addEventListener("resize", this.resizeCanvas);

    this.canvas.addEventListener("pointerdown", (e: PointerEvent) => {
      this.camera.isDragging = true;
      this.camera.lastMouseX = e.clientX;
      this.camera.lastMouseY = e.clientY;
      this.canvas.style.cursor = "grabbing";
      this.canvas.setPointerCapture(e.pointerId);
    });

    this.canvas.addEventListener("pointermove", (e: PointerEvent) => {
      if (!this.camera.isDragging) return;
      this.camera.x += e.clientX - this.camera.lastMouseX;
      this.camera.y += e.clientY - this.camera.lastMouseY;
      this.camera.lastMouseX = e.clientX;
      this.camera.lastMouseY = e.clientY;
    });

    const endDrag = (e: PointerEvent) => {
      this.camera.isDragging = false;
      this.canvas.style.cursor = "grab";
      if (this.canvas.hasPointerCapture(e.pointerId)) {
        this.canvas.releasePointerCapture(e.pointerId);
      }
    };
    this.canvas.addEventListener("pointerup", endDrag);
    this.canvas.addEventListener("pointercancel", endDrag);

    this.canvas.addEventListener(
      "wheel",
      (e: WheelEvent) => {
        e.preventDefault();
        const zoomFactor = e.deltaY < 0 ? 1.1 : 0.9;
        const nextScale = Math.min(Math.max(this.camera.scale * zoomFactor, 0.2), 4.0);
        const actualFactor = nextScale / this.camera.scale;
        const rect = this.canvas.getBoundingClientRect();
        const mouseX = e.clientX - rect.left;
        const mouseY = e.clientY - rect.top;

        // Keep the world point under the cursor fixed while zooming.
        this.camera.x = mouseX - (mouseX - this.camera.x) * actualFactor;
        this.camera.y = mouseY - (mouseY - this.camera.y) * actualFactor;
        this.camera.scale = nextScale;
      },
      { passive: false },
    );
  }

  private resizeCanvas = (): void => {
    const dpr = window.devicePixelRatio || 1;
    const rect = this.canvas.getBoundingClientRect();
    this.canvas.width = Math.max(1, Math.round(rect.width * dpr));
    this.canvas.height = Math.max(1, Math.round(rect.height * dpr));
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  };

  private startRenderLoop(): void {
    const render = () => {
      this.drawFrame();
      this.rafId = requestAnimationFrame(render);
    };
    this.rafId = requestAnimationFrame(render);
  }

  private drawFrame(): void {
    const rect = this.canvas.getBoundingClientRect();
    const { ctx, camera, latestNotes, smoothedNotes } = this;

    ctx.save();
    ctx.clearRect(0, 0, rect.width, rect.height);
    ctx.translate(camera.x, camera.y);
    ctx.scale(camera.scale, camera.scale);

    const noteWidth = 28;
    const noteGap = 4;
    const maxBarHeight = 220;
    const baseY = 100;

    for (let i = 0; i < latestNotes.length; i++) {
      // Fast attack (0.6), smooth decay (0.82).
      const target = Math.min(1, (latestNotes[i] ?? 0) * 8.0);
      const current = smoothedNotes[i] ?? 0;
      const intensity = target > current ? current * 0.1 + target * 0.9 : current * 0.98;
      smoothedNotes[i] = intensity;

      const x = i * (noteWidth + noteGap);
      const isSharp = (NOTE_NAMES[i % 12] ?? "").includes("#");

      // Note energy bar.
      const barH = Math.max(8, intensity * maxBarHeight);
      ctx.fillStyle =
        intensity > 0.25
          ? `rgba(56, 189, 248, ${0.4 + intensity * 0.6})`
          : isSharp
            ? "#1e293b"
            : "#334155";
      ctx.beginPath();
      ctx.roundRect(x, baseY - barH, noteWidth, barH, 4);
      ctx.fill();

      // Note key pill.
      ctx.fillStyle = intensity > 0.3 ? "#38bdf8" : "#0f172a";
      ctx.strokeStyle = "#475569";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(x, baseY + 6, noteWidth, 26, 4);
      ctx.fill();
      ctx.stroke();

      // Note label distinguishes octaves (e.g., A3 vs. A4).
      ctx.fillStyle = intensity > 0.3 ? "#0f172a" : "#cbd5e1";
      ctx.font = "bold 10px monospace";
      ctx.textAlign = "center";
      ctx.fillText(getNoteLabel(i), x + noteWidth / 2, baseY + 23);
    }

    const PERFECT_FIFTH = 7;
    const MAJOR_THIRD = 4;
    const MINOR_THIRD = 3;
    const MAJOR_THIRD_X = 50 * 1;
    const MAJOR_THIRD_Y = 50 * (-1 / Math.sqrt(3));
    const MINOR_THIRD_X = 50 * -1;
    const MINOR_THIRD_Y = 50 * (-1 / Math.sqrt(3));
    const PERFECT_FIFTH_X = MAJOR_THIRD_X + MINOR_THIRD_X;
    const PERFECT_FIFTH_Y = MAJOR_THIRD_Y + MINOR_THIRD_Y;

    const drawNote = (note: number, x: number, y: number): void => {
      ctx.strokeStyle = "rgba(148, 163, 184, 0.2)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x + PERFECT_FIFTH_X, y + PERFECT_FIFTH_Y);
      ctx.moveTo(x, y);
      ctx.lineTo(x + MAJOR_THIRD_X, y + MAJOR_THIRD_Y);
      ctx.moveTo(x, y);
      ctx.lineTo(x + MINOR_THIRD_X, y + MINOR_THIRD_Y);
      ctx.stroke();

      let intensity = 0;
      for (let i = note % 12; i < NUM_NOTES; i += 12) {
        intensity = Math.max(intensity, smoothedNotes[i] ?? 0);
      }
      ctx.fillStyle = `rgba(56, 189, 248, ${Math.max(intensity - 0.3, 0) / 0.7})`;
      ctx.strokeStyle = "#475569";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(x, y, 20, 0, 2 * Math.PI);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = "#cbd5e1";
      ctx.font = "bold 10px monospace";
      ctx.textAlign = "center";
      ctx.fillText(getNoteLabel(note), x, y + 3);
    };

    const drawThirds = (third: number, dx: number, dy: number) => {
      const f = (note: number, x: number, y: number): void => {
        note += third;
        x += dx;
        y += dy;

        if (note >= NUM_NOTES) return;
        drawNote(note, x, y);

        return f(note, x, y);
      };
      return f;
    };
    const drawMajorThirds = drawThirds(MAJOR_THIRD, MAJOR_THIRD_X, MAJOR_THIRD_Y);
    const drawMinorThirds = drawThirds(MINOR_THIRD, MINOR_THIRD_X, MINOR_THIRD_Y);

    const drawTonnetz = (note: number, x: number, y: number): void => {
      if (note >= NUM_NOTES) return;
      drawNote(note, x, y);

      drawMajorThirds(note, x, y);
      drawMinorThirds(note, x, y);

      return drawTonnetz(note + PERFECT_FIFTH, x + PERFECT_FIFTH_X, y + PERFECT_FIFTH_Y);
    };

    drawTonnetz(0, 1400, 1000);

    ctx.restore();
  }
}
