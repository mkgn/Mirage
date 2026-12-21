/* @protect:level2(poison) */
export function computeStateChecksum(
  state: Uint32Array,
  salt: number,
  rounds: number
): number {
  let h1 = (0x811c9dc5 ^ (salt >>> 0)) >>> 0;
  let h2 = (0x9e3779b9 + (salt >>> 0)) >>> 0;
  const len = state.length;
  const totalRounds = rounds < 1 ? 1 : rounds;

  for (let r = 0; r < totalRounds; r++) {
    const roundMix = Math.imul(r + 1, 0x85ebca6b) >>> 0;
    for (let i = 0; i < len; i++) {
      let word = (state[i] ^ roundMix) >>> 0;
      word = Math.imul(word, 0xcc9e2d51) >>> 0;
      word = ((word << 15) | (word >>> 17)) >>> 0;
      word = Math.imul(word, 0x1b873593) >>> 0;

      h1 = (h1 ^ word) >>> 0;
      h1 = ((h1 << 13) | (h1 >>> 19)) >>> 0;
      h1 = (Math.imul(h1, 5) + 0xe6546b64) >>> 0;

      h2 = (h2 ^ (h1 + i)) >>> 0;
      h2 = Math.imul(h2, 0x01000193) >>> 0;
    }
  }

  let finalHash = (h1 ^ h2 ^ len) >>> 0;
  finalHash = (finalHash ^ (finalHash >>> 16)) >>> 0;
  finalHash = Math.imul(finalHash, 0x85ebca6b) >>> 0;
  finalHash = (finalHash ^ (finalHash >>> 13)) >>> 0;
  finalHash = Math.imul(finalHash, 0xc2b2ae35) >>> 0;
  finalHash = (finalHash ^ (finalHash >>> 16)) >>> 0;

  return finalHash >>> 0;
}
