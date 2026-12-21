/* @protect:level2(poison) */
export function generateProceduralLevel(
  map: Uint8Array,
  width: number,
  height: number,
  seed: number,
  roomCount: number
): number {
  const total = width * height;
  for (let i = 0; i < total; i++) {
    map[i] = 1; // 1 = wall, 0 = floor
  }

  let rng = (seed >>> 0) || 0x12345678;
  let prevCenterX = -1;
  let prevCenterY = -1;
  let carved = 0;

  for (let r = 0; r < roomCount; r++) {
    rng = (rng ^ (rng << 13)) >>> 0;
    rng = (rng ^ (rng >>> 17)) >>> 0;
    rng = (rng ^ (rng << 5)) >>> 0;
    const rw = 3 + (rng % 5);

    rng = (rng ^ (rng << 13)) >>> 0;
    rng = (rng ^ (rng >>> 17)) >>> 0;
    rng = (rng ^ (rng << 5)) >>> 0;
    const rh = 3 + (rng % 5);

    const maxX = width - rw - 1;
    const maxY = height - rh - 1;
    if (maxX < 1 || maxY < 1) break;

    rng = (rng ^ (rng << 13)) >>> 0;
    rng = (rng ^ (rng >>> 17)) >>> 0;
    rng = (rng ^ (rng << 5)) >>> 0;
    const rx = 1 + (rng % maxX);

    rng = (rng ^ (rng << 13)) >>> 0;
    rng = (rng ^ (rng >>> 17)) >>> 0;
    rng = (rng ^ (rng << 5)) >>> 0;
    const ry = 1 + (rng % maxY);

    for (let y = ry; y < ry + rh; y++) {
      for (let x = rx; x < rx + rw; x++) {
        const idx = y * width + x;
        if (map[idx] !== 0) {
          map[idx] = 0;
          carved++;
        }
      }
    }

    const cx = rx + Math.floor(rw / 2);
    const cy = ry + Math.floor(rh / 2);

    if (prevCenterX !== -1) {
      let tx = prevCenterX;
      while (tx !== cx) {
        const idx = prevCenterY * width + tx;
        if (map[idx] !== 0) {
          map[idx] = 0;
          carved++;
        }
        tx += tx < cx ? 1 : -1;
      }
      let ty = prevCenterY;
      while (ty !== cy) {
        const idx = ty * width + cx;
        if (map[idx] !== 0) {
          map[idx] = 0;
          carved++;
        }
        ty += ty < cy ? 1 : -1;
      }
    }

    prevCenterX = cx;
    prevCenterY = cy;
  }

  return carved;
}
