// All game audio is made in the browser with the Web Audio API: no sound files,
// nothing to license, and nothing extra to download inside Discord.
//
// Browsers only allow sound after the player touches the page, so start() is
// called from the first tap, click or key press.

type Note = number; // MIDI note number

const midi = (n: Note) => 440 * Math.pow(2, (n - 69) / 12);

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
    const t = this.ctx.currentTime;
    this.noiseBurst(t, 0.07, 0.35 * v, "bandpass", 1800, 700, 0.9);
    this.tone(t, 0.05, 0.12 * v, "square", 180, 90);
  }

  /** your bullets landed */
  hitConfirm() {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    this.tone(t, 0.06, 0.12, "triangle", 1250, 1500);
  }

  /** you got hit */
  hurt() {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    this.noiseBurst(t, 0.12, 0.45, "lowpass", 900, 200);
    this.tone(t, 0.12, 0.2, "sine", 140, 70);
  }

  explosion(distance: number) {
    if (!this.ctx) return;
    const v = Math.max(0.12, 1 - distance / 1200);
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
    this.tone(t, 0.18, 0.5, "sine", 150, 45, this.musicBus);
  }
  private snare(t: number) {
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
