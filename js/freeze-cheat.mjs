export function isFreezeCheatCombo(event) {
  return Boolean(
    event &&
      event.code === 'KeyF' &&
      event.shiftKey &&
      event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.repeat
  );
}

export function createTripleTapDetector(windowMs = 1200) {
  let taps = [];
  return function tap(now = Date.now()) {
    taps = taps.filter((ts) => now - ts <= windowMs);
    taps.push(now);
    if (taps.length >= 3) {
      taps = [];
      return true;
    }
    return false;
  };
}
