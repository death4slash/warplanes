// Input: floating thumb stick + buttons on touch, mouse aim or keys on desktop.
import type { ShipInput } from "../../shared/sim.ts";

const STICK_RADIUS = 85; // px of thumb travel for full turn
const STICK_DEADZONE = 0.15;
const MOUSE_DEADZONE = 0.08;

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
}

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
  settings: SteeringSettings = { sensitivity: 0.8, invertPitch: false };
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

  setQuickTurnReady(ready: boolean) {
    this.turnBtn.disabled = !ready;
  }

  read(): ShipInput {
    let turn = 0, pitch = 0;
    const sens = this.settings.sensitivity;
    const k = this.keys;
    const keyTurn = (k.has("KeyD") || k.has("ArrowRight") ? 1 : 0) - (k.has("KeyA") || k.has("ArrowLeft") ? 1 : 0);
    const keyPitch = (k.has("KeyW") || k.has("ArrowUp") ? 1 : 0) - (k.has("KeyS") || k.has("ArrowDown") ? 1 : 0);

    if (this.stickId !== null) {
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
      fire: this.fireHeld || this.mouseFire || k.has("Space"),
    };
    this.quickTurnQueued = false;
    return input;
  }
}
