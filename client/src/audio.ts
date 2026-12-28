// All game audio is made in the browser with the Web Audio API: no sound files,
// nothing to license, and nothing extra to download inside Discord.
//
// Browsers only allow sound after the player touches the page, so start() is
// called from the first tap, click or key press.

type Note = number; // MIDI note number

const midi = (n: Note) => 440 * Math.pow(2, (n - 69) / 12);

function makeNoise(ctx: BaseAudioContext): AudioBuffer {
  const len = ctx.sampleRate;
  const b = ctx.createBuffer(1, len, ctx.sampleRate);
  const d = b.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
  return b;
}
function synthNoise(ctx: BaseAudioContext, dest: AudioNode, noise: AudioBuffer, at: number, dur: number, gain: number, type: BiquadFilterType, freq: number, endFreq = freq, q = 1) {
  const src = ctx.createBufferSource();
  src.buffer = noise;
  const filt = ctx.createBiquadFilter();
  filt.type = type; filt.Q.value = q;
  filt.frequency.setValueAtTime(freq, at);
  filt.frequency.exponentialRampToValueAtTime(Math.max(30, endFreq), at + dur);
  const g = ctx.createGain();
  g.gain.setValueAtTime(gain, at);
  g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
  src.connect(filt).connect(g).connect(dest);
  src.start(at, Math.random() * 0.5, dur + 0.05);
}
function synthTone(ctx: BaseAudioContext, dest: AudioNode, at: number, dur: number, gain: number, type: OscillatorType, f0: number, f1 = f0) {
  const o = ctx.createOscillator();
  o.type = type;
  o.frequency.setValueAtTime(f0, at);
  if (f1 !== f0) o.frequency.exponentialRampToValueAtTime(Math.max(20, f1), at + dur);
  const g = ctx.createGain();
  g.gain.setValueAtTime(0.0001, at);
  g.gain.exponentialRampToValueAtTime(gain, at + 0.005);
  g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
  o.connect(g).connect(dest);
  o.start(at);
  o.stop(at + dur + 0.02);
}

/** Sounds that play often are rendered once into buffers, so a dogfight doesn't build hundreds of audio nodes a second. */
const BAKED: Record<string, { dur: number; make: (c: BaseAudioContext, d: AudioNode, n: AudioBuffer) => void }> = {
  gun: { dur: 0.12, make: (c, d, n) => { synthNoise(c, d, n, 0, 0.07, 0.35, "bandpass", 1800, 700, 0.9); synthTone(c, d, 0, 0.05, 0.12, "square", 180, 90); } },
  hit: { dur: 0.1, make: (c, d) => synthTone(c, d, 0, 0.06, 0.12, "triangle", 1250, 1500) },
  hurt: { dur: 0.18, make: (c, d, n) => { synthNoise(c, d, n, 0, 0.12, 0.45, "lowpass", 900, 200); synthTone(c, d, 0, 0.12, 0.2, "sine", 140, 70); } },
  boom: { dur: 1.25, make: (c, d, n) => { synthNoise(c, d, n, 0, 1.1, 0.9, "lowpass", 2400, 60); synthTone(c, d, 0, 0.6, 0.5, "sine", 110, 35); } },
  kick: { dur: 0.22, make: (c, d) => synthTone(c, d, 0, 0.18, 0.5, "sine", 150, 45) },
  snare: { dur: 0.18, make: (c, d, n) => synthNoise(c, d, n, 0, 0.14, 0.22, "bandpass", 1800) },
  hat: { dur: 0.06, make: (c, d, n) => synthNoise(c, d, n, 0, 0.04, 0.06, "highpass", 7000) },
};
const MAX_GUN_SOUNDS_PER_SEC = 24; // everyone's guns together

/** A plane somebody else is flying, as heard from the camera. */
export interface HeardPlane { id: number; x: number; y: number; z: number; vx: number; vy: number; vz: number }
export interface Listener { x: number; y: number; z: number; vx: number; vy: number; vz: number; rx: number; ry: number; rz: number }

