import { expect, test } from "bun:test";
import {
  radialDirection,
  radialDirections,
  radialOffset,
} from "../src/components/ui/radial-direction";

test("a pointer near where the hold began rests on the center", () => {
  expect(radialDirection(0, 0)).toBeUndefined();
  expect(radialDirection(12, -12)).toBeUndefined();
});

test("sliding toward an item aims at it", () => {
  for (const direction of radialDirections) {
    const { x, y } = radialOffset(direction);
    expect(radialDirection(x * 40, y * 40)).toBe(direction);
  }
});

test("each item covers the 45 degrees around it", () => {
  expect(radialDirection(-39, -100)).toBe("up");
  expect(radialDirection(39, -100)).toBe("up");
  expect(radialDirection(44, -100)).toBe("up-right");
  expect(radialDirection(-100, 39)).toBe("left");
  expect(radialDirection(-100, -39)).toBe("left");
});
