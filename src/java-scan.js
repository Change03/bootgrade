/**
 * One Java file, pre-digested for the rules: the comment/string-free code view,
 * the string literals with their lines, and the imports.
 */
import { importsOf, stripCommentsAndStrings } from './java.js';

export function analyzeJavaFile(file, text) {
  const parsed = stripCommentsAndStrings(text);
  return {
    file,
    text,
    code: parsed.code,
    plain: parsed.plain,
    strings: parsed.strings,
    comments: parsed.comments,
    newlineOffsets: parsed.newlineOffsets,
    lineOf: parsed.lineOf,
    imports: importsOf(parsed.code),
  };
}
