import type { CausalGraph } from '@cogitator-ai/types';

/** Words shorter than this say nothing alone: "a" is a part of "database" */
const MIN_SHARED_WORD = 4;

const wordsOf = (text: string): string[] =>
  text
    .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

const sameWord = (one: string, other: string): boolean =>
  one === other ||
  (Math.min(one.length, other.length) >= MIN_SHARED_WORD &&
    (one.startsWith(other) || other.startsWith(one)));

/**
 * The variables a text is about: those whose id or name it holds in full, and those it shares a
 * word of four letters or more with, in any form of it ("deploys" and `deploy_job`)
 */
export function mentionedNodes(text: string, graph: CausalGraph): string[] {
  const said = wordsOf(text);
  const phrase = ` ${said.join(' ')} `;

  return graph
    .getNodes()
    .filter((node) =>
      [node.id, node.name]
        .map(wordsOf)
        .some(
          (words) =>
            words.length > 0 &&
            (phrase.includes(` ${words.join(' ')} `) ||
              words.some(
                (word) =>
                  word.length >= MIN_SHARED_WORD &&
                  said.some((other) => other.length >= MIN_SHARED_WORD && sameWord(word, other))
              ))
        )
    )
    .map((node) => node.id);
}
