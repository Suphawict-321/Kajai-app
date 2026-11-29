// The one place that decides what a player typing a PIN gets. Pure: no sockets, no DB.
//
//   quiz missing, or PIN switched off (and the player is not already in the room)  -> notfound
//   a live game that is not over, or a player returning to their own room         -> join
//   the game is over or there is none, results allowed and a finished game exists  -> results
//   otherwise                                                                      -> wait (or "over")
//
// A PIN that is off answers exactly like a PIN that never existed, so nobody can probe which codes are real.

/**
 * @param {{quiz: {pinEnabled:boolean, resultsPublic:boolean}|null, game: {phase:{t:string}}|null, returning: boolean, results: () => object|null}} input
 * @returns {{t:'notfound'} | {t:'join'} | {t:'results', data:object} | {t:'wait', over:boolean}}
 */
export function resolveJoin({ quiz, game, returning, results }) {
  if (!quiz || (!quiz.pinEnabled && !returning)) return { t: 'notfound' };
  if (game && (game.phase.t !== 'podium' || returning)) return { t: 'join' };
  const data = quiz.resultsPublic ? results() : null;
  if (data) return { t: 'results', data };
  return { t: 'wait', over: !!game };
}
