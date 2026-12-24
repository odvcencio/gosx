import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { flushAsyncWork } = require("./runtime-test-harness.ts");
const { mountScene } = require("./runtime-camera-test-helpers.ts");

test("a setting switched on by a live event asks for its chunk once", async () => {
  const s = await mountScene({ scene: { objects: [], environment: { live: ["weather"] } } });
  // The page lists no address here, so a request shows as one console error.
  const asked = () => s.env.consoleLogs.error.map((line: unknown[]) => String(line)).filter((line: string) => line.includes("scene3d-foliage"));
  assert.equal(asked().length, 0);
  const send = () => s.env.context.document.dispatchEvent(new s.env.context.CustomEvent("gosx:hub:event",
    { detail: { event: "weather", data: { foliage: { enabled: true, density: 0.5 } } } }));
  send();
  send();
  for (let i = 0; i < 4; i++) await flushAsyncWork();
  assert.equal(asked().length, 1, JSON.stringify(s.env.consoleLogs.error));
});
