/**
 * shell.js -- quote a string for /bin/sh.
 *
 * execSync hands its command to `sh -c`, and inside double quotes the shell
 * still expands `$var`, `$(cmd)` and backticks. JSON.stringify produces double
 * quotes, so a PR title containing `main` in backticks reached GitHub as
 * "a push to  now" and the terminal printed "sh: main: command not found"
 * (release 2.1.17, PR #152). Single quotes expand nothing; the only character
 * that needs care is the single quote itself, written as '\'' (close, escaped
 * quote, reopen).
 *
 * Use this for every value that did not come from this script's own literals:
 * commit subjects, titles, paths.
 */
export function shq(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}
