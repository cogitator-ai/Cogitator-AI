import { describe, expect, it } from 'vitest';
import {
  editCommandPaths,
  filesOf,
  isReadOnlyCommand,
  matchesCommandPattern,
  parseCommandLine,
} from '../permissions/shell';
import { criticalRemoval, plainForSandbox } from '../permissions/sandbox';
import { subtreesOf } from '../permissions/subtree';

const only = (line: string) => {
  const { commands } = parseCommandLine(line, { home: '/home/dev' });
  expect(commands).toHaveLength(1);
  return commands[0];
};

describe('the commands a line may run', () => {
  it.each([
    'sudo -u root -- touch x',
    'sudo A=1 touch x',
    'env -Stouch x',
    "env -S 'touch x'",
    "env '--split-string=touch x'",
    "env --split-string 'touch x'",
    'flock /tmp/lock touch x',
    'flock -w 5 /tmp/lock touch x',
    "watch 'touch x'",
    'watch -n 1 touch x',
    "bash -lc 'touch x'",
    "su -c 'touch x' dev",
    'find . -execdir touch x +',
    'find . -ok touch x \\; -print',
    'find . -okdir touch x \\;',
    "git -c user.name=me -c alias.a='!touch x' a",
    'git -c alias.a=!touch\\ x a',
    'env a.b=1 touch x',
    '/usr/bin/env A-B=1 touch x',
    'nice env a.b=1 touch x',
    'sudo a.b=1 touch x',
    'A+=1 touch x',
    'A[0]=1 touch x',
  ])('sees it behind a wrapper: %s', (line) => {
    expect(parseCommandLine(line).candidates.map((entry) => entry.text)).toContain('touch x');
  });

  it.each([
    'echo "`touch x`"',
    'echo ${v:-$(touch x)}',
    'echo ${v:-${w:-$(touch x)}}',
    'echo "a ${v:-`touch x`}"',
    'echo "${v:-\\`}$(touch x)"',
    'cat <(touch x)',
    'tee >(touch x)',
    'echo $(echo "a)" ; touch x)',
    "echo $(echo ')' ; touch x)",
    'echo ${v:-"}"$(touch x)}',
    "echo ${v:-'}'$(touch x)}",
    'echo ${v:-\\}$(touch x)}',
    'echo $((a[$(touch x)]))',
  ])('sees it in a substitution: %s', (line) => {
    const parsed = parseCommandLine(line);
    expect(parsed.candidates.map((entry) => entry.text.trim())).toContain('touch x');
    expect(parsed.certain).toBe(false);
  });

  it.each([
    'true # note\ntouch x',
    'true&touch x',
    'true\ntouch\tx',
    '2>/dev/null touch x',
    'touch x>out',
    'touch x&>out',
    'touch x 2>&1',
  ])('sees it wherever the shell starts a command: %j', (line) => {
    expect(parseCommandLine(line).candidates.map((entry) => entry.text)).toContain('touch x');
  });
});

describe.runIf(process.platform === 'darwin')('on a disk that ignores the case of names', () => {
  it.each([
    'TOUCH x',
    'BASH -c "touch x"',
    'SUDO touch x',
    'ENV touch x',
    'XARGS touch x',
    'FIND . -exec TOUCH x \\;',
  ])('sees it behind %s', (line) => {
    expect(parseCommandLine(line).candidates.map((entry) => entry.text)).toContain('touch x');
  });

  it('understands no shell or interpreter by its other name', () => {
    for (const line of ['BASH x.sh', 'Python3 -c x y']) {
      expect(only(line).understood).toBe(false);
    }
  });
});

