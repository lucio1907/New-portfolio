/**
 * The receipt as a sheet of cloth stiff enough to pass for paper, in CSS pixels
 * and with no rendering in here. Row 0 is the free end. Rows still inside the
 * printer move with the feed, and are only simulated once they come out.
 */
export const COLS = 11;
export const ROWS = 46;

/** Tuned together against rest time and cost: more of either barely looks better, and phones pay for it. */
const SUBSTEPS = 5;
const ITERATIONS = 2;
const GRAVITY = -2400;
const SPEED_LIMIT = 5000;
/** Air resists a sheet's face far more than its edge: that is what makes it glide. */
const FACE_DRAG = 7;
const EDGE_DRAG = 0.9;
/** Added every second nobody touches the sheet, so the last faint swings die out. */
const CALMING = 4;
const RIP_SECONDS = 0.16;
const GRAB_RADIUS = 46;
/** Slower than this, in pixels per second, for this many steps, and the sheet is at rest. */
const REST_SPEED = 9;
const REST_STEPS = 24;
/** After this many untouched seconds, a crumpled sheet still trembling on the floor counts as still. */
const PATIENCE = 4;
const TREMBLE_SPEED = 60;

type PaperOptions = {
  width: number;
  length: number;
  left: number;
  slotY: number;
  wallZ: number;
  floorY: number;
  /** How far past fully taut the hand has to pull before the paper gives. */
  tearPull: number;
};

type Vector = [number, number, number];
type GrabbedPoint = { index: number; offset: Vector; weight: number };

export class Paper {
  readonly pos = new Float32Array(COLS * ROWS * 3);
  readonly normal = new Float32Array(COLS * ROWS * 3);
  readonly width: number;
  readonly length: number;
  floorY: number;
  feed = 0;
  /** Rows that are part of the sheet: tearing it mid-print leaves the rest behind. */
  rows = ROWS;
  /** Where it was torn, measured from the free end. */
  cut = Infinity;
  asleep = false;

  private readonly prev = new Float32Array(COLS * ROWS * 3);
  private readonly vel = new Float32Array(COLS * ROWS * 3);
  private readonly free = new Uint8Array(COLS * ROWS);
  private readonly held = new Uint8Array(COLS).fill(1);
  private readonly left: number;
  private readonly slotY: number;
  private readonly wallZ: number;
  private readonly tearPull: number;
  private readonly dx: number;
  private readonly dy: number;
  private readonly linkEnds: Uint16Array;
  private readonly linkRests: Float32Array;
  private rip: { order: number[]; time: number } | null = null;
  private grab: { index: number; points: GrabbedPoint[]; target: Vector } | null = null;
  private quiet = 0;
  private age = 0;
  private untouched = 0;

  constructor({ width, length, left, slotY, wallZ, floorY, tearPull }: PaperOptions) {
    this.width = width;
    this.length = length;
    this.left = left;
    this.slotY = slotY;
    this.wallZ = wallZ;
    this.floorY = floorY;
    this.tearPull = tearPull;
    this.dx = width / (COLS - 1);
    this.dy = length / (ROWS - 1);
    for (let i = 0; i < COLS * ROWS; i++) {
      this.pos[i * 3] = left + (i % COLS) * this.dx;
      this.pos[i * 3 + 1] = slotY + Math.floor(i / COLS) * this.dy;
      this.normal[i * 3 + 2] = 1;
    }
    const links = this.links();
    this.linkEnds = Uint16Array.from(links.flatMap(([a, b]) => [a, b]));
    this.linkRests = Float32Array.from(links.map(([, , rest]) => rest));
  }

  get torn() {
    return this.rip !== null;
  }

  setFeed(feed: number) {
    const next = Math.max(0, Math.min(this.length, feed));
    if (this.torn || next === this.feed) return;
    this.feed = next;
    this.wake();
  }

