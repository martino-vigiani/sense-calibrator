// Il quadrante di uno stick su canvas: disegna, non misura.

import { CENTERED_MAX, LSB_PCT } from '../calib/lattice.js';
import { RANGE_DEFAULTS } from '../calib/range-coverage.js';

// Calibrazione range: soglie e copertura in js/calib/range-coverage.js.
const RANGE_BINS = RANGE_DEFAULTS.bins;

const INK = '#14171a';
const GRID = '#d3d7d9';
const FACE = '#ffffff';
// Inchiostro di misura (--read in style.css): solo ciò che il controller dice.
const READ = '#0046b8';
const READ_RGB = '0,70,184';
// Anello di riferimento e punti del reticolo: 4.67:1 su bianco (WCAG 1.4.11),
// lo stesso valore di --edge in style.css. Il vecchio #c9c9c5 era 1.66:1, ed è
// proprio l'anello con cui l'utente confronta il punto.
const MID = '#6f7579';
// Zoom ×10 sul centro: a scala piena 1 LSB (0.784%) è meno di un pixel, e il
// passo tra "centrato" (0.555%) e "1 passo" (1.240%) non si vede. A ×10 il
// bordo del quadrante vale il 10% e il reticolo del byte diventa visibile.
export const DIAL_ZOOM = 10;
const TRAIL_LENGTH = 36;
const LSB = LSB_PCT / 100; // un passo del byte, in unità normalizzate

// Faccia del quadrante: disco bianco, cerchio e croce a metà corsa, bordo a
// inchiostro e 36 tacche fuori dal bordo, una per settore del range (10°).
// Nel range il bordo resta chiaro: lì sopra si leggono i settori mancanti.
function drawFace(ctx, c, R, rim = INK) {
  ctx.fillStyle = FACE;
  ctx.beginPath(); ctx.arc(c, c, R, 0, 2 * Math.PI); ctx.fill();
  ctx.strokeStyle = GRID;
  ctx.lineWidth = 1;
  ctx.beginPath(); ctx.arc(c, c, R / 2, 0, 2 * Math.PI); ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(c - R, c); ctx.lineTo(c + R, c);
  ctx.moveTo(c, c - R); ctx.lineTo(c, c + R);
  ctx.stroke();
  ctx.strokeStyle = MID;
  ctx.beginPath();
  for (let i = 0; i < 36; i++) {
    const a = i * Math.PI / 18, cos = Math.cos(a), sin = Math.sin(a);
    const len = i % 9 ? 5 : 9;
    ctx.moveTo(c + cos * (R + 3), c + sin * (R + 3));
    ctx.lineTo(c + cos * (R + 3 + len), c + sin * (R + 3 + len));
  }
  ctx.stroke();
  ctx.strokeStyle = rim;
  ctx.lineWidth = 1.5;
  ctx.beginPath(); ctx.arc(c, c, R, 0, 2 * Math.PI); ctx.stroke();
  ctx.lineWidth = 1;
}

export class StickDial {
  constructor(canvas, { traceMode = false, dotRadius = 6 } = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.traceMode = traceMode;
    this.dotRadius = dotRadius;
    this.target = null; // {x, y} normalizzato: anello bersaglio per il wizard
    this.trail = [];
    this.still = 0;      // push consecutivi con la stessa posizione
    this.dirty = true;   // il canvas non mostra ancora lo stato corrente
    canvas.addEventListener('contextrestored', () => { this.dirty = true; });
    // In traceMode i massimi per settore arrivano dal tracker del range
    // (range-coverage.js), alimentato dagli input report: il quadrante li
    // disegna soltanto.
    this.bins = new Array(RANGE_BINS).fill(0);
    this.x = 0;
    this.y = 0;
    this.size = canvas.width; // dimensione logica dal markup, letta una volta sola
    this.dpr = 0;
    this.applyDpr();
  }

  // Rialloca il backing store al devicePixelRatio corrente. Va richiamata
  // quando il DPR cambia (finestra spostata su un monitor con densità diversa,
  // zoom del browser): senza, il canvas resta scalato per il vecchio DPR e i
  // quadranti restano sfocati fino a un reload.
  applyDpr() {
    const dpr = window.devicePixelRatio || 1;
    if (dpr === this.dpr) return false;
    this.dpr = dpr;
    // assegnare width/height azzera lo stato del contesto, trasformazione inclusa
    this.canvas.width = this.size * dpr;
    this.canvas.height = this.size * dpr;
    this.ctx.setTransform(1, 0, 0, 1, 0, 0);
    this.ctx.scale(dpr, dpr);
    this.dirty = true;
    return true;
  }

  setZoom(zoom) {
    this.zoom = zoom;
    this.dirty = true;
  }

  clearTrail() {
    this.trail = [];
    this.still = 0;
    this.dirty = true;
  }

  push(x, y) {
    // A stick fermo la scia si accorcia ancora per TRAIL_LENGTH frame, poi il
    // disegno non cambia più.
    this.still = x === this.x && y === this.y ? this.still + 1 : 0;
    if (this.still <= TRAIL_LENGTH) this.dirty = true;
    this.x = x;
    this.y = y;
    if (!this.traceMode) {
      this.trail.push({ x, y });
      if (this.trail.length > TRAIL_LENGTH) this.trail.shift();
    }
  }

  drawIfChanged() {
    if (!this.dirty) return;
    this.dirty = false;
    this.draw();
  }