describe('the words of a command', () => {
  it.each([
    ['a "b\\"c" \'d"e\' f\\ g', ['a', 'b"c', 'd"e', 'f g']],
    ['a "b\\c" "d\\\ne" "\\$f"', ['a', 'b\\c', 'de', '$f']],
    ["a $'\\x41\\u0042\\U00000043\\104'", ['a', 'ABCD']],
    ["a $'\\x4g\\1019\\tq\\'r'", ['a', "\x04gA9\tq'r"]],
    ["a $'\\cAb\\z'b", ['a', '\x01b\\zb']],
    ["a $'\\xc3\\xa9\\303\\251é\\560'", ['a', 'ééép']],
    ['a $"b"', ['a', 'b']],
    ['a#b c# # d', ['a#b', 'c#']],
  ])('%j is read as the shell reads it', (line, argv) => {
    expect(only(line)).toMatchObject({ argv, understood: true });
  });

  it.each([
    ["a $'b\\0c'd", 'bd'],
    ["a $'b\\x00c'd", 'bd'],
    ["a $'\\x{62}c'", 'bc'],
    ["a $'b\\UFFFFFFFF'", 'b'],
    ["a $'b\\xff'", 'b\uFFFD'],
  ])('%s is read as bash reads it, and no rule may allow it as shells differ', (line, word) => {
    expect(only(line)).toMatchObject({ argv: ['a', word], understood: false });
  });

  it.each(["echo 'a", 'echo `a', "echo $'a", 'echo a >', 'echo a &>', 'echo a )'])(
    '%s is not finished, so no rule may allow it',
    (line) => {
      expect(parseCommandLine(line).certain).toBe(false);
    }
  );

  it.each(['echo a;', 'echo a &', 'echo a\n'])('%j is finished', (line) => {
    expect(parseCommandLine(line).certain).toBe(true);
  });
});

describe('the redirections of a command', () => {
  it.each([
    ['a >b', '>', 'b', 'writes'],
    ['a>>b', '>>', 'b', 'writes'],
    ['a >| b', '>|', 'b', 'writes'],
    ['a 2>b', '>', 'b', 'writes'],
    ['a >&b', '>&', 'b', 'writes'],
    ['a &>b', '&>', 'b', 'writes'],
    ['a &>>b', '&>>', 'b', 'writes'],
    ['a >&2x', '>&', '2x', 'writes'],
    ['a >"$f"', '>', '$', 'writes'],
    ['a <b', '<', 'b', 'reads'],
    ['a <>b', '<>', 'b', 'reads writes'],
    ['a 2>&1', '>&', '1', ''],
    ['a >&-', '>&', '-', ''],
    ['a <&3', '<&', '3', ''],
    ['a <<<b', '<<<', 'b', ''],
    ['a <<b', '<<', 'b', ''],
    ['a <<-b', '<<-', 'b', ''],
  ])('%s', (line, op, target, does) => {
    const { argv, redirects } = only(line);
    expect(argv).toEqual(['a']);
    expect(redirects).toHaveLength(1);
    expect(redirects[0].op).toBe(op);
    expect(redirects[0].target.startsWith(target)).toBe(true);
    expect([redirects[0].reads && 'reads', redirects[0].writes && 'writes']).toEqual([
      does.includes('reads') && 'reads',
      does.includes('writes') && 'writes',
    ]);
  });

  it('takes a number for a file descriptor only when it stands alone and unquoted', () => {
    expect(only('a "2">b').argv).toEqual(['a', '2']);
    expect(only('a b2>c').argv).toEqual(['a', 'b2']);
    expect(only('a 2 >c').argv).toEqual(['a', '2']);
  });

  it('allows no line with a here document', () => {
    expect(parseCommandLine('cat <<E\nx\nE').certain).toBe(false);
    expect(parseCommandLine('cat <<<x').certain).toBe(true);
  });
});

