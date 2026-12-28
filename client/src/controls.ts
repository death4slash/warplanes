// Input: floating thumb stick + buttons on touch, mouse aim or keys on desktop.
import type { ShipInput } from "../../shared/sim.ts";

const STICK_RADIUS = 85; // px of thumb travel for full turn
const STICK_DEADZONE = 0.15;
const MOUSE_DEADZONE = 0.08;
const TILT_DEADZONE = 0.08;
const TILT_FULL_ROLL = 28 * Math.PI / 180; // tilt this far like a steering wheel for a full turn
const TILT_FULL_PITCH = 22 * Math.PI / 180; // tip the top edge this far for a full climb or dive

/** Dead zone, then an expo curve: small moves give fine control, full moves still turn hard. */
function shape(v: number, deadzone: number, sensitivity: number): number {
  const a = Math.abs(v);
  if (a <= deadzone) return 0;
  const n = Math.min(1, (a - deadzone) / (1 - deadzone));
  const curved = 0.4 * n + 0.6 * n * n * n;
  return Math.sign(v) * Math.min(1, curved * sensitivity);
}

export interface SteeringSettings {
  /** 0.5 = gentle, 1 = normal, 1.5 = sharp */
  sensitivity: number;
  /** true: drag down / mouse down to climb, like a flight stick */
  invertPitch: boolean;
  /** phones: steer by tilting the phone */
  tilt: boolean;
  /** phones: swap left and right tilt, for the rare phone that reports it backwards */
  tiltFlip: boolean;
}

export type TiltState = "off" | "waiting" | "on" | "denied" | "unavailable";

/** iPhones and iPads report gravity with the opposite sign and need a permission tap. */
const needsMotionPermission = () =>
  typeof (DeviceMotionEvent as unknown as { requestPermission?: unknown }).requestPermission === "function";

export class Controls {
  isTouch = matchMedia("(pointer: coarse)").matches || "ontouchstart" in window;

  private stickId: number | null = null;
  private stickOrigin = { x: 0, y: 0 };
  private stick = { x: 0, y: 0 };
  private mouse = { x: 0, y: 0, active: false };
  private keys = new Set<string>();
  private boostHeld = false;
  private fireHeld = false;
  private mouseFire = false;
  private quickTurnQueued = false;
  private missileQueued = false;
  private missileBtn = document.getElementById("btn-missile") as HTMLButtonElement;
  settings: SteeringSettings = { sensitivity: 0.8, invertPitch: false, tilt: false, tiltFlip: false };
  tiltState: TiltState = "off";
  onTiltState?: (s: TiltState) => void;
  // tilt, as angles in radians: roll like a steering wheel, pitch as the top edge tips away
  private tiltRaw: { roll: number; pitch: number; flip: boolean } | null = null;
  private tiltSmooth = { roll: 0, pitch: 0 };
  private tiltCenter = { roll: 0, pitch: 0.6 };
  private tiltListening = false;
  private tiltTimeout = 0;
  private recenterPending = false;
  /** Where the guns point on screen (the crosshair). Mouse steering moves it toward the cursor. */
  aimPoint = { x: window.innerWidth / 2, y: window.innerHeight / 2 };
  get mouseAiming() { return this.mouse.active && !this.isTouch; }
  get mousePos() { return { x: this.mouse.x, y: this.mouse.y }; }

  private stickEl = document.getElementById("stick")!;
  private knobEl = document.getElementById("stick-knob")!;
  private boostBtn = document.getElementById("btn-boost") as HTMLButtonElement;
  private turnBtn = document.getElementById("btn-turn") as HTMLButtonElement;
  private fireBtn = document.getElementById("btn-fire") as HTMLButtonElement;

  constructor(private canvas: HTMLCanvasElement) {
    if (this.isTouch) document.body.classList.add("touch");

    canvas.addEventListener("pointerdown", (e) => this.onDown(e));
    window.addEventListener("pointermove", (e) => this.onMove(e));
    window.addEventListener("pointerup", (e) => this.onUp(e));
    window.addEventListener("pointercancel", (e) => this.onUp(e));
    window.addEventListener("mouseleave", () => (this.mouse.active = false));
    window.addEventListener("blur", () => { this.keys.clear(); this.mouseFire = false; this.fireHeld = false; });

    window.addEventListener("keydown", (e) => {
      this.keys.add(e.code);
      if (e.code === "KeyE" || e.code === "KeyQ") this.quickTurnQueued = true;
      if (e.code === "KeyF" || e.code === "KeyR") this.missileQueued = true;
    });
    window.addEventListener("keyup", (e) => this.keys.delete(e.code));

    const hold = (btn: HTMLElement, on: (v: boolean) => void) => {
      btn.addEventListener("pointerdown", (e) => { e.preventDefault(); btn.setPointerCapture(e.pointerId); on(true); btn.classList.add("active"); });
      const off = () => { on(false); btn.classList.remove("active"); };
      btn.addEventListener("pointerup", off);
      btn.addEventListener("pointercancel", off);
    };
    hold(this.boostBtn, (v) => (this.boostHeld = v));
    hold(this.fireBtn, (v) => (this.fireHeld = v));
    this.turnBtn.addEventListener("pointerdown", (e) => { e.preventDefault(); this.quickTurnQueued = true; });
    this.missileBtn.addEventListener("pointerdown", (e) => { e.preventDefault(); this.missileQueued = true; });
    document.addEventListener("contextmenu", (e) => e.preventDefault());
  }