  draw() {
    const { ctx, size } = this;
    const c = size / 2;
    const R = size / 2 - 14;
    ctx.clearRect(0, 0, size, size);
    if (this.zoom > 1) { this.drawZoomed(c, R); return; }

    drawFace(ctx, c, R, this.traceMode ? GRID : INK);

    // anello deadzone 5% di riferimento
    ctx.strokeStyle = MID;
    ctx.setLineDash([3, 4]);
    ctx.beginPath(); ctx.arc(c, c, R * 0.05 + 3, 0, 2 * Math.PI); ctx.stroke();
    ctx.setLineDash([]);

    if (this.traceMode) {
      // poligono dei massimi raggiunti
      ctx.beginPath();
      for (let i = 0; i < RANGE_BINS; i++) {
        const ang = (i + 0.5) / RANGE_BINS * 2 * Math.PI - Math.PI;
        const r = Math.min(this.bins[i], 1.05) * R;
        const px = c + Math.cos(ang) * r;
        const py = c + Math.sin(ang) * r;
        i === 0 ? ctx.moveTo(px, py) : ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.fillStyle = `rgba(${READ_RGB},0.1)`;
      ctx.fill();
      ctx.strokeStyle = READ;
      ctx.lineWidth = 1.5;
      ctx.stroke();
      // I settori corti del Range restano distinguibili anche senza colore:
      // archi tratteggiati sul bordo, alla stessa soglia del tracker. Nel
      // controllo dopo rangeEnd non c'è una checklist di calibrazione.
      if (this.shortBins?.length) {
        ctx.strokeStyle = '#8a4b00';
        ctx.lineWidth = 3;
        ctx.setLineDash([3, 3]);
        for (const bin of this.shortBins) {
          const from = bin / RANGE_BINS * 2 * Math.PI - Math.PI;
          ctx.beginPath();
          ctx.arc(c, c, R, from + 0.01, from + 2 * Math.PI / RANGE_BINS - 0.01);
          ctx.stroke();
        }
        ctx.setLineDash([]);
      }
    } else {
      // scia
      for (let i = 1; i < this.trail.length; i++) {
        const a = this.trail[i - 1];
        const b = this.trail[i];
        ctx.strokeStyle = `rgba(${READ_RGB},${(i / this.trail.length) * 0.45})`;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(c + a.x * R, c + a.y * R);
        ctx.lineTo(c + b.x * R, c + b.y * R);
        ctx.stroke();
      }
    }

    // anello bersaglio (wizard)
    if (this.target) {
      ctx.strokeStyle = INK;
      ctx.lineWidth = 1.5;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.arc(c + this.target.x * R, c + this.target.y * R, this.dotRadius + 6, 0, 2 * Math.PI);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // punto corrente
    ctx.fillStyle = READ;
    ctx.beginPath();
    ctx.arc(c + this.x * R, c + this.y * R, this.dotRadius, 0, 2 * Math.PI);
    ctx.fill();
  }

  // Vista ×10 (solo quadranti principali): bordo = 10% di offset, anello
  // tratteggiato = CENTERED_MAX (il confine del verdetto "Centered"), punti =
  // i valori che il byte può davvero assumere vicino al centro. Il punto a
  // riposo cade su uno dei quattro punti interni (0.555%) o su un gradino
  // fuori dall'anello (1.240%): è la quantizzazione che il numero nasconde.
  drawZoomed(c, R) {
    const { ctx } = this;
    const k = DIAL_ZOOM * R; // px per unità normalizzata
    drawFace(ctx, c, R);

    ctx.fillStyle = MID;
    for (let i = -4; i < 4; i++) {
      for (let j = -4; j < 4; j++) {
        ctx.beginPath();
        ctx.arc(c + (i + 0.5) * LSB * k, c + (j + 0.5) * LSB * k, 1.3, 0, 2 * Math.PI);
        ctx.fill();
      }
    }
    ctx.strokeStyle = MID;
    ctx.setLineDash([3, 3]);
    ctx.beginPath(); ctx.arc(c, c, (CENTERED_MAX / 100) * k, 0, 2 * Math.PI); ctx.stroke();
    ctx.setLineDash([]);

    // Fuori scala il punto resta sul bordo, nella sua direzione: si vede da
    // che parte è, non dove. La scia è ritagliata al cerchio.
    const clampToRim = (x, y) => {
      const r = Math.hypot(x, y) * DIAL_ZOOM;
      const f = r > 1 ? 1 / r : 1;
      return [c + x * k * f, c + y * k * f];
    };
    ctx.save();
    ctx.beginPath(); ctx.arc(c, c, R, 0, 2 * Math.PI); ctx.clip();
    for (let i = 1; i < this.trail.length; i++) {
      const a = this.trail[i - 1];
      const b = this.trail[i];
      ctx.strokeStyle = `rgba(${READ_RGB},${(i / this.trail.length) * 0.45})`;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(c + a.x * k, c + a.y * k);
      ctx.lineTo(c + b.x * k, c + b.y * k);
      ctx.stroke();
    }
    ctx.restore();

    const [px, py] = clampToRim(this.x, this.y);
    ctx.fillStyle = READ;
    ctx.beginPath();
    ctx.arc(px, py, this.dotRadius, 0, 2 * Math.PI);
    ctx.fill();

    ctx.fillStyle = INK;
    ctx.font = '500 13px Archivo, Arial, sans-serif';
    ctx.textAlign = 'right';
    ctx.fillText('×10 · edge 10%', c + R + 14, 11);
    ctx.textAlign = 'start';
  }
}