describe('what an allow rule may trust', () => {
  it.each([
    'timeout --foreground -k 5 1.5m ls a',
    'timeout -sKILL 5 ls a',
    'timeout --kill-after=3 5s ls a',
    'time -p ls a',
    'nice -n5 ls a',
    'nice -10 ls a',
    'nice --adjustment=5 ls a',
    'stdbuf -oL -e 0 ls a',
    'stdbuf --output=L ls a',
    'noglob ls a',
  ])('%s is ls a', (line) => {
    expect(only(line)).toMatchObject({ text: 'ls a', understood: true });
  });

  it.each([
    'timeout ls a',
    'timeout x5 ls a',
    'timeout 5x ls a',
    'timeout --what 5 ls a',
    'timeout 5',
    'timeout 5 A=1 ls a',
    'time -v ls a',
    'nice -x ls a',
    'nice',
    'stdbuf -x ls a',
    'stdbuf --weird=1 ls a',
    `${'env nice '.repeat(20)}ls a`,
    'env',
    'A=$B ls a',
    'then ls a',
    'ls {a,{b}}',
    'ls {{a},b}',
    'ls {{1}..3}',
  ])('%s is not understood', (line) => {
    expect(only(line).understood).toBe(false);
  });

  it.each(['ls a{b}c', 'ls a]b', 'ls }a,b{', 'ls [a', 'git --version', '"then" a'])(
    '%s is understood',
    (line) => {
      expect(only(line).understood).toBe(true);
    }
  );

  it.each([
    ['python3', false],
    ['python3 -', false],
    ['python3 - x', false],
    ['python3 -W ignore - x', false],
    ['python3 /dev/stdin x', false],
    ['node - x', false],
    ['python3 x.py -', true],
    ['python3 -u x.py', true],
    ['python3.12 -c x y', false],
    ['node --eval=x y', false],
    ['node -pe x', false],
    ['node --evaluate x.js', true],
    ['deno eval x', false],
    ['deno run x', true],
    ['perl -ne x y', false],
    ['gawk x', false],
    ['mawk x', false],
    ['nawk x', false],
  ])('a program that may run code nobody sees: %s understood %s', (line, understood) => {
    expect(only(line).understood).toBe(understood);
  });
});

describe('the files a command names', () => {
  it.each([
    ['tee a b', ['a', 'b']],
    ['tee -a a', ['a']],
    ['tee -- -a', ['-a']],
    ['chmod 600 a', ['a']],
    ['sed -i s/a/b/ f', ['f']],
    ['gsed --in-place s/a/b/ f', ['f']],
    ['perl -i -pe s/a/b/ f', ['f']],
    ['perl -pi.bak -e s/a/b/ f', ['f']],
    ['ruby -pi -e x f', ['f']],
    ['perl -Mstrict x.pl f', []],
    ['sed -ni s/a/b/ f', ['f']],
    ['sed --in-place=.bak s/a/b/ f', ['f']],
    ['sed -i -es/a/b/ f', ['f']],
    ['sed -i --expression=s/a/b/ f', ['f']],
    ['sed -e i f', []],
    ['dd if=a of=b', ['b']],
    ['sort -uo b a', ['b']],
    ['sort --output=b a', ['b']],
    ['sort --output b a', ['b']],
    ['curl -sSLo b https://a.b', ['b']],
    ['wget -Ob https://a.b', ['b']],
    ['patch b a.diff', ['b', 'a.diff']],
    ['git checkout -- b', ['b']],
    ['git restore b', ['b']],
    ['git status b', []],
    ['cp a d/../b', ['d/../b', 'd/../b/a']],
    ['sed s/a/b/ f', []],
    ['grep -i a f', []],
    ['mv a/x b', ['b', 'b/x', 'a/x']],
    ['cp a/x b', ['b', 'b/x']],
    ['cp --weird a/x b', ['b', 'b/x']],
    ['cp --weird -t b a/x', ['b', 'b/x']],
    ['cp --weird --target-directory b a/x', ['b', 'b/x']],
    ['cp --weird -tb a/x', ['b', 'b/x']],
    ['cp --weird --target-directory=b a/x', ['b', 'b/x']],
    ['install a/x b', ['b', 'b/x']],
    ['ln -s a/x b', ['b', 'b/x']],
    ['cat a > b 2>&1', ['b']],
    ['cat a', []],
  ])('%s changes %j', (line, writes) => {
    expect(filesOf(only(line)).writes).toEqual(writes);
  });

  it.each([
    ['dd if=x', ['if=x', 'x']],
    ['a b=', ['b=']],
    ['git show HEAD:x', ['show', 'HEAD:x', 'x']],
    ['a b:', ['b:']],
    ['a https://b.c/d', ['https://b.c/d']],
    ['a <b', ['b']],
    ['a <<<b', []],
  ])('%s may read %j', (line, reads) => {
    expect(filesOf(only(line)).reads).toEqual(reads);
  });
});

