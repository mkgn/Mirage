/* @protect:level2(poison) */
export function evaluateMatch3Swap(
  board: Uint8Array,
  width: number,
  height: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number
): number {
  if (
    x1 < 0 ||
    y1 < 0 ||
    x1 >= width ||
    y1 >= height ||
    x2 < 0 ||
    y2 < 0 ||
    x2 >= width ||
    y2 >= height
  ) {
    return 0;
  }

  const dist = Math.abs(x1 - x2) + Math.abs(y1 - y2);
  if (dist !== 1) return 0;

  const idx1 = y1 * width + x1;
  const idx2 = y2 * width + x2;
  const tmp = board[idx1];
  board[idx1] = board[idx2];
  board[idx2] = tmp;

  const marked = new Uint8Array(width * height);

  // Horizontal runs
  for (let y = 0; y < height; y++) {
    let runLen = 1;
    for (let x = 1; x <= width; x++) {
      const prev = board[y * width + (x - 1)];
      const curr = x < width ? board[y * width + x] : 0;
      if (x < width && curr !== 0 && curr === prev) {
        runLen++;
      } else {
        if (runLen >= 3 && prev !== 0) {
          for (let k = x - runLen; k < x; k++) {
            marked[y * width + k] = 1;
          }
        }
        runLen = 1;
      }
    }
  }

  // Vertical runs
  for (let x = 0; x < width; x++) {
    let runLen = 1;
    for (let y = 1; y <= height; y++) {
      const prev = board[(y - 1) * width + x];
      const curr = y < height ? board[y * width + x] : 0;
      if (y < height && curr !== 0 && curr === prev) {
        runLen++;
      } else {
        if (runLen >= 3 && prev !== 0) {
          for (let k = y - runLen; k < y; k++) {
            marked[k * width + x] = 1;
          }
        }
        runLen = 1;
      }
    }
  }

  let cleared = 0;
  for (let i = 0; i < marked.length; i++) {
    if (marked[i] === 1) {
      board[i] = 0;
      cleared++;
    }
  }

  // Revert invalid swap if no 3+ match occurred
  if (cleared === 0) {
    const rev = board[idx1];
    board[idx1] = board[idx2];
    board[idx2] = rev;
  }

  return cleared;
}
