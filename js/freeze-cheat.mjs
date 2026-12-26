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