describe('the folders a command walks', () => {
  it.each<[string, string[], string[]]>([
    ['grep x src', [], []],
    ['grep -r x', ['.'], []],
    ['grep --color -r --include "*.ts" -- -x src', ['src'], []],
    ['grep --context=3 --recursive x src', ['src'], []],
    ['grep -r --regexp x src', ['src'], []],
    ['grep -rf patterns src', ['src'], []],
    ['grep -rm5 x src', ['src'], []],
    ['grep --directories=recurse x src', ['src'], []],
    ['grep -d skip x src', [], []],
    ['ls -R', ['.'], []],
    ['ls --recursive a b', ['a', 'b'], []],
    ['diff -r a b', ['a', 'b'], []],
    ['chmod -R 755 a b', [], ['a', 'b']],
    ['chmod -R --reference c a', [], ['a']],
    ['cp -r a', ['a'], []],
    ['rsync --remove-source-files a/x b', ['a/x'], ['a/x', 'b', 'b/x']],
    ['scp a/x b', ['a/x'], ['b', 'b/x']],
    ['tar -cf o.tar -C d a /b', ['d/a', '/b'], []],
    ['tar cfC o.tar d a', ['d/a'], []],
    ['tar tf o.tar', [], []],
    ['tar xf o.tar', [], ['.']],
    ['tar -xf o.tar -C d', [], ['d']],
    ['tar xPf o.tar', [], ['/']],
    ['zip o.zip a', [], ['o.zip']],
    ['zip -r o.zip a -x b c', ['a'], ['o.zip']],
    ['zip -rm o.zip a', ['a'], ['o.zip', 'a']],
    ['zip -r -O new.zip o.zip a', ['a'], ['o.zip', 'new.zip']],
    ['unzip o.zip', [], ['.']],
    ['unzip -l o.zip', [], []],
    ['unzip o.zip -d d', [], ['d']],
    ['find', ['.'], []],
    ['find -L -O3 -D tree a b -name x', ['a', 'b'], []],
    ['find \\( -name x \\)', ['.'], []],
    ['find a \\! -name x', ['a'], []],
    ['cat a', [], []],
  ])('%s', (line, readsInto, writesInto) => {
    const { argv } = only(line);
    expect(subtreesOf(argv[0], argv)).toEqual({ readsInto, writesInto, known: true });
  });

  it.each([
    ['grep --frob=src x', ['.', '--frob=src', 'src', 'x']],
    ['grep -rm', ['.', '-rm']],
    ['grep -r --file', ['.', '-r', '--file']],
    ['rm -y= a', ['.', '-y=', 'a']],
  ])('every word of %s counts, as its options are not known', (line, every) => {
    const { argv } = only(line);
    expect(subtreesOf(argv[0], argv)).toEqual({
      readsInto: every,
      writesInto: every,
      known: false,
    });
  });
});

describe('the paths of a command acceptEdits runs', () => {
  it.each([
    ['mkdir -p a b', ['a', 'b']],
    ['mkdir -m 755 a', ['a']],
    ['mkdir -m755 a', ['a']],
    ['mkdir --mode=755 a', ['a']],
    ['mkdir --mode 755 a', ['a']],
    ['mkdir --parents a', ['a']],
    ['touch -r c a', ['c', 'a']],
    ['touch --reference=c a', ['c', 'a']],
    ['touch --reference c a', ['c', 'a']],
    ['mv -ft d a', ['d', 'a']],
    ['cp -- -a b', ['-a', 'b']],
    ['cp - b', ['-', 'b']],
    ['mkdir -m', undefined],
    ['touch --date', undefined],
    ['cp --parents a b', undefined],
  ])('%s touches %j', (line, paths) => {
    expect(editCommandPaths(only(line))).toEqual(paths);
  });
});

