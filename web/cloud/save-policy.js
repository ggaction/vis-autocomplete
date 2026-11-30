// Persist retry state per project, not per UI event or newly queued operation.
export const MAX_SAVE_ATTEMPTS = 5;
export function revisionConflict(error) {
  return error?.code === 'PT409' || (error?.code === '40001' && error?.message === 'revision_conflict');
}
export function transientSaveFailure(error, status) {
  return [408, 429, 500, 502, 503, 504, 520, 522, 524].includes(status)
    || ['PGRST000', 'PGRST001', 'PGRST002', 'PGRST003', '40001', '40P01', 'network'].includes(error?.code)
    || error instanceof TypeError || error?.name === 'AbortError' || error?.name === 'TimeoutError'
    || error?.code === '';
}
export function failedSaveState(previous, error, status, now, random = Math.random) {
  const attempts = (previous?.attempts ?? 0) + 1;
  const retry = transientSaveFailure(error, status) && attempts < MAX_SAVE_ATTEMPTS;
  return { phase: retry ? 'retry' : 'paused', attempts,
    nextAttemptAt: retry ? now + Math.round(Math.min(60000, 5000 * 2 ** (attempts - 1)) * (0.75 + random() * 0.5)) : null,
    reason: retry ? 'temporary' : 'save-failed' };
}
