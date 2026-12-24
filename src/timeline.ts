import { RATE_UNITS } from './evidence';
import type { EngineId, Session } from './types';
export class Timeline {
  private window?: [number, number];
  private drag?: { from: number; canvas: HTMLCanvasElement };
  private session?: Session;
  private selected?: number;
  private lastDraw = -Infinity;
  constructor(
    private canvases: Map<EngineId, HTMLCanvasElement>,
    private changed: () => void,
  ) {
    for (const canvas of canvases.values()) {
      canvas.addEventListener('pointerdown', event => {
        if (!this.session || ['running', 'paused', 'initialising'].includes(this.session.status)) return;
        const x = event.clientX - canvas.getBoundingClientRect().left;
        this.drag = { from: x, canvas };
        canvas.setPointerCapture(event.pointerId);
      });
      canvas.addEventListener('pointerup', event => {
        if (!this.drag || this.drag.canvas !== canvas) return;
        const x = event.clientX - canvas.getBoundingClientRect().left,
          [a, b] = this.range(),
          width = canvas.getBoundingClientRect().width;
        if (Math.abs(x - this.drag.from) > 10)
          this.window = [
            a + (Math.min(x, this.drag.from) / width) * (b - a),
            a + (Math.max(x, this.drag.from) / width) * (b - a),
          ];
        this.drag = undefined;
        this.lastDraw = -Infinity;
        this.changed();
      });
      canvas.addEventListener('dblclick', () => this.reset());
    }
  }
  reset(): void {
    this.window = undefined;
    this.lastDraw = -Infinity;
    this.changed();
  }
  invalidate(): void {
    this.lastDraw = -Infinity;
  }
  range(): [number, number] {
    const s = this.session;
    return (
      this.window || [
        s ? Date.parse(s.startedAt) : 0,
        s
          ? Math.max(Date.parse(s.startedAt) + 1000, Date.parse(s.startedAt) + s.wallDurationMs, s.lastHeartbeatAt || 0)
          : 1000,
      ]
    );
  }
  update(session: Session, selected?: number, force = false): void {
    if (this.session?.id !== session.id) {
      this.window = undefined;
      this.lastDraw = -Infinity;
    }
    this.session = session;
    if (selected !== this.selected) {
      this.selected = selected;
      this.lastDraw = -Infinity;
    }
    if (document.hidden || (!force && performance.now() - this.lastDraw < 5000)) return;
    this.lastDraw = performance.now();
    const [start, end] = this.range(),
      span = end - start,
      style = getComputedStyle(document.documentElement);
    for (const [id, canvas] of this.canvases) {
      if (!session.config.engines.includes(id) || !canvas.offsetWidth) continue;
      const width = Math.max(1, Math.round(canvas.clientWidth)),
        height = Math.max(40, Math.round(canvas.clientHeight)),
        ratio = Math.min(devicePixelRatio || 1, 2);
      canvas.width = width * ratio;
      canvas.height = height * ratio;
      const ctx = canvas.getContext('2d')!;
      ctx.scale(ratio, ratio);
      ctx.clearRect(0, 0, width, height);
      const mins = new Float64Array(width).fill(Infinity),
        maxs = new Float64Array(width).fill(-Infinity);
      const baseline = session.evidence?.baselines[session.phase]?.[id] || 0;
      let peak = baseline ? 120 : 1;
      for (const bucket of session.evidence?.samples || []) {
        const t0 = bucket.fromAt || Date.parse(session.startedAt) + bucket.from,
          t1 = bucket.toAt || Date.parse(session.startedAt) + bucket.to;
        if (t1 < start || t0 > end) continue;
        const ref = session.evidence?.baselines[bucket.phase]?.[id] || baseline;
        const low = bucket.percentMin?.[id] ?? ((bucket.min[id] || 0) / (ref || 1)) * (ref ? 100 : 1),
          high = bucket.percentMax?.[id] ?? ((bucket.max[id] || 0) / (ref || 1)) * (ref ? 100 : 1);
        const x0 = Math.max(0, Math.floor(((t0 - start) / span) * width)),
          x1 = Math.min(width - 1, Math.ceil(((t1 - start) / span) * width));
        for (let x = x0; x <= x1; x++) {
          mins[x] = Math.min(mins[x], low);
          maxs[x] = Math.max(maxs[x], high);
        }
        peak = Math.max(peak, high);
      }
      // The top 16px stays free for the unit label and anomaly markers.
      const y = (rate: number) => height - 6 - (Math.min(peak, Math.max(0, rate)) / peak) * Math.max(8, height - 22);
      ctx.fillStyle = style.getPropertyValue('--state-warn-bg');
      for (const gap of session.gaps) {
        const a = Date.parse(gap.startedAt),
          b = Date.parse(gap.endedAt || new Date(session.lastHeartbeatAt || end).toISOString());
        const x = ((a - start) / span) * width,
          dx = ((b - a) / span) * width;
        if (b >= start && a <= end)
          ctx.fillRect(Math.max(0, x), 0, Math.max(2, Math.min(width, x + dx) - Math.max(0, x)), height);
      }
      if (baseline) {
        ctx.strokeStyle = style.getPropertyValue('--line');
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(0, y(100));
        ctx.lineTo(width, y(100));
        ctx.stroke();
        ctx.setLineDash([]);
      }
      ctx.strokeStyle = style.getPropertyValue('--accent');
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      for (let x = 0; x < width; x++)
        if (Number.isFinite(mins[x])) {
          ctx.moveTo(x, y(mins[x]));
          ctx.lineTo(x, y(maxs[x]) + 1);
        }
      ctx.stroke();
      for (const anomaly of session.anomalies || []) {
        if (anomaly.engine && anomaly.engine !== id) continue;
        const x = ((anomaly.t - start) / span) * width;
        if (x < 0 || x > width) continue;
        ctx.fillStyle = style.getPropertyValue(anomaly.severity === 'critical' ? '--state-crit' : '--state-warn');
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x - 4, 8);
        ctx.lineTo(x + 4, 8);
        ctx.fill();
      }
      ctx.strokeStyle = style.getPropertyValue('--state-info');
      for (const mark of session.marks || []) {
        const x = ((mark.t - start) / span) * width;
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, height);
        ctx.stroke();
        ctx.fillText('⚑', x + 2, 12);
      }
      if (this.selected) {
        const x = ((this.selected - start) / span) * width;
        ctx.strokeStyle = style.getPropertyValue('--ink');
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, height);
        ctx.stroke();
      }
      // Top-right, clear of the lane label and the plotted rate near the baseline.
      ctx.fillStyle = style.getPropertyValue('--muted');
      ctx.font = '12px sans-serif';
      ctx.textAlign = 'right';
      ctx.fillText(baseline ? '100%' : RATE_UNITS[id], width - 6, 12);
      ctx.textAlign = 'left';
    }
    document.getElementById('timeline-range')!.textContent =
      `${new Date(start).toLocaleTimeString()} – ${new Date(end).toLocaleTimeString()}`;
    document.getElementById('timeline-reset')!.hidden = !this.window;
  }
}
