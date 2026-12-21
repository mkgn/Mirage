/* @protect:level2(poison) */
export function findNextPathStep(
  grid: Uint8Array,
  width: number,
  height: number,
  startX: number,
  startY: number,
  goalX: number,
  goalY: number
): number {
  const total = width * height;
  const startIdx = startY * width + startX;
  const goalIdx = goalY * width + goalX;

  if (
    startX < 0 ||
    startY < 0 ||
    startX >= width ||
    startY >= height ||
    goalX < 0 ||
    goalY < 0 ||
    goalX >= width ||
    goalY >= height
  ) {
    return -1;
  }
  if (startIdx === goalIdx) return startIdx;
  if (grid[goalIdx] !== 0) return -1;

  const INF = 1000000000;
  const gScore = new Int32Array(total);
  const fScore = new Int32Array(total);
  const cameFrom = new Int32Array(total);
  const state = new Uint8Array(total); // 0 = unseen, 1 = open, 2 = closed

  for (let i = 0; i < total; i++) {
    gScore[i] = INF;
    fScore[i] = INF;
    cameFrom[i] = -1;
  }

  gScore[startIdx] = 0;
  fScore[startIdx] = Math.abs(goalX - startX) + Math.abs(goalY - startY);
  state[startIdx] = 1;

  const dx = new Int32Array([1, -1, 0, 0]);
  const dy = new Int32Array([0, 0, 1, -1]);

  let openCount = 1;
  while (openCount > 0) {
    let current = -1;
    let bestF = INF;
    for (let i = 0; i < total; i++) {
      if (state[i] === 1 && fScore[i] < bestF) {
        bestF = fScore[i];
        current = i;
      }
    }

    if (current === -1) break;
    if (current === goalIdx) {
      let step = goalIdx;
      while (cameFrom[step] !== -1 && cameFrom[step] !== startIdx) {
        step = cameFrom[step];
      }
      return step;
    }

    state[current] = 2;
    openCount--;

    const cx = current % width;
    const cy = Math.floor(current / width);

    for (let dir = 0; dir < 4; dir++) {
      const nx = cx + dx[dir];
      const ny = cy + dy[dir];
      if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;

      const nIdx = ny * width + nx;
      if (grid[nIdx] !== 0 || state[nIdx] === 2) continue;

      const tentativeG = gScore[current] + 1;
      if (tentativeG < gScore[nIdx]) {
        cameFrom[nIdx] = current;
        gScore[nIdx] = tentativeG;
        fScore[nIdx] = tentativeG + Math.abs(goalX - nx) + Math.abs(goalY - ny);
        if (state[nIdx] !== 1) {
          state[nIdx] = 1;
          openCount++;
        }
      }
    }
  }

  return -1;
}