describe('the commands plan mode runs', () => {
  const reads = (line: string) => isReadOnlyCommand(only(line), { trustRepository: true });

  it.each([
    'tail --lines 5 a',
    'head -5 a',
    'cat -- -x',
    'find -L . -type f -name x',
    'date -I',
    'date -Iseconds',
    'date --rfc-3339=ns',
    'date -r a',
    'date --reference a',
    'date --reference=a',
    'git branch -al x',
    'git log -n 5',
    'git log -p --no-ext-diff --no-textconv',
    'git stash list',
    'git stash list -p --no-ext-diff --no-textconv',
    'ls 2>&1',
  ])('runs %s', (line) => {
    expect(reads(line)).toBe(true);
  });

  it.each([
    'cat --number=3 a',
    'tail --lines',
    'head -x a',
    'find . -regex x',
    'date -Ifoo',
    'date --iso-8601=foo',
    'date --rfc-3339=hours',
    'date -r',
    'git log --patch',
    'git log -pn 1',
    'git log -1p',
    'git stash list -p',
    'git stash list --patch',
    'git branch -a x',
    'git constructor',
    'git --version',
  ])('refuses %s', (line) => {
    expect(reads(line)).toBe(false);
  });
});

describe('command lines the sandbox may allow by itself', () => {
  it.each([
    ['make all', true],
    ['make CC:=x', false],
    ['make a.b=x', false],
    ['npm run CC=x', true],
    ['readonly A', true],
    ['ls -x', true],
    ['set -ea', false],
    ['set -o pipefail', true],
    ['hash -r', true],
    ['hash -dp x', false],
    ['mkdir -p x', true],
    ['bash -- x.sh', true],
    ['bash --', false],
    ['bash -o pipefail', false],
    ['bash --norc', false],
    ['bash -s x', false],
  ])('%s: %s', (line, plain) => {
    expect(plainForSandbox(parseCommandLine(line))).toBe(plain);
  });
});

describe('removals of what must not be lost', () => {
  const root = '/home/dev/project';
  const found = (line: string) =>
    criticalRemoval(parseCommandLine(line, { home: '/home/dev' }), root, root, {
      home: '/home/dev',
    });

  it.each([
    ['rm -rf src/.gi?', 'src/.gi?'],
    ['rm -rf src/.[', 'src/.['],
    ['rm -rf src/.g*t', 'src/.g*t'],
    ['rm -rf src/.*t', 'src/.*t'],
    ['rm -rf src/.[!.]*', 'src/.[!.]*'],
    ['rm -rf src/.[[:alpha:]]it', 'src/.[[:alpha:]]it'],
    ['rm -rf {/,{x}}', '{/,{x}}'],
    ["rm -rf $'/\\0x'", '/'],
    ['env a.b=1 rm -rf ~', '/home/dev'],
    ['A+=1 rm -rf ~', '/home/dev'],
    ['rsync -a --del x/ ./', './'],
    ['mv --target-directory /tmp .git', '.git'],
    ['mv --target-directory=/tmp .git', '.git'],
    ['mv -t/tmp .git', '.git'],
    ['rsync --remove-source-files .git/ /tmp/x', '.git/'],
    ['cd src; rm x', 'x'],
  ])('%s is stopped at %s', (line, target) => {
    expect(found(line)).toBe(target);
  });

  it.each([
    'rm -rf src/.[x]it',
    'rm -rf src/.[!g]it',
    'rm -rf src/.s*',
    'rsync --remove-source-files src/ /home/dev',
    'rsync --delete .',
    'find . -exec ls rm +',
    'cd src; rm /tmp/x',
  ])('%s goes on', (line) => {
    expect(found(line)).toBeUndefined();
  });
});

describe('matchesCommandPattern', () => {
  it.each([
    ['ls', '', true],
    ['ls', '*', true],
    ['git push x', ' git   push * ', true],
  ])('%j against %j: %s', (command, pattern, expected) => {
    expect(matchesCommandPattern(command, pattern)).toBe(expected);
  });
});
