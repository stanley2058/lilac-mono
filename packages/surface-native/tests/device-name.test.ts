import { expect, test } from "bun:test";
import { describeDevice } from "../src/device-name";

const webkit = "AppleWebKit/605.1.15 (KHTML, like Gecko)";
const blink = "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0";

test.each([
  [`Mozilla/5.0 (X11; Linux x86_64) ${blink} Safari/537.36`, "Chrome on Linux", false],
  [
    `Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${blink} Safari/537.36 Edg/142.0.0.0`,
    "Edge on Windows",
    false,
  ],
  [
    `Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) ${webkit} Version/26.0 Mobile/15E148 Safari/604.1`,
    "Safari on iPhone",
    true,
  ],
  // An app on the iOS Home Screen omits the Safari token.
  [
    `Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) ${webkit} Mobile/15E148`,
    "Safari on iPhone",
    true,
  ],
  [
    `Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) ${webkit} CriOS/142.0 Mobile/15E148 Safari/604.1`,
    "Chrome on iPhone",
    true,
  ],
  [`Mozilla/5.0 (Linux; Android 10; K) ${blink} Mobile Safari/537.36`, "Chrome on Android", true],
  [
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:145.0) Gecko/20100101 Firefox/145.0",
    "Firefox on macOS",
    false,
  ],
  ["curl/8.17.0", "Unknown device", false],
  ["", "Unknown device", false],
])("%s", (userAgent, name, mobile) => {
  expect(describeDevice(userAgent)).toEqual({ name, mobile });
});
