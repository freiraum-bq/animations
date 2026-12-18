// Shared fixtures for the node tests (not a test file itself).
import { mulberry32 } from "../widget.js";

// Seeded Fisher-Yates: a random assignment is the worst case (cells cross the whole image).
export function randomPerm(n, seed) {
  const rng = mulberry32(seed);
  const a = new Uint16Array(n * n).map((_, i) => i);
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
export function randomColors(n, seed) {
  const rng = mulberry32(seed);
  return new Uint8Array(n * n * 3).map(() => Math.floor(rng() * 256));
}
export function encodePayload(n, colors, assignment, job = 1) {
  const a = Buffer.alloc(assignment.length * 2);
  assignment.forEach((v, k) => a.writeUInt16LE(v, 2 * k));
  return { n, colors: Buffer.from(colors).toString("base64"), assignment: a.toString("base64"), job };
}