  grabAt(index: number) {
    const points: GrabbedPoint[] = [];
    const row = Math.floor(index / COLS);
    const column = index % COLS;
    for (let i = 0; i < this.rows * COLS; i++) {
      const distance = Math.hypot((Math.floor(i / COLS) - row) * this.dy, ((i % COLS) - column) * this.dx);
      if (distance > GRAB_RADIUS) continue;
      const offset: Vector = [0, 0, 0];
      for (let k = 0; k < 3; k++) offset[k] = this.pos[i * 3 + k] - this.pos[index * 3 + k];
      points.push({ index: i, offset, weight: (1 - distance / GRAB_RADIUS) ** 2 });
    }
    this.grab = { index, points, target: [this.pos[index * 3], this.pos[index * 3 + 1], this.pos[index * 3 + 2]] };
    this.wake();
  }

  /** Paper does not stretch: past taut the hand stays where the sheet ends, and the rest counts as pull. */
  moveGrab(x: number, y: number, z: number) {
    if (!this.grab) return;
    const target: Vector = [x, Math.max(y, this.floorY + 6), Math.max(z, this.wallZ + 6)];
    let pull = 0;
    if (!this.torn) {
      const { index } = this.grab;
      const anchor: Vector = [this.left + (index % COLS) * this.dx, this.slotY, 0];
      const reach = Math.max(this.dy, this.feed - Math.floor(index / COLS) * this.dy) * 1.004;
      const distance = Math.hypot(target[0] - anchor[0], target[1] - anchor[1], target[2] - anchor[2]);
      pull = distance - reach;
      if (pull > 0) for (let k = 0; k < 3; k++) target[k] = anchor[k] + ((target[k] - anchor[k]) * reach) / distance;
    }
    this.grab.target = target;
    this.wake();
    if (pull > this.tearPull) this.tear(x < this.left + this.width / 2 ? "left" : "right");
  }

  release() {
    this.grab = null;
    this.wake();
  }

  /** Rips along the slot, starting on the side it is pulled from. */
  tear(from: "left" | "right" = "right"): boolean {
    if (this.torn || this.feed < this.dy * 6) return false;
    this.cut = this.feed;
    this.rows = Math.min(ROWS, Math.ceil(this.feed / this.dy) + 1);
    this.rip = { order: Array.from({ length: COLS }, (_, c) => (from === "left" ? c : COLS - 1 - c)), time: 0 };
    this.wake();
    return true;
  }

  /** Wind is a push towards and away from the reader, in pixels per second squared. */
  step(dt: number, wind = 0) {
    if (this.asleep) return;
    this.age += dt;
    this.untouched = this.grab || wind ? 0 : this.untouched + dt;
    if (this.rip) {
      this.rip.time += dt;
      const gone = Math.ceil((this.rip.time / RIP_SECONDS) * COLS);
      for (const column of this.rip.order.slice(0, gone)) this.held[column] = 0;
    }
    this.placeHeldRows();
    for (let i = 0; i < SUBSTEPS; i++) {
      // They barely turn from one substep to the next.
      if (i % 3 === 0) this.updateNormals();
      this.substep(dt / SUBSTEPS, wind);
    }
    this.updateNormals();
    this.settle();
  }

  private wake() {
    this.asleep = false;
    this.quiet = 0;
    this.untouched = 0;
  }

  /** Stretch and shear, from the slot down: a hanging sheet settles faster in that order. */
  private links() {
    const links: [number, number, number][] = [];
    const diagonal = Math.hypot(this.dx, this.dy);
    for (let row = ROWS - 1; row >= 0; row--) {
      for (let column = 0; column < COLS; column++) {
        const i = row * COLS + column;
        const hasRight = column < COLS - 1;
        if (row > 0) links.push([i, i - COLS, this.dy]);
        if (hasRight) links.push([i, i + 1, this.dx]);
        if (row > 0 && hasRight) links.push([i, i - COLS + 1, diagonal], [i + 1, i - COLS, diagonal]);
      }
    }
    return links;
  }

