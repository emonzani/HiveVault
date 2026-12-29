/**
 * Guard for requests that may answer out of order (a filter or a selection changed meanwhile).
 * Each call starts a turn; the returned function says whether that turn is still the newest one.
 */
export function latest(): () => () => boolean {
  let n = 0;
  return () => {
    const mine = ++n;
    return () => mine === n;
  };
}