  private onDown(e: PointerEvent) {
    if (e.pointerType === "mouse") {
      if (e.button === 2) this.boostHeld = true;
      if (e.button === 0) this.mouseFire = true;
      return;
    }
    // Touch: left half starts the floating stick
    if (this.stickId === null && e.clientX < window.innerWidth * 0.5) {
      this.stickId = e.pointerId;
      this.stickOrigin = { x: e.clientX, y: e.clientY };
      this.stick = { x: 0, y: 0 };
      this.stickEl.style.left = `${e.clientX}px`;
      this.stickEl.style.top = `${e.clientY}px`;
      this.stickEl.style.display = "block";
      this.knobEl.style.transform = "translate(0,0)";
    }
  }

  private onMove(e: PointerEvent) {
    if (e.pointerType === "mouse") {
      this.mouse = { x: e.clientX, y: e.clientY, active: true };
      return;
    }
    if (e.pointerId !== this.stickId) return;
    let dx = e.clientX - this.stickOrigin.x;
    let dy = e.clientY - this.stickOrigin.y;
    const len = Math.hypot(dx, dy);
    if (len > STICK_RADIUS) { dx *= STICK_RADIUS / len; dy *= STICK_RADIUS / len; }
    this.stick = { x: dx / STICK_RADIUS, y: dy / STICK_RADIUS };
    this.knobEl.style.transform = `translate(${dx}px, ${dy}px)`;
  }

  private onUp(e: PointerEvent) {
    if (e.pointerType === "mouse") {
      if (e.button === 2) this.boostHeld = false;
      if (e.button === 0) this.mouseFire = false;
      return;
    }
    if (e.pointerId === this.stickId) {
      this.stickId = null;
      this.stick = { x: 0, y: 0 };
      this.stickEl.style.display = "none";
    }
  }

  // ---------- tilt steering ----------
  /** Turn tilt steering on or off. On iPhone this must run from a tap, for the motion permission prompt. */
  async setTilt(on: boolean) {
    this.settings.tilt = on;
    if (!on) { this.setTiltState("off"); return; }
    if (needsMotionPermission()) {
      try {
        const res = await (DeviceMotionEvent as unknown as { requestPermission: () => Promise<string> }).requestPermission();
        if (res !== "granted") { this.setTiltState("denied"); return; }
      } catch {
        // asked outside a tap (e.g. on page load): wait for the next tap
        this.setTiltState("waiting");
        window.addEventListener("pointerdown", () => { if (this.settings.tilt && this.tiltState !== "on") void this.setTilt(true); }, { once: true });
        return;
      }
    }
    if (!this.tiltListening) {
      this.tiltListening = true;
      window.addEventListener("devicemotion", (e) => this.onMotion(e));
    }
    this.recenterPending = true;
    if (this.tiltState !== "on") this.setTiltState("waiting");
    // no motion data at all (desktop, or a webview that blocks sensors): say so and fall back to the stick
    clearTimeout(this.tiltTimeout);
    this.tiltTimeout = window.setTimeout(() => { if (this.tiltState === "waiting") this.setTiltState("unavailable"); }, 2000);
  }

  /** Make the way you're holding the phone right now the "fly straight" position. */
  recenterTilt() {
    this.recenterPending = true;
  }

  private setTiltState(s: TiltState) {
    this.tiltState = s;
    document.body.classList.toggle("tilt", s === "on");
    this.onTiltState?.(s);
  }

