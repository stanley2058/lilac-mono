import { expect, test } from "bun:test";
import { redisContainerArgs } from "./helpers/isolated-redis";

test("native Linux Redis uses the claimed loopback port without a Docker bridge", () => {
  expect(redisContainerArgs("linux", 'Linux ["name=seccomp,profile=builtin"]', 23540)).toEqual([
    "--network",
    "host",
    "redis:7-alpine",
    "redis-server",
    "--bind",
    "127.0.0.1",
    "--port",
    "23540",
  ]);
});

test("engines with separate loopback interfaces publish only on host loopback", () => {
  for (const [platform, engine] of [
    ["darwin", ""],
    ["win32", ""],
    ["linux", "Docker Desktop"],
    ["linux", 'Linux ["name=seccomp,profile=builtin","name=rootless"]'],
  ] as const) {
    expect(redisContainerArgs(platform, engine, 23540)).toEqual([
      "--publish",
      "127.0.0.1:23540:6379",
      "redis:7-alpine",
      "redis-server",
    ]);
  }
});