const VOICES = 3; // engine sounds for the three nearest planes
const HEAR_RANGE = 650; // metres
const SOUND_SPEED = 340; // m/s, for the doppler pitch shift

interface Voice { id: number; osc: OscillatorNode[]; filter: BiquadFilterNode; gain: GainNode; pan: StereoPannerNode }

export interface AudioSettings { music: number; sfx: number; muted: boolean }

export class GameAudio {
  settings: AudioSettings = { music: 0.45, sfx: 0.8, muted: false };
  private ctx: AudioContext | null = null;
  private master!: GainNode;
  private musicBus!: GainNode;
  private sfxBus!: GainNode;
  private noise!: AudioBuffer;
  // engine
  private engOsc: OscillatorNode[] = [];
  private engFilter!: BiquadFilterNode;
  private engGain!: GainNode;
  // music
  private voices: Voice[] = [];
  private baked: Record<string, AudioBuffer> = {};
  private gunBudget = MAX_GUN_SOUNDS_PER_SEC;
  private gunBudgetAt = 0;
  private musicTimer = 0;
  private nextNoteTime = 0;
  private step = 0;
  /** 0 = calm lobby loop, 1 = full match loop with drums */
  intensity = 0;

  get ready() { return this.ctx !== null && this.ctx.state === "running"; }

  start() {
    if (this.ctx) { if (this.ctx.state === "suspended") void this.ctx.resume(); return; }
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    this.ctx = ctx;
    this.master = ctx.createGain();
    // a gentle limiter so a busy dogfight never clips
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -12; comp.ratio.value = 6;
    this.master.connect(comp).connect(ctx.destination);
    this.musicBus = ctx.createGain();
    this.sfxBus = ctx.createGain();
    this.musicBus.connect(this.master);
    this.sfxBus.connect(this.master);
    this.apply();

    const len = ctx.sampleRate;
    this.noise = ctx.createBuffer(1, len, ctx.sampleRate);
    const d = this.noise.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;

    // engine: two detuned saws through a low-pass filter
    this.engFilter = ctx.createBiquadFilter();
    this.engFilter.type = "lowpass";
    this.engFilter.frequency.value = 400;
    this.engGain = ctx.createGain();
    this.engGain.gain.value = 0;
    this.engFilter.connect(this.engGain).connect(this.sfxBus);
    for (const detune of [-8, 9]) {
      const o = ctx.createOscillator();
      o.type = "sawtooth";
      o.frequency.value = 70;
      o.detune.value = detune;
      o.connect(this.engFilter);
      o.start();
      this.engOsc.push(o);
    }

    // other planes: a small pool of engine voices, each with its own volume, pan and pitch
    for (let i = 0; i < VOICES; i++) {
      const filter = ctx.createBiquadFilter();
      filter.type = "lowpass";
      filter.frequency.value = 900;
      const gain = ctx.createGain();
      gain.gain.value = 0;
      const pan = ctx.createStereoPanner();
      filter.connect(gain).connect(pan).connect(this.sfxBus);
      const osc = [-6, 7].map((detune, k) => {
        const o = ctx.createOscillator();
        o.type = k === 0 ? "sawtooth" : "square";
        o.frequency.value = 80;
        o.detune.value = detune;
        o.connect(filter);
        o.start();
        return o;
      });
      this.voices.push({ id: -1, osc, filter, gain, pan });
    }

    void this.bake(ctx.sampleRate);
    this.nextNoteTime = ctx.currentTime + 0.1;
    this.musicTimer = window.setInterval(() => this.scheduleMusic(), 50);
  }

  apply() {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    this.master.gain.setTargetAtTime(this.settings.muted ? 0 : 1, t, 0.05);
    this.musicBus.gain.setTargetAtTime(this.settings.music * 0.5, t, 0.05);
    this.sfxBus.gain.setTargetAtTime(this.settings.sfx, t, 0.05);
  }

