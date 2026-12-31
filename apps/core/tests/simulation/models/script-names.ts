/**
 * Each script is known by a text that only it has, and not by its whole source: a recorded case must still
 * find its events after a script has changed. The first match counts.
 */
const SCRIPTS: readonly (readonly [text: string, name: string])[] = [
  ['return {"orphans"', "claim-recoverable"],
  ['return {"claimed"', "begin-fresh"],
  ['return {"invoke"', "begin-invocation"],
  ['return {"extended"', "heartbeat"],
  ['return {"committed"', "commit"],
  ['return {"scheduled"', "schedule-retry"],
  ['return {"parked"', "park"],
  ['return {"preparing"', "begin-terminal"],
  ['return {"staged"', "stage-terminal"],
  ['return {"finalized"', "finalize-terminal"],
  ['ARGV[3] == "own"', "end-leases"],
  ['"observed"', "append"],
  ['"confirmed"', "confirm"],
  ['"abandoned"', "abandon"],
  ['"PX", ARGV[2], "NX"', "claim"],
  ["HSCAN", "maintain-subscription"],
  ["'HSET', KEYS[2]", "register-subscription"],
  ["DELCONSUMER", "remove-idle-consumer"],
  ["XREVRANGE", "trim-before"],
  ["XTRIM", "trim-acknowledged"],
  ["XADD", "publish-output"],
];

/** Names a script in the trace and in decisions. */
export function scriptName(source: string): string {
  const known = SCRIPTS.find(([text]) => source.includes(text))?.[1];
  return known ?? `script-${Bun.hash.crc32(source).toString(16)}`;
}
