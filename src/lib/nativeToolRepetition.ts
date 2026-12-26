import { canonicalJson } from "./canonicalJson";
import { detectRepeatedStreamUnits, MAX_TRAILING_UNITS } from "./visibleTextRepetition";

interface StreamCall { index: number; name: string; arguments: string }

/** Observe only completed argument objects when a new call starts. An id is
 * transport metadata, not a new action. A fragmented or interleaved call can
 * never be treated as a repetition of its own earlier fragments. */
export function createNativeToolRepetitionGuard() {
  let previous: StreamCall | undefined;
  const units: string[] = [];
  return (call: StreamCall, started: boolean) => {
    if (!started) {
      if (call !== previous) {
        previous = undefined;
        units.length = 0;
      }
      return;
    }
    const last = previous;
    previous = call;
    if (!last?.name || last.index >= call.index) {
      units.length = 0;
      return;
    }
    try {
      const args = JSON.parse(last.arguments);
      if (!args || typeof args !== "object" || Array.isArray(args)) {
        units.length = 0;
        return;
      }
      units.push(canonicalJson([last.name, args]));
    } catch {
      units.length = 0;
      return;
    }
    if (units.length > MAX_TRAILING_UNITS) units.shift();
    return detectRepeatedStreamUnits(units);
  };
}