  private placeHeldRows() {
    for (let i = 0; i < this.rows * COLS; i++) {
      const along = Math.floor(i / COLS) * this.dy;
      const column = i % COLS;
      this.free[i] = along >= this.feed - 0.01 && this.held[column] ? 0 : 1;
      if (this.free[i]) continue;
      const o = i * 3;
      this.pos[o] = this.left + column * this.dx;
      this.pos[o + 1] = this.slotY + along - this.feed;
      this.pos[o + 2] = 0;
      this.vel.fill(0, o, o + 3);
    }
  }

  private substep(h: number, wind: number) {
    const total = this.rows * COLS;
    this.move(total, h, wind);
    if (this.grab) this.followHand(this.grab);
    for (let i = 0; i < ITERATIONS; i++) {
      this.bend();
      this.solveLinks(total);
    }
    if (!this.torn) this.keepInReach(total);
    this.collide(total, h);
  }

  private move(total: number, h: number, wind: number) {
    const { pos, prev, vel, normal, free } = this;
    const face = 1 - Math.exp(-FACE_DRAG * h);
    const edge = Math.exp(-(EDGE_DRAG + CALMING * Math.max(0, this.untouched - 1)) * h);
    for (let i = 0; i < total; i++) {
      const o = i * 3;
      for (let k = 0; k < 3; k++) prev[o + k] = pos[o + k];
      if (!free[i]) continue;
      vel[o + 1] += GRAVITY * h;
      if (wind) vel[o + 2] += wind * Math.sin(this.age * 9 + Math.floor(i / COLS) * 0.22 + (i % COLS) * 0.1) * h;
      const through = (vel[o] * normal[o] + vel[o + 1] * normal[o + 1] + vel[o + 2] * normal[o + 2]) * face;
      for (let k = 0; k < 3; k++) {
        vel[o + k] = (vel[o + k] - normal[o + k] * through) * edge;
        pos[o + k] += vel[o + k] * h;
      }
    }
  }

  private solveLinks(total: number) {
    const { pos, free, linkEnds, linkRests } = this;
    for (let n = 0; n < linkRests.length; n++) {
      const a = linkEnds[n * 2];
      const b = linkEnds[n * 2 + 1];
      if (a >= total || b >= total) continue;
      const weight = free[a] + free[b];
      if (weight === 0) continue;
      const p = a * 3;
      const q = b * 3;
      const x = pos[q] - pos[p];
      const y = pos[q + 1] - pos[p + 1];
      const z = pos[q + 2] - pos[p + 2];
      const distance = Math.sqrt(x * x + y * y + z * z) || 1e-6;
      const k = (distance - linkRests[n]) / distance / weight;
      if (free[a]) {
        pos[p] += x * k;
        pos[p + 1] += y * k;
        pos[p + 2] += z * k;
      }
      if (free[b]) {
        pos[q] -= x * k;
        pos[q + 1] -= y * k;
        pos[q + 2] -= z * k;
      }
    }
  }

  /** Stiff across, looser along, and the free end remembers it came off a roll. */
  private bend() {
    for (let row = 0; row < this.rows; row++) {
      const curl = 0.014 + 0.3 * Math.max(0, 1 - row / 16) ** 1.4;
      for (let column = 0; column < COLS; column++) {
        const i = row * COLS + column;
        if (column > 0 && column < COLS - 1) this.flatten(i - 1, i, i + 1, 0, 0.5);
        if (row > 0 && row < this.rows - 1) this.flatten(i - COLS, i, i + COLS, (this.dy * curl) / 2, 0.16);
      }
    }
  }

  /** Brings three points in a row towards a line, or towards an arc this deep. */
  private flatten(a: number, b: number, c: number, depth: number, stiffness: number) {
    const { pos, free, normal } = this;
    const p = a * 3;
    const q = b * 3;
    const r = c * 3;
    const x = (pos[q] - (pos[p] + pos[r]) / 2 + normal[q] * depth) * stiffness;
    const y = (pos[q + 1] - (pos[p + 1] + pos[r + 1]) / 2 + normal[q + 1] * depth) * stiffness;
    const z = (pos[q + 2] - (pos[p + 2] + pos[r + 2]) / 2 + normal[q + 2] * depth) * stiffness;
    if (free[b]) {
      pos[q] -= x / 2;
      pos[q + 1] -= y / 2;
      pos[q + 2] -= z / 2;
    }
    if (free[a]) {
      pos[p] += x / 4;
      pos[p + 1] += y / 4;
      pos[p + 2] += z / 4;
    }
    if (free[c]) {
      pos[r] += x / 4;
      pos[r + 1] += y / 4;
      pos[r + 2] += z / 4;
    }
  }