  // ---------- engine ----------
  engine(speed: number, boosting: boolean, flying: boolean) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    const f = 52 + speed * 0.55 + (boosting ? 18 : 0);
    for (const o of this.engOsc) o.frequency.setTargetAtTime(f, t, 0.15);
    this.engFilter.frequency.setTargetAtTime(boosting ? 1500 : 650, t, 0.2);
    this.engGain.gain.setTargetAtTime(flying ? (boosting ? 0.16 : 0.1) : 0, t, 0.25);
  }

  /**
   * Engines of other planes: louder and brighter as they close in, panned left or
   * right, and pitched up while approaching and down as they fly away.
   */
  otherPlanes(planes: HeardPlane[], l: Listener) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    const near = planes
      .map((p) => ({ p, d: Math.hypot(p.x - l.x, p.y - l.y, p.z - l.z) }))
      .filter((e) => e.d < HEAR_RANGE)
      .sort((a, b) => a.d - b.d)
      .slice(0, VOICES);
    // keep a plane on the voice it already had, so its sound doesn't jump
    const free = this.voices.filter((v) => !near.some((e) => e.p.id === v.id));
    for (const e of near) {
      let v = this.voices.find((x) => x.id === e.p.id);
      if (!v) { v = free.shift(); if (!v) continue; v.id = e.p.id; }
      const { p, d } = e;
      const ux = (p.x - l.x) / (d || 1), uy = (p.y - l.y) / (d || 1), uz = (p.z - l.z) / (d || 1);
      // closing speed along the line between you: positive when coming together
      const closing = (l.vx - p.vx) * ux + (l.vy - p.vy) * uy + (l.vz - p.vz) * uz;
      const doppler = SOUND_SPEED / (SOUND_SPEED - Math.max(-250, Math.min(250, closing)));
      const speed = Math.hypot(p.vx, p.vy, p.vz);
      const f = (55 + speed * 0.5) * doppler;
      for (const o of v.osc) o.frequency.setTargetAtTime(f, t, 0.08);
      const near01 = Math.max(0, 1 - d / HEAR_RANGE);
      v.gain.gain.setTargetAtTime(0.18 * near01 * near01, t, 0.08);
      v.filter.frequency.setTargetAtTime(400 + 1800 * near01, t, 0.1);
      const side = ux * l.rx + uy * l.ry + uz * l.rz; // -1 left .. 1 right
      v.pan.pan.setTargetAtTime(Math.max(-0.9, Math.min(0.9, side)), t, 0.08);
    }
    for (const v of free) { v.id = -1; v.gain.gain.setTargetAtTime(0, t, 0.2); }
  }

  private async bake(rate: number) {
    for (const [name, b] of Object.entries(BAKED)) {
      try {
        const off = new OfflineAudioContext(1, Math.ceil(b.dur * rate), rate);
        b.make(off, off.destination, makeNoise(off));
        this.baked[name] = await off.startRendering();
      } catch { /* fall back to building the sound live */ }
    }
  }

  /** Play a baked sound: two audio nodes instead of six. Returns false if it isn't baked yet. */
  private play(name: string, gain: number, bus: GainNode = this.sfxBus, at = this.ctx!.currentTime, rate = 1): boolean {
    const buf = this.baked[name];
    if (!buf) return false;
    const src = this.ctx!.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = rate;
    const g = this.ctx!.createGain();
    g.gain.value = gain;
    src.connect(g).connect(bus);
    src.start(at);
    return true;
  }

  // ---------- one-shots ----------
  private noiseBurst(at: number, dur: number, gain: number, type: BiquadFilterType, freq: number, endFreq = freq, q = 1) {
    const ctx = this.ctx!;
    const src = ctx.createBufferSource();
    src.buffer = this.noise;
    src.playbackRate.value = 0.8 + Math.random() * 0.4;
    const filt = ctx.createBiquadFilter();
    filt.type = type; filt.Q.value = q;
    filt.frequency.setValueAtTime(freq, at);
    filt.frequency.exponentialRampToValueAtTime(Math.max(30, endFreq), at + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(gain, at);
    g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
    src.connect(filt).connect(g).connect(this.sfxBus);
    src.start(at, Math.random() * 0.5, dur + 0.05);
  }

  private tone(at: number, dur: number, gain: number, type: OscillatorType, f0: number, f1 = f0, bus: GainNode = this.sfxBus) {
    const ctx = this.ctx!;
    const o = ctx.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(f0, at);
    if (f1 !== f0) o.frequency.exponentialRampToValueAtTime(Math.max(20, f1), at + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, at);
    g.gain.exponentialRampToValueAtTime(gain, at + 0.005);
    g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
    o.connect(g).connect(bus);
    o.start(at);
    o.stop(at + dur + 0.02);
  }

  /** distance in metres; 0 for your own guns */
  gun(distance = 0) {
    if (!this.ctx) return;
    const v = distance === 0 ? 1 : Math.max(0, 1 - distance / 650) * 0.6;
    if (v < 0.03) return;
    // cap how many gunshots play at once; your own always get through
    const now = this.ctx.currentTime;
    this.gunBudget = Math.min(MAX_GUN_SOUNDS_PER_SEC, this.gunBudget + (now - this.gunBudgetAt) * MAX_GUN_SOUNDS_PER_SEC);
    this.gunBudgetAt = now;
    if (distance !== 0 && this.gunBudget < 1) return;
    this.gunBudget -= 1;
    if (this.play("gun", v, this.sfxBus, now, 0.92 + Math.random() * 0.16)) return;
    const t = now;
    this.noiseBurst(t, 0.07, 0.35 * v, "bandpass", 1800, 700, 0.9);
    this.tone(t, 0.05, 0.12 * v, "square", 180, 90);
  }

  /** your bullets landed */
  hitConfirm() {
    if (!this.ctx) return;
    if (this.play("hit", 1)) return;
    const t = this.ctx.currentTime;
    this.tone(t, 0.06, 0.12, "triangle", 1250, 1500);
  }

  /** you got hit */
  hurt() {
    if (!this.ctx) return;
    if (this.play("hurt", 1)) return;
    const t = this.ctx.currentTime;
    this.noiseBurst(t, 0.12, 0.45, "lowpass", 900, 200);
    this.tone(t, 0.12, 0.2, "sine", 140, 70);
  }

  explosion(distance: number) {
    if (!this.ctx) return;
    const v = Math.max(0.12, 1 - distance / 1200);
    if (this.play("boom", v, this.sfxBus, this.ctx.currentTime, 0.9 + Math.random() * 0.2)) return;
    const t = this.ctx.currentTime;
    this.noiseBurst(t, 1.1, 0.9 * v, "lowpass", 2400, 60);
    this.tone(t, 0.6, 0.5 * v, "sine", 110, 35);
  }

  /** a kill you scored */
  killChime() {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    [76, 79, 84].forEach((n, i) => this.tone(t + i * 0.07, 0.18, 0.12, "square", midi(n)));
  }

  /** a killstreak reward */
  reward() {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    [67, 71, 74, 79].forEach((n, i) => this.tone(t + i * 0.06, 0.2, 0.13, "square", midi(n)));
  }

  pickup(kind: "heal" | "shield") {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    const notes = kind === "heal" ? [72, 79, 84] : [64, 71, 76, 83];
    notes.forEach((n, i) => this.tone(t + i * 0.05, 0.16, 0.12, "triangle", midi(n)));
  }

  /** two planes touching */
  bump() {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    this.noiseBurst(t, 0.35, 0.8, "lowpass", 1600, 120);
    this.tone(t, 0.3, 0.35, "square", 90, 40);
  }

  /** distance in metres; 0 for your own launch */
  missileLaunch(distance = 0) {
    if (!this.ctx) return;
    const v = distance === 0 ? 1 : Math.max(0.15, 1 - distance / 800);
    const t = this.ctx.currentTime;
    this.noiseBurst(t, 0.9, 0.5 * v, "bandpass", 600, 2600, 1.5);
    this.tone(t, 0.5, 0.12 * v, "sawtooth", 220, 660);
  }

  countdownBeep(final: boolean) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    this.tone(t, final ? 0.45 : 0.15, 0.18, "square", final ? midi(84) : midi(72));
  }

  fanfare() {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    [72, 76, 79, 84, 79, 84].forEach((n, i) => this.tone(t + i * 0.12, i === 5 ? 0.6 : 0.16, 0.14, "square", midi(n)));
  }

  click() {
    if (!this.ctx) return;
    this.tone(this.ctx.currentTime, 0.05, 0.1, "triangle", 900, 600);
  }

  // ---------- music: a short original loop, sequenced live ----------
  // A minor, 120 bpm, four bars: Am, F, C, G.
  private static readonly CHORDS: Note[][] = [[57, 60, 64], [53, 57, 60], [48, 52, 55], [55, 59, 62]];
  private static readonly ARP = [0, 1, 2, 1, 0, 2, 1, 2];
  private static readonly LEAD: (Note | null)[] = [
    76, null, 74, 72, null, 72, 74, null, 72, null, 69, 67, null, 69, null, null,
    72, null, 72, 74, null, 76, 74, null, 71, null, 72, 74, null, 71, null, null,
  ];

  private scheduleMusic() {
    const ctx = this.ctx;
    if (!ctx || ctx.state !== "running") return;
    const sixteenth = 60 / 120 / 4;
    while (this.nextNoteTime < ctx.currentTime + 0.15) {
      this.playStep(this.step, this.nextNoteTime);
      this.nextNoteTime += sixteenth;
      this.step = (this.step + 1) % 64;
    }
  }

  private playStep(step: number, t: number) {
    const bar = Math.floor(step / 16), s = step % 16;
    const chord = GameAudio.CHORDS[bar];
    const bus = this.musicBus;
    const full = this.intensity > 0.5;
    // bass on eighths
    if (s % 2 === 0) this.tone(t, 0.2, 0.22, "triangle", midi(chord[0] - 12), midi(chord[0] - 12), bus);
    // arpeggio
    if (s % 2 === 0) this.tone(t, 0.16, full ? 0.05 : 0.07, "square", midi(chord[GameAudio.ARP[(s / 2) % 8]] + 12), undefined, bus);
    if (!full) return;
    // lead melody over the match loop
    const lead = GameAudio.LEAD[(bar % 2) * 16 + s];
    if (lead !== null) this.tone(t, 0.22, 0.06, "square", midi(lead), undefined, bus);
    // drums
    if (s % 4 === 0) this.kick(t);
    if (s === 4 || s === 12) this.snare(t);
    if (s % 2 === 1) this.hat(t);
  }

  private kick(t: number) {
    if (this.play("kick", 1, this.musicBus, t)) return;
    this.tone(t, 0.18, 0.5, "sine", 150, 45, this.musicBus);
  }
  private snare(t: number) {
    if (this.play("snare", 1, this.musicBus, t)) return;
    const ctx = this.ctx!;
    const src = ctx.createBufferSource();
    src.buffer = this.noise;
    const f = ctx.createBiquadFilter(); f.type = "bandpass"; f.frequency.value = 1800;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.22, t); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.14);
    src.connect(f).connect(g).connect(this.musicBus);
    src.start(t, Math.random() * 0.5, 0.16);
  }
  private hat(t: number) {
    if (this.play("hat", 1, this.musicBus, t)) return;
    const ctx = this.ctx!;
    const src = ctx.createBufferSource();
    src.buffer = this.noise;
    const f = ctx.createBiquadFilter(); f.type = "highpass"; f.frequency.value = 7000;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.06, t); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.04);
    src.connect(f).connect(g).connect(this.musicBus);
    src.start(t, Math.random() * 0.5, 0.05);
  }

  stop() {
    if (this.musicTimer) clearInterval(this.musicTimer);
    void this.ctx?.close();
  }
}
