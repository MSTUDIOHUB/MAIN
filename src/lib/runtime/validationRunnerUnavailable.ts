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

function isNodeTestDirectoryArgumentFailure(message: string, command?: string): boolean {
  if (!command || !/^(?:npx\s+)?node\b.*\s--test(?:\s|$)/.test(command.trim())) return false;
  if (!message.includes("node:internal/modules/")) return false;
  if (/Require stack:\s*\n\s*-/i.test(message)) return false;
  const tokens: string[] = command.match(/"[^"]*"|'[^']*'|[^\s]+/g) ?? [];
  const afterTest = tokens.slice(tokens.indexOf("--test") + 1);
  const extensionlessArgs = afterTest
    .filter(token => !token.startsWith("-"))
    .map(token => token.replace(/^["']|["']$/g, "").replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, ""))
    .filter(arg => arg && !/\.(?:[cm]?js|[cm]?ts|jsx|tsx)$/i.test(arg));
  if (!extensionlessArgs.length) return false;
  const match = message.match(/(?:Cannot find module ['"]([^'"]+)['"]|ERR_MODULE_NOT_FOUND.*?(?:imported from|module) ['"]([^'"]+)['"])/i);
  const missing = (match?.[1] || match?.[2] || "").replace(/\\/g, "/").replace(/\/+$/, "");
  if (!missing) return false;
  return extensionlessArgs.some(arg => missing === arg || missing.endsWith(`/${arg}`));
}

export function validationRunnerUnavailable(message: string, command?: string): boolean {
  if (message.split(/\r?\n/).some(line => launcherFailures.some(pattern => pattern.test(line.trim())))) {
    return true;
  }
  return isNodeTestDirectoryArgumentFailure(message, command);
}

/** An unresolved import can be a missing dependency, a wrong path, or an
 * error introduced in source. This is only a hint to inspect the environment. */
export function validationDependencyMissing(message: string): boolean {
  return /(?:\b(?:ModuleNotFoundError|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|TS2307|NU1101|NETSDK1004)\b|cannot find module |cannot resolve module |no required module provides package |failed to get .+ as a dependency |(?:unable to|could not) (?:resolve|download|find) (?:package|artifact|dependency) |fatal error: .+(?:file not found|no such file or directory))/i.test(message);
}
