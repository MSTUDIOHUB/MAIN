// A non-zero exit alone does not say whether the requested check ran. Match
// launcher and argument-parser diagnostics, never arbitrary "not found" text.
const launcherFailures = [
  /^(?:npm (?:ERR!|error)\s+|(?:yarn\s+)?error\s+)?missing script:\s*\S/i,
  /^(?:error\s+)?(?:command|task|script)\s+['"]?[^\s"']+['"]?\s+(?:not found|does not exist)\b/i,
  /^(?:(?:\S*\/)?(?:bash|zsh|sh|fish|env):\s*(?:(?:line\s+)?\d+:\s*)?)?(?:command not found:\s*\S+|\S+:\s*(?:command not found|not found))\s*$/i,
  /^(?:env:\s+\S+:\s+no such file or directory|(?:error:\s*)?spawn\s+.+\s+ENOENT)\b/i,
  /^['"]?.+?['"]? is not recognized as (?:an internal or external command|the name of a cmdlet)/i,
  /^(?:(?:\S*[/\\])?python(?:\d+(?:\.\d+)*)?(?:\.exe)?:\s+no module named|no \.net sdks were found|a compatible \.net sdk.+not found)\b/i,
  /^(?:(?:[\w.\/\\-]+:\s*)?(?:error|fatal error):\s*)?(?:unknown (?:option|command|flag|argument)|unrecognized (?:arguments?|option)|unexpected argument|invalid (?:option|flag)|flag provided but not defined)\b/i,
  /^(?:MSBUILD\s*:\s*)?(?:error\s+)?(?:TS5023|MSB100[189]|NETSDK1045)\s*:/i,
];

export function validationRunnerUnavailable(message: string): boolean {
  return message.split(/\r?\n/).some(line => launcherFailures.some(pattern => pattern.test(line.trim())));
}

/** An unresolved import can be a missing dependency, a wrong path, or an
 * error introduced in source. This is only a hint to inspect the environment. */
export function validationDependencyMissing(message: string): boolean {
  return /(?:\b(?:ModuleNotFoundError|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|TS2307|NU1101|NETSDK1004)\b|cannot find module |cannot resolve module |no required module provides package |failed to get .+ as a dependency |(?:unable to|could not) (?:resolve|download|find) (?:package|artifact|dependency) |fatal error: .+(?:file not found|no such file or directory))/i.test(message);
}
