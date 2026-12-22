import assert from "node:assert/strict";
import { test } from "node:test";
import { COLS, Paper, ROWS } from "./cloth.ts";

const LENGTH = 600;
const FLOOR = -760;

const make = () => new Paper({ width: 353, length: LENGTH, left: 0, slotY: 0, wallZ: -46, floorY: FLOOR, tearPull: 80 });

const run = (paper: Paper, seconds: number) => {
  for (let i = 0; i < seconds * 60; i++) paper.step(1 / 60);
};

const print = () => {
  const paper = make();
  for (let feed = 10; feed <= LENGTH; feed += 10) {
    paper.setFeed(feed);
    paper.step(1 / 60);
  }
  return paper;
};

const heights = (paper: Paper) => Array.from({ length: paper.rows * COLS }, (_, i) => paper.pos[i * 3 + 1]);

const columnLength = (paper: Paper, column: number) => {
  let sum = 0;
  for (let row = 1; row < paper.rows; row++) {
    const [a, b] = [(row * COLS + column) * 3, ((row - 1) * COLS + column) * 3];
    sum += Math.hypot(...[0, 1, 2].map((k) => paper.pos[a + k] - paper.pos[b + k]));
  }
  return sum;
};

test("a printed receipt hangs, keeps its length and comes to rest", () => {
  const paper = print();
  run(paper, 6);
  assert.ok(paper.asleep);
  for (const column of [0, 5, 10]) assert.ok(Math.abs(columnLength(paper, column) / LENGTH - 1) < 0.02);
  assert.ok(Math.min(...heights(paper)) < -LENGTH * 0.88);
  assert.equal(paper.torn, false);
});

test("going back up takes the paper into the printer", () => {
  const paper = print();
  for (let feed = LENGTH; feed >= 0; feed -= 10) {
    paper.setFeed(feed);
    paper.step(1 / 60);
  }
  assert.equal(paper.feed, 0);
  assert.ok(Math.min(...heights(paper)) > -0.5);
});

test("pulling gently bends the paper, pulling past taut tears it", () => {
  const paper = print();
  run(paper, 2);
  paper.grabAt(8 * COLS + 5);
  paper.moveGrab(200, -500, 80);
  run(paper, 0.5);
  assert.equal(paper.torn, false);
  paper.moveGrab(240, -700, 80);
  assert.equal(paper.torn, true);
});

test("a torn receipt falls, stays above the floor and comes to rest", () => {
  const paper = print();
  assert.equal(paper.tear(), true);
  assert.equal(paper.tear(), false, "it cannot be torn twice");
  run(paper, 8);
  assert.ok(paper.asleep);
  assert.ok(Math.min(...heights(paper)) >= FLOOR - 0.01);
  assert.ok(Math.max(...heights(paper)) < FLOOR / 2);
});

test("tearing halfway through a print takes only the printed part", () => {
  const paper = make();
  paper.setFeed(LENGTH / 2);
  run(paper, 1);
  assert.equal(paper.tear(), true);
  assert.ok(paper.rows < ROWS);
  assert.equal(paper.cut, LENGTH / 2);
  run(paper, 3);
  assert.ok(paper.pos.every(Number.isFinite));
});

test("there is nothing to tear before anything is printed", () => {
  assert.equal(make().tear(), false);
});
