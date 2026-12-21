/* @protect:level2(poison) */
export function resolveBounceCollision(
  player: Float32Array,
  wall: Float32Array,
  restitution: number
): boolean {
  const px = player[0];
  const py = player[1];
  const pw = player[4];
  const ph = player[5];

  const wx = wall[0];
  const wy = wall[1];
  const ww = wall[4];
  const wh = wall[5];

  const overlapX = Math.min(px + pw, wx + ww) - Math.max(px, wx);
  const overlapY = Math.min(py + ph, wy + wh) - Math.max(py, wy);

  if (overlapX <= 0 || overlapY <= 0) {
    return false;
  }

  if (overlapX < overlapY) {
    player[0] += px < wx ? -overlapX : overlapX;
    player[2] = -player[2] * restitution;
  } else {
    player[1] += py < wy ? -overlapY : overlapY;
    player[3] = -player[3] * restitution;
  }

  return true;
}