  private followHand({ points, target }: { points: GrabbedPoint[]; target: Vector }) {
    for (const { index, offset, weight } of points) {
      if (!this.free[index]) continue;
      for (let k = 0; k < 3; k++) {
        const o = index * 3 + k;
        this.pos[o] += (target[k] + offset[k] - this.pos[o]) * weight * 0.3;
      }
    }
  }

  /** Links alone let a long sheet sag like elastic: no point may be further from the slot than its own paper. */
  private keepInReach(total: number) {
    const { pos, free } = this;
    for (let i = 0; i < total; i++) {
      if (!free[i]) continue;
      const o = i * 3;
      const reach = (this.feed - Math.floor(i / COLS) * this.dy) * 1.003;
      const x = pos[o] - (this.left + (i % COLS) * this.dx);
      const y = pos[o + 1] - this.slotY;
      const z = pos[o + 2];
      const distance = Math.sqrt(x * x + y * y + z * z);
      if (distance <= reach) continue;
      const k = 1 - reach / distance;
      pos[o] -= x * k;
      pos[o + 1] -= y * k;
      pos[o + 2] -= z * k;
    }
  }

  private collide(total: number, h: number) {
    const { pos, prev, vel, free } = this;
    for (let i = 0; i < total; i++) {
      if (!free[i]) continue;
      const o = i * 3;
      const grounded = pos[o + 1] < this.floorY;
      if (grounded) pos[o + 1] = this.floorY;
      if (pos[o + 2] < this.wallZ) pos[o + 2] = this.wallZ;
      for (let k = 0; k < 3; k++) {
        const speed = ((pos[o + k] - prev[o + k]) / h) * (grounded ? 0.9 : 1);
        vel[o + k] = Math.max(-SPEED_LIMIT, Math.min(SPEED_LIMIT, speed));
      }
    }
  }

  private updateNormals() {
    const { pos, normal } = this;
    const last = this.rows - 1;
    for (let row = 0; row <= last; row++) {
      const above = Math.min(last, row + 1) * COLS;
      const below = Math.max(0, row - 1) * COLS;
      for (let column = 0; column < COLS; column++) {
        const right = (row * COLS + Math.min(COLS - 1, column + 1)) * 3;
        const left = (row * COLS + Math.max(0, column - 1)) * 3;
        const top = (above + column) * 3;
        const bottom = (below + column) * 3;
        const ax = pos[right] - pos[left];
        const ay = pos[right + 1] - pos[left + 1];
        const az = pos[right + 2] - pos[left + 2];
        const bx = pos[top] - pos[bottom];
        const by = pos[top + 1] - pos[bottom + 1];
        const bz = pos[top + 2] - pos[bottom + 2];
        const x = ay * bz - az * by;
        const y = az * bx - ax * bz;
        const z = ax * by - ay * bx;
        const size = Math.sqrt(x * x + y * y + z * z) || 1;
        const o = (row * COLS + column) * 3;
        normal[o] = x / size;
        normal[o + 1] = y / size;
        normal[o + 2] = z / size;
      }
    }
  }

  /** A still sheet should cost nothing. */
  private settle() {
    let fastest = 0;
    for (let o = 0; o < this.rows * COLS * 3; o++) fastest = Math.max(fastest, Math.abs(this.vel[o]));
    const still = this.untouched > PATIENCE ? TREMBLE_SPEED : REST_SPEED;
    this.quiet = fastest < still && !this.grab ? this.quiet + 1 : 0;
    if (this.quiet <= REST_STEPS) return;
    this.asleep = true;
    this.vel.fill(0);
  }
}