  private onMotion(e: DeviceMotionEvent) {
    if (!this.settings.tilt) return;
    const g = e.accelerationIncludingGravity;
    if (!g || g.x === null || g.y === null || g.z === null) return;
    // Gravity's reaction (points away from the ground) in the phone's own axes.
    // iOS reports it with the opposite sign.
    const sgn = needsMotionPermission() ? -1 : 1;
    const ax = g.x * sgn, ay = g.y * sgn, az = g.z * sgn;
    // Turn it into screen axes for the current rotation (the game runs in landscape).
    const o = (screen.orientation?.angle ?? (window as unknown as { orientation?: number }).orientation ?? 0) * Math.PI / 180;
    let right = ax * Math.cos(o) - ay * Math.sin(o);
    let up = ax * Math.sin(o) + ay * Math.cos(o);
    // Some phones report the landscape angle the other way round; "up" must point up the screen.
    const flip = up < 0;
    if (flip) { right = -right; up = -up; }
    const roll = Math.atan2(right, Math.hypot(up, az)); // steering-wheel tilt
    const pitch = Math.atan2(az, up); // 0 = screen upright, grows as the top edge tips away
    this.tiltRaw = { roll, pitch, flip };
    const k = 0.3; // smooth out sensor jitter
    this.tiltSmooth.roll += (roll - this.tiltSmooth.roll) * k;
    this.tiltSmooth.pitch += (pitch - this.tiltSmooth.pitch) * k;
    if (this.recenterPending) {
      this.tiltSmooth = { roll, pitch };
      this.tiltCenter = { roll, pitch };
      this.recenterPending = false;
    }
    if (this.tiltState !== "on") this.setTiltState("on");
  }

  private tiltInput(): { turn: number; pitch: number } | null {
    if (!this.settings.tilt || this.tiltState !== "on" || !this.tiltRaw) return null;
    const sens = this.settings.sensitivity;
    let r = -(this.tiltSmooth.roll - this.tiltCenter.roll) / TILT_FULL_ROLL; // tilt right = turn right
    if (this.settings.tiltFlip) r = -r;
    const p = -(this.tiltSmooth.pitch - this.tiltCenter.pitch) / TILT_FULL_PITCH; // tip the top away = dive
    return {
      turn: shape(Math.max(-1, Math.min(1, r)), TILT_DEADZONE, sens),
      pitch: shape(Math.max(-1, Math.min(1, p)), TILT_DEADZONE, sens),
    };
  }

  /** Show the missile button with how many are ready. */
  setMissiles(n: number) {
    this.missileBtn.style.display = n > 0 ? "" : "none";
    this.missileBtn.textContent = n > 1 ? `MISSILE ×${n}` : "MISSILE";
  }

  setQuickTurnReady(ready: boolean) {
    this.turnBtn.disabled = !ready;
  }

  read(): ShipInput {
    let turn = 0, pitch = 0;
    const sens = this.settings.sensitivity;
    const k = this.keys;
    const keyTurn = (k.has("KeyD") || k.has("ArrowRight") ? 1 : 0) - (k.has("KeyA") || k.has("ArrowLeft") ? 1 : 0);
    const keyPitch = (k.has("KeyW") || k.has("ArrowUp") ? 1 : 0) - (k.has("KeyS") || k.has("ArrowDown") ? 1 : 0);

    const tilt = this.stickId === null ? this.tiltInput() : null;
    if (tilt) {
      turn = tilt.turn;
      pitch = tilt.pitch;
    } else if (this.stickId !== null) {
      turn = shape(this.stick.x, STICK_DEADZONE, sens);
      pitch = shape(-this.stick.y, STICK_DEADZONE, sens); // drag up = climb
    } else if (keyTurn || keyPitch) {
      turn = keyTurn * Math.min(1, sens + 0.2);
      pitch = keyPitch * Math.min(1, sens + 0.2);
    } else if (this.mouse.active && !this.isTouch) {
      // Mouse aim: the plane steers until its crosshair sits on the cursor, then holds there.
      // Put the cursor on the red lead circle and the guns follow it.
      const nx = (this.mouse.x - this.aimPoint.x) / (window.innerWidth * 0.18);
      const ny = (this.mouse.y - this.aimPoint.y) / (window.innerHeight * 0.18);
      turn = shape(Math.max(-1, Math.min(1, nx)), MOUSE_DEADZONE, sens);
      pitch = shape(-Math.max(-1, Math.min(1, ny)), MOUSE_DEADZONE, sens);
    }
    if (this.settings.invertPitch && !(this.mouseAiming && this.stickId === null && !keyTurn && !keyPitch)) pitch = -pitch;

    const input: ShipInput = {
      turn,
      pitch,
      boost: this.boostHeld || k.has("ShiftLeft") || k.has("ShiftRight"),
      quickTurn: this.quickTurnQueued,
      missile: this.missileQueued,
      fire: this.fireHeld || this.mouseFire || k.has("Space"),
    };
    this.quickTurnQueued = false;
    this.missileQueued = false;
    return input;
  }
}
