export function getArenaSpawns(map) {
  const [, y0, z0] = map.spawns[0];
  const [, y1, z1] = map.spawns[1];
  const sideA = [
    [0, y0, z0],
    [-4.5, y0, z0],
    [4.5, y0, z0],
  ];
  const sideB = [
    [0, y1, z1],
    [-4.5, y1, z1],
    [4.5, y1, z1],
  ];
  return {
    sideA,
    sideB,
    all: [sideA[0], sideB[0], sideA[1], sideB[1], sideA[2], sideB[2]],
  };
}

export function getSpawnCoords(map, spawnIndex) {
  const { all } = getArenaSpawns(map);
  return all[((spawnIndex % all.length) + all.length) % all.length];
}
