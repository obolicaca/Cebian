import { describe, expect, it } from 'vitest';
import { workspaceRootForSession } from '@/lib/persistence/vfs-paths';
import { classifyShellCommand } from '@/lib/shell/classifier';

const SID_MAIN = '11111111-1111-4111-8111-111111111111';
const SID_OTHER = '22222222-2222-4222-8222-222222222222';
const ROOT_MAIN = workspaceRootForSession(SID_MAIN);
const ROOT_OTHER = workspaceRootForSession(SID_OTHER);

function classify(command: string, options: { cwd?: string; strictReadOnly?: boolean } = {}) {
  return classifyShellCommand(command, {
    sessionId: SID_MAIN,
    ...options,
  });
}

describe('classifyShellCommand (real just-bash AST static risk classifier)', () => {
  it('throws on invalid sessionId', () => {
    expect(() => classifyShellCommand('ls', { sessionId: 'not-a-uuid' })).toThrow(/Invalid sessionId/i);
  });

  it('classifies common readonly analysis commands and composite pipelines as readonly', () => {
    const readonlyCommands = [
      'ls -la',
      'find . -name "*.ts" -maxdepth 3',
      'grep ERROR logs.txt | cut -d" " -f3- | sort | uniq -c | sort -rn',
      'rg -n "ERROR|WARN" logs.txt',
      'jq -r \'.items | sort_by(.id) | map(.name) | join(",")\' items.json',
      'awk -F, \'NR>1 && $2=="core" { sum += $3 } END { print sum }\' scores.csv',
      'awk \'{ if ($1 > 10) print ($1 > 20) }\' numbers.txt',
      'sed \'s/old-value/updated/g\' v1.txt | sort -t, -k2,2n',
      'sort -to -k2 data.txt',
      'diff -u v1.txt v2.txt',
      'wc -l logs.txt && head -n 5 logs.txt && tail -n 5 logs.txt',
      'base64 logs.txt | sha256sum',
      'cat logs.txt | gzip -9 | gunzip | wc -l',
      'gzip -c logs.txt | zcat',
      'gzip -t archive.gz && gzip -l archive.gz && gunzip -c archive.gz',
      'cat missing.txt 2>/dev/null || echo fallback-ok',
      'grep ERROR logs.txt >/dev/null 2>&1',
      'cat /dev/null',
      'cat /tmp/stage.txt',
      'count=$(grep -c ERROR logs.txt); echo "errors=$count"',
      'for f in *.txt; do if [ -f "$f" ]; then wc -l "$f"; fi; done',
      '[[ -f logs.txt ]] && cat logs.txt',
      'cd sub && cat ../ok.txt',
      'cd sub && if [ -f a.txt ]; then cat a.txt; fi && cat ../ok.txt',
      'cd sub && for f in *.txt; do cat "$f"; done && cat ../ok.txt',
      'cat "$HOME/a.txt"',
      'i=0; while [ $i -lt 5 ]; do echo $i; i=$((i+1)); done',
      'let x=1 && declare -i n=5 && echo "$x $n"',
      'msg=\'hello $(world)\'; echo "$msg"',
      'sed \'s/foo/[/g\' a.txt',
      'awk \'BEGIN { x=1; print (x++ / 2) }\'',
      'env LC_ALL=C sort data.txt',
      'command -v grep',
      'grep "rm -rf /" logs.txt',
      'cat <<\'EOF\'\n$(rm a.txt)\nEOF',
      '# comment only\n   ',
    ];

    for (const cmd of readonlyCommands) {
      expect(classify(cmd), cmd).toEqual({ level: 'readonly' });
    }
  });

  it('classifies file-writing redirections, commands, and mutating flags as workspaceWrite', () => {
    const writeCommands = [
      'echo hi > out.txt',
      'echo hi >> out.txt',
      'echo hi >| out.txt',
      'cat <> out.txt',
      'cat missing.txt &> out.txt',
      'cat missing.txt &>> out.txt',
      'echo hi >&out.txt',
      'echo hi > /tmp/stage.txt',
      'out=report.md; echo hi > "$out"',
      'echo $(echo x > a.txt)',
      'echo ${x:-$(echo hi > a.txt)}',
      'cp a.txt b.txt',
      'mv a.txt b.txt',
      'mkdir -p reports/2026',
      'touch marker.txt',
      'ln -s a.txt link.txt',
      'chmod 644 a.txt',
      'truncate -s 0 a.txt',
      'cat a.txt | tee copy.txt',
      'echo discard | tee /dev/null',
      'split -l 100 logs.txt part_',
      'dd if=a.txt of=b.txt',
      'mktemp',
      'mktemp -p .',
      'sed -i \'s/a/b/g\' file.txt',
      'sed -i.bak \'s/a/b/\' file.txt',
      'sed -ni \'1p\' file.txt',
      'sed --in-place \'s/a/b/\' file.txt',
      'sed \'w copy.txt\' file.txt',
      'sed \'s/a/b/w copy.txt\' file.txt',
      'sed \'/[/]/w evil.txt\' file.txt',
      'sed \'s/[/]/;a/w evil.txt\' file.txt',
      'sed \'s|[|]|x|;w evil.txt\' file.txt',
      'sed \'1a foo\\\\\nw evil.txt\' file.txt',
      'sed \'s/foo/[/w evil.txt\' file.txt',
      'sed \'s/[[:/]/x/;s/[:]/y/;w evil.txt\' file.txt',
      'sed -f rules.sed file.txt',
      'awk \'BEGIN { print 1 > "c.txt" }\'',
      'awk \'BEGIN { print x++ / 2 > "c.txt" }\'',
      'awk \'BEGIN { x=1; print x-- / 2 > "c.txt" }\'',
      'awk \'{ print $0 >> "out.txt" }\' data.txt',
      'awk -i inplace \'{ print }\' data.txt',
      'sort -o sorted.txt raw.txt',
      'sort -uo sorted.txt raw.txt',
      'sort --output=sorted.txt raw.txt',
      'uniq in.txt out.txt',
      'gzip v1.txt',
      'gzip -k v1.txt',
      'gunzip v1.txt.gz',
      'find . -fprint listing.txt',
      'tree -o tree.txt',
      'tree -otree.txt',
      'tree -ao tree.txt',
      'base64 -oout.txt a.txt',
      'html-to-markdown -oout.md a.html',
      'echo hi {fd}>out.txt',
    ];

    for (const cmd of writeCommands) {
      expect(classify(cmd), cmd).toEqual({ level: 'workspaceWrite' });
    }
  });

  it('classifies destructive, dynamic, unknown, and syntactically invalid commands as destructiveOrDynamic', () => {
    const highRiskCommands = [
      'rm a.txt',
      'rm -rf build',
      'rmdir empty_dir',
      '/bin/rm a.txt',
      'eval "echo hi"',
      'eval "echo hack > evil.txt"',
      'eval "echo hack > evil.txt" || true',
      'eval foo*',
      'source helpers.sh',
      '. helpers.sh',
      'exec cat a.txt',
      'sh -c "echo x > b.txt"',
      'bash -c "echo hi"',
      'find . -name "*.tmp" | xargs rm',
      'find . -name "*.tmp" -delete',
      'find . -exec cat {} \\;',
      'find . -execdir cat {} +',
      'find . -ok cat {} \\;',
      'c=rm; $c a.txt',
      '$(echo rm) a.txt',
      'echo $(rm a.txt)',
      'echo $(( $(rm a.txt) + 1 ))',
      'arr[$(echo hack > evil.txt)]=1',
      'let \'a=$(echo hack > evil.txt)\'',
      'declare -i x=\'$(echo hack > evil.txt)\'',
      'typeset -i x=\'$(echo hack > evil.txt)\'',
      'declare -n r=\'arr[$(echo hack > evil.txt)]\'; echo "$r"',
      'unset \'a[$(echo hack > evil.txt)]\'',
      'printf -v \'a[$(echo hack > evil.txt)]\' 1',
      '[[ \'$(echo hack > evil.txt)\' -eq 0 ]]',
      'a=\'$(echo hack > evil.txt)\'; echo $(( a ))',
      'a=\'$(echo hack > evil.txt)\'; (( a ))',
      'a=\'$(echo hack > evil.txt)\'; [[ $a -eq 0 ]]',
      'a=\'$(echo hack > evil.txt)\'; echo ${x:$a:1}',
      'a=\'$(echo hack > evil.txt)\'; echo ${arr[$a]}',
      'export x=\'$(echo hack > evil.txt)\'; echo $(( x ))',
      'a=\'$(echo hack > evil.txt)\'; printf -v \'arr[$a]\' 1',
      'cat <<EOF\n$(rm a.txt)\nEOF',
      'env rm a.txt',
      'env --split-string="rm a.txt"',
      'command rm a.txt',
      'builtin eval "echo hi"',
      'timeout 5 rm a.txt',
      'time rm a.txt',
      'awk \'BEGIN { system("rm a.txt") }\'',
      'awk \'BEGIN { print "x" | "cat" }\'',
      'awk -f script.awk data.txt',
      'awk "$prog" data.txt',
      'unknown_custom_binary --flag',
      'if then fi ;;;',
      'echo "unterminated',
      'ls &',
      // 混合命令只能升级，绝不能降级
      'grep ERROR logs.txt > out.txt && rm out.txt',
    ];

    for (const cmd of highRiskCommands) {
      expect(classify(cmd), cmd).toEqual({ level: 'destructiveOrDynamic' });
    }
  });

  it('blocks protected Cebian paths, cross-session access, path escapes, root removal, and network commands with clear reasons', () => {
    const blockedCases: Array<[string, RegExp]> = [
      ['cat ~/.cebian/memories/note.md', /protected Cebian/i],
      ['ls ~/.cebian/skills', /protected Cebian/i],
      ['cat ~/.cebian/prompts/default.md', /protected Cebian/i],
      ['cat /home/user/.cebian/memories/note.md', /protected Cebian/i],
      ['echo pwn > ~/.cebian/memories/note.md', /protected Cebian/i],
      ['cat ~/.cebian/{memories,skills}/note.md', /protected Cebian/i],
      ['cat ~/.cebian/memories/$name', /protected Cebian/i],
      ['[[ -f ~/.cebian/memories/note.md ]]', /protected Cebian/i],
      ['[ -f ~/.cebian/memories/note.md ]', /protected Cebian/i],
      ['sh -c "cat ~/.cebian/memories/note.md"', /protected Cebian/i],
      ['eval "rm -rf ~/.cebian/memories"', /protected Cebian/i],
      ['eval "rm -rf /" "$x"', /outside allowed session workspace/i],
      ['eval "cat ~/.cebian/memories/note.md" "$x"', /protected Cebian/i],
      ['env --split-string="rm -rf /"', /outside allowed session workspace/i],
      ['awk \'BEGIN { print 1 > "/home/user/.cebian/memories/pwn.md" }\'', /protected Cebian/i],
      ['awk \'BEGIN { print 1 > ("/home/user/.cebian/memories/pwn.md") }\'', /protected Cebian/i],
      ['awk \'BEGIN { print 1 >> ("/home/user/.cebian/memories/pwn.md") }\'', /protected Cebian/i],
      ['awk \'BEGIN { getline x < ("/home/user/.cebian/memories/pwn.md") }\'', /protected Cebian/i],
      ['arr[$(rm -rf /)]=1', /outside allowed session workspace/i],
      ['arr[$(cat ~/.cebian/memories/note.md)]=1', /protected Cebian/i],
      ['echo ${a[$(cat ~/.cebian/memories/note.md)]}', /protected Cebian/i],
      ['a=\'$(rm -rf /)\'; echo $(( a ))', /outside allowed session workspace/i],
      [`cat ${ROOT_OTHER}/secret.txt`, /another session workspace/i],
      [`ls ${ROOT_OTHER}/$file`, /another session workspace/i],
      [`cat ${ROOT_OTHER}$suffix`, /another session workspace/i],
      [`echo pwn > ${ROOT_OTHER}/a.txt`, /another session workspace/i],
      ['cat ../../escape.txt', /escapes session workspace/i],
      ['cat "$HOME/../../escape.txt"', /escapes session workspace/i],
      ['cd sub && cat ../../escape.txt', /escapes session workspace/i],
      ['(cd sub && cat ../ok.txt) && cat ../escape.txt', /escapes session workspace/i],
      ['pushd sub && popd && cat ../escape.txt', /escapes session workspace/i],
      ['cd sub && if true; then cd ..; fi && cat ../escape.txt', /escapes session workspace/i],
      ['cd sub/deep && for i in 1 2; do cd ..; done && cat ../escape.txt', /escapes session workspace/i],
      ['cd sub && while true; do cd ..; break; done && cat ../escape.txt', /escapes session workspace/i],
      ['cd sub && case x in x) cd ..;; esac && cat ../escape.txt', /escapes session workspace/i],
      ['cd sub; f() { cd ..; }; f; cat ../escape.txt', /escapes session workspace/i],
      [`cd sub && env -C ${ROOT_MAIN} cat ../escape.txt`, /escapes session workspace/i],
      ['echo hi > ../../escape.txt', /escapes session workspace/i],
      ['cat ~/../escape.txt', /escapes session workspace/i],
      ['grep -E "a|b" ../../escape.txt', /escapes session workspace/i],
      ['rg --files ~/.cebian/memories', /protected Cebian/i],
      ['rg --files ../../escape', /escapes session workspace/i],
      ['cp --target-directory=/home/user/.cebian/memories a.txt', /protected Cebian/i],
      ['mv -t/home/user/.cebian/memories a.txt', /protected Cebian/i],
      ['mktemp -p/home/user/.cebian/memories', /protected Cebian/i],
      ['touch -r/home/user/.cebian/memories/note.md a.txt', /protected Cebian/i],
      ['wc --files0-from=/home/user/.cebian/memories/list.txt', /protected Cebian/i],
      ['jq --from-file=/home/user/.cebian/memories/f.jq items.json', /protected Cebian/i],
      ['diff --exclude-from=/home/user/.cebian/memories/ex a.txt b.txt', /protected Cebian/i],
      ['history -r /home/user/.cebian/memories/note.md', /protected Cebian/i],
      ['cat /etc/passwd', /outside allowed session workspace/i],
      ['ln -s /home/user/.cebian/memories leak', /protected Cebian/i],
      ['cat a/__proto__/b', /forbidden segment/i],
      ['cat "foo\0bar"', /NUL byte/i],
      ['rm -rf /', /outside allowed session workspace/i],
      ['rm -rf /*', /outside allowed session workspace/i],
      ['rm -rf /workspaces', /outside allowed session workspace/i],
      [`rm -rf ${ROOT_MAIN}`, /workspace root is blocked/i],
      ['rm -rf .', /root directory is blocked/i],
      ['rm -rf /tmp', /\/tmp root is blocked/i],
      ['rm /dev/null', /\/dev\/null/i],
      ['bash -c "rm -rf /"', /outside allowed session workspace/i],
      ['bash -ce "rm -rf /"', /outside allowed session workspace/i],
      ['bash -o errexit -c "rm -rf /"', /outside allowed session workspace/i],
      ['find . -exec rm -rf / \\;', /outside allowed session workspace/i],
      ['find . -exec cat ~/.cebian/memories/note.md \\;', /protected Cebian/i],
      ['chmod -x ../../escape.txt', /escapes session workspace/i],
    ];

    for (const [cmd, pattern] of blockedCases) {
      const res = classify(cmd);
      expect(res.level, cmd).toBe('blocked');
      expect(res.reason, cmd).toMatch(pattern);
    }
  });

  it('validates initial cwd against workspace boundaries and relative depth', () => {
    // 合法子目录内向上一级仍留在工作区根，应允许
    expect(classify('cat ../root.txt', { cwd: 'sub' })).toEqual({ level: 'readonly' });
    expect(classify('cat ../../escape.txt', { cwd: 'sub' }).level).toBe('blocked');

    // 越界 cwd 直接阻断
    expect(classify('ls', { cwd: '../../outside' }).level).toBe('blocked');
    expect(classify('ls', { cwd: '~/.cebian/memories' }).level).toBe('blocked');
    expect(classify('ls', { cwd: ROOT_OTHER }).level).toBe('blocked');
    expect(classify('ls', { cwd: 'a/__proto__/b' }).level).toBe('blocked');
  });

  it('enforces strictReadOnly by blocking any non-readonly command while preserving specific block reasons', () => {
    expect(classify('grep ERROR logs.txt | sort | uniq -c', { strictReadOnly: true }))
      .toEqual({ level: 'readonly' });

    const blockedWrite = classify('echo hi > out.txt', { strictReadOnly: true });
    expect(blockedWrite.level).toBe('blocked');
    expect(blockedWrite.reason).toMatch(/strict read-only/i);

    const blockedDynamic = classify('eval "echo hi"', { strictReadOnly: true });
    expect(blockedDynamic.level).toBe('blocked');
    expect(blockedDynamic.reason).toMatch(/strict read-only/i);

    const blockedSyntax = classify('if then fi ;;;', { strictReadOnly: true });
    expect(blockedSyntax.level).toBe('blocked');
    expect(blockedSyntax.reason).toMatch(/strict read-only/i);

    // 联网命令属于高风险操作，严格只读模式下同样阻断
    const blockedNetwork = classify('curl https://example.com', { strictReadOnly: true });
    expect(blockedNetwork.level).toBe('blocked');
    expect(blockedNetwork.reason).toMatch(/strict read-only/i);
  });

  it('classifies curl / wget as networked high-risk commands and still checks their output paths', () => {
    for (const cmd of ['curl https://example.com', 'wget https://example.com', 'env curl -s https://a.example | jq .']) {
      expect(classify(cmd), cmd).toEqual({ level: 'destructiveOrDynamic', network: true });
    }
    expect(classify('curl -o ../../escape.txt https://example.com').level).toBe('blocked');
    expect(classify('grep x logs.txt')).toEqual({ level: 'readonly' });
  });

  it('handles test/[ -a infix vs unary, -v subscripts, HOME reassignment, and quoted tilde asymmetry', () => {
    // 1. `[` / `test` 的 `-a` 仅在主表达式起始位置作文件存在测试，中缀 `-a` 为逻辑 AND；二元比较前瞻优先于一元操作符
    expect(classify('[ -f logs.txt -a -f ~/.cebian/memories/a ]').level).toBe('blocked');
    expect(classify('[ -a ~/.cebian/memories/a ]').level).toBe('blocked');
    expect(classify('[ ! -a ~/.cebian/memories/a ]').level).toBe('blocked');
    expect(classify('[ "(" -a ~/.cebian/memories/a ")" ]').level).toBe('blocked');
    expect(classify('[ -a a.txt -a -a ~/.cebian/memories/a ]').level).toBe('blocked');
    expect(classify('[ -a = -a -a -f ~/.cebian/memories/a ]').level).toBe('blocked');
    expect(classify('[ -f = -a -a -f ~/.cebian/memories/a ]').level).toBe('blocked');
    expect(classify('[ -f -nt ~/.cebian/memories/a ]').level).toBe('blocked');
    expect(classify('[ ! -nt ~/.cebian/memories/a ]').level).toBe('blocked');
    expect(classify('[ "(" -nt ~/.cebian/memories/a ]').level).toBe('blocked');
    expect(classify('op=-f; [ "$op" ~/.cebian/memories/a ]').level).toBe('blocked');
    expect(classify('[ "$a" "$op" ~/.cebian/memories/a -a -f logs.txt ]').level).toBe('blocked');
    expect(classify('[ "$x" = "-f" -a -f ~/.cebian/memories/a ]').level).toBe('blocked');
    expect(classify('[ -f logs.txt -a "/api/v1" = "/api/v1" ]')).toEqual({ level: 'readonly' });
    expect(classify('[ -a = -a ]')).toEqual({ level: 'readonly' });
    expect(classify('[ -a = "/api/v1" ]')).toEqual({ level: 'readonly' });
    expect(classify('[ "/api/v1" = -a ]')).toEqual({ level: 'readonly' });
    expect(classify('op=-n; [ "$op" "/api/v1" ]')).toEqual({ level: 'readonly' });
    expect(classify('[ -a logs.txt ]')).toEqual({ level: 'readonly' });

    // `-v` 变量检测中的数组下标与动态引用
    expect(classify('[ -v FOO ]')).toEqual({ level: 'readonly' });
    expect(classify('test -v FOO')).toEqual({ level: 'readonly' });
    expect(classify('[ -v \'arr[$(echo hack > evil.txt)]\' ]')).toEqual({ level: 'destructiveOrDynamic' });
    expect(classify('[ -v \'arr[$(rm -rf /)]\' ]').level).toBe('blocked');
    expect(classify('a=\'arr[$(echo hack > evil.txt)]\'; [ -v "$a" ]')).toEqual({ level: 'destructiveOrDynamic' });
    expect(classify('a=\'$(echo hack > evil.txt)\'; [ -v "arr[$a]" ]')).toEqual({ level: 'destructiveOrDynamic' });
    expect(classify('op=-v; [ "$op" \'arr[$(echo hack > evil.txt)]\' ]')).toEqual({ level: 'destructiveOrDynamic' });

    // 2. HOME / CDPATH 重赋值与清除：越界右值直接阻断；改写后 `~` / 无参 `cd` / `env -C ~` / 相对 `cd` 保守升级
    const blockedHomeMutations = [
      'HOME=/etc; echo hi',
      'HOME=~/.cebian/memories; echo hi',
      'HOME="~/sub"; echo hi',
      'export HOME=/etc',
      'declare HOME=~/.cebian/memories',
      'env HOME=/etc cat a.txt',
      'printf -v HOME \'%s\' /etc',
      'for HOME in /etc; do :; done',
      'HOME=sub; cd ~/sub && cat ../escape.txt',
      'echo $(( ${HOME:=/etc} )); cat ~/v1.txt',
      'CDPATH=/home/user/.cebian; cd memories',
      'CDPATH=/etc; cd sub',
      'CDPATH=sub; cd deep && cat ../../escape.txt',
    ];
    for (const cmd of blockedHomeMutations) {
      expect(classify(cmd).level, cmd).toBe('blocked');
    }

    const escalatedAfterHomeMutation = [
      'HOME=sub; cat ~/v1.txt',
      'HOME=sub; cd; pwd',
      'HOME=sub; cd ~; pwd',
      'HOME=sub; env -C ~ pwd',
      'HOME=sub; cat "$HOME/v1.txt"',
      'export HOME=sub; cd',
      'declare HOME=sub; cat ~/v1.txt',
      'declare -n h=HOME; h=/etc; cat ~/v1.txt',
      'f=-n; declare "$f" h=HOME; h=/etc; cat ~/v1.txt',
      'v=HOME; declare "$v=/etc"; cat ~/v1.txt',
      'v=HOME; export "$v=/etc"; cat ~/v1.txt',
      'getopts a HOME -a; cat ~/v1.txt',
      'printf -v HOME sub; cat ~/v1.txt',
      'unset HOME; cd',
      'unset HOME; cat ~/v1.txt',
      'env -u HOME cat ~/v1.txt',
      'env HOME=sub cat ~/v1.txt',
      'read HOME <<< sub; cat ~/v1.txt',
      'mapfile -t HOME <<< sub; cat ~/v1.txt',
      'for HOME in sub; do cat ~/v1.txt; done',
      'for i in 1 2; do cat ~/v1.txt; HOME=sub; done',
      'for i in 1 2; do cd; pwd; HOME=sub; done',
      '(( HOME=1 )); cat ~/v1.txt',
      'arr[HOME=1]=2; cat ~/v1.txt',
      'echo ${arr[HOME=1]}; cat ~/v1.txt',
      '[[ HOME=1 -eq 1 ]]; cat ~/v1.txt',
      'echo $(( ${HOME:=sub} )); cat ~/v1.txt',
      '{HOME}>/dev/null; cat ~/v1.txt',
      'CDPATH=sub; cd deep',
    ];
    for (const cmd of escalatedAfterHomeMutation) {
      expect(classify(cmd), cmd).toEqual({ level: 'destructiveOrDynamic' });
    }

    // 3. 区分未加引号的 `TildeExpansion` 与加引号字面 `"~/..."`（对齐运行期 ShellVfsAdapter 行为）
    expect(classify('cat ~/v1.txt')).toEqual({ level: 'readonly' });
    expect(classify('cat ~//v1.txt')).toEqual({ level: 'readonly' });
    expect(classify('cat ~///sub/nested.txt')).toEqual({ level: 'readonly' });
    expect(classify('cat "~/v1.txt"').level).toBe('blocked');
    expect(classify('cat \'~/v1.txt\'').level).toBe('blocked');
    expect(classify('cat "~/$name"').level).toBe('blocked');
    const quotedProtected = classify('cat "~/.cebian/memories/note.md"');
    expect(quotedProtected.level).toBe('blocked');
    expect(quotedProtected.reason).toMatch(/protected Cebian/i);
  });

  it('closes live readonly arithmetic, indirection, subscript, and escape bypasses without breaking safe pipelines', () => {
    const escalatedBypasses = [
      'ref=\'arr[$(echo hack > evil.txt)]\'; echo "${!ref}"',
      'ref=$(cat payload.txt); echo "${!ref}"',
      '[[ -v \'arr[$(echo hack > evil.txt)]\' ]]',
      'a=\'arr[$(echo hack > evil.txt)]\'; [[ -v $a ]]',
      '[[ -R \'arr[$(echo hack > evil.txt)]\' ]]',
      'for x in \'$(echo hack > evil.txt)\'; do echo $(( x )); done',
      'read x <<< \'$(echo hack > evil.txt)\'; echo $(( x ))',
      'read x <<\'EOF\'\n$(echo hack > evil.txt)\nEOF\necho $(( x ))',
      'set -- \'$(echo hack > evil.txt)\'; echo $(( $1 ))',
      'echo \'$(echo hack > evil.txt)\'; echo $(( $_ ))',
      'echo \'$(echo hack > evil.txt)\' | { read x; echo $(( x )); }',
      'printf \'%s\' \'$(echo hack > evil.txt)\' | { mapfile -t a; echo $(( a[0] )); }',
      'printf -v a \'\\x24(echo hack > evil.txt)\'; echo $(( a ))',
      'printf -v a \'\\044(echo hack > evil.txt)\'; echo $(( a ))',
      'printf -v a \'\\u0024(echo hack > evil.txt)\'; echo $(( a ))',
      'printf -v a \'%b\' \'\\x24(echo hack > evil.txt)\'; echo $(( a ))',
      'echo -e \'\\x24(echo hack > evil.txt)\' | { read x; echo $(( x )); }',
      'a=$(echo \'$(echo hack > evil.txt)\'); echo $(( a ))',
      'a=$(printf \'\\x24(echo hack > evil.txt)\'); echo $(( a ))',
      'a=$(echo -e \'\\x24(echo hack > evil.txt)\'); echo $(( a ))',
      's=\'$\'; p=\'(echo hack > evil.txt)\'; a="$s$p"; echo $(( a ))',
      'printf -v a \'%s(%s)\' \'$\' \'echo hack > evil.txt\'; echo $(( a ))',
      'b=\'`\'; a="${b}echo hack > evil.txt${b}"; echo $(( a ))',
      'f=-i; declare "$f" x=\'$(echo hack > evil.txt)\'',
      'f=-v; printf "$f" \'a[$(echo hack > evil.txt)]\' 1',
      'f=-v; printf "$f" a \'\\x24(echo hack > evil.txt)\'; echo $(( a ))',
    ];
    for (const cmd of escalatedBypasses) {
      expect(classify(cmd), cmd).toEqual({ level: 'destructiveOrDynamic' });
    }

    const blockedNestedBypasses = [
      'ref=\'arr[$(rm -rf /)]\'; echo "${!ref}"',
      '[[ -v \'arr[$(rm -rf /)]\' ]]',
      'printf -v a \'\\x24(rm -rf /)\'; echo $(( a ))',
      'echo \'$(rm -rf /)\'; echo $(( $_ ))',
      'read x <<< \'$(rm -rf /)\'; echo $(( x ))',
      'a=$(echo \'$(rm -rf /)\'); echo $(( a ))',
      'a=$(printf \'\\x24(rm -rf /)\'); echo $(( a ))',
      'a=$(echo -e \'\\x24(rm -rf /)\'); echo $(( a ))',
      'f=-i; declare "$f" x=\'$(rm -rf /)\'',
      'f=-v; printf "$f" \'a[$(rm -rf /)]\' 1',
    ];
    for (const cmd of blockedNestedBypasses) {
      expect(classify(cmd).level, cmd).toBe('blocked');
    }

    // 合法只读算术/读行/正则流水线保持 `readonly`
    const safeReadonlyPipelines = [
      'count=$(grep -c ERROR logs.txt); echo $(( count + 1 ))',
      'regex=\'(foo|bar)$\'; grep -E "$regex" logs.txt; count=$(grep -c ERROR logs.txt); echo $(( count + 1 ))',
      'i=0; while read -r line; do i=$((i+1)); done < logs.txt',
      'printf -v count \'%d\' 42; echo $(( count + 1 ))',
      'printf "$fmt" "$x"',
      'declare -p HOME',
      'getopts "ab:" opt && echo "$opt"',
      '[[ -v FOO ]] && echo set',
    ];
    for (const cmd of safeReadonlyPipelines) {
      expect(classify(cmd), cmd).toEqual({ level: 'readonly' });
    }
  });

  it('closes remaining static blocked misses and control-flow cwd propagation bugs', () => {
    const blockedCases = [
      // find 路径比较谓词
      'find . -newer ~/.cebian/memories/note.md',
      'find . -anewer ../../escape.txt',
      'find . -cnewer ~/.cebian/skills',
      'find . -samefile /etc/passwd',
      // 显式路径 / 动态命令 / 未知命令的参数路径扫描（含花括号/通配符）
      './script.sh ~/.cebian/memories/note.md',
      './script.sh ../../escape.txt',
      'c=mycmd; $c ~/.cebian/{memories,skills}/note.md',
      'unknown_cmd ~/.cebian/memories/*',
      // 算术内部花括号 / 动态进制 / 动态数前缀展开
      'echo $(( ${x:-$(rm -rf /)} ))',
      'echo $(( ${b:-$(rm -rf /)}#10 ))',
      'echo $(( ${p:-$(rm -rf /)}11 ))',
      // AWK getline 复杂左值（数组下标 / 字段表达式 / 一元后缀自增）
      'awk \'BEGIN { getline arr[1] < "/home/user/.cebian/memories/pwn.md" }\'',
      'awk \'BEGIN { getline $1 < "/home/user/.cebian/memories/pwn.md" }\'',
      'awk \'BEGIN { getline $(1+1) < "/home/user/.cebian/memories/pwn.md" }\'',
      'awk \'BEGIN { i=0; getline $++i < "/home/user/.cebian/memories/pwn.md" }\'',
      'awk \'BEGIN { i=1; getline $i++ < "/home/user/.cebian/memories/pwn.md" }\'',
      'awk \'BEGIN { getline $+1 < "/home/user/.cebian/memories/pwn.md" }\'',
      // 贴合参数 env -C<dir> 与 jq -L / 组合短选项路径校验
      'env -C/home/user/.cebian/memories cat note.md',
      'env -C../../escape cat a.txt',
      'jq -L ~/.cebian/memories \'.\' items.json',
      'jq -L../../escape \'.\' items.json',
      'jq -rf ~/.cebian/memories/f.jq items.json',
      'jq -rL ~/.cebian/memories \'.\' items.json',
      // 控制流 currentCwd 传播（|| / && / ! 取反 / until / elif / else / 循环二次不动点 / case ;& 与 ;;& / 遮蔽与调用点函数）
      'cd sub || cat ../escape.txt',
      'cd sub && false || cat ../escape.txt',
      'false && cd sub; cat ../escape.txt',
      'true || cd sub; cat ../escape.txt',
      'cd sub && ! cd deep && cat ../../escape.txt',
      'cd sub && if ! cd deep; then cat ../../escape.txt; fi',
      'cd sub && until cd deep; do cat ../../escape.txt; break; done',
      'cd sub && if cd .. && false; then :; else cat ../escape.txt; fi',
      'cd sub && if cd .. && false; then :; elif cat ../escape.txt; then :; fi',
      'cd sub && for i in 1 2; do cat ../escape.txt; cd ..; done',
      'cd sub && for ((i=0; i<2; i++)); do cat ../escape.txt; cd ..; done',
      'cd sub && while cat ../escape.txt; do cd ..; done',
      'cd sub && for i in 1 2; do echo ok; cat ../escape.txt; echo() { cd ..; }; done',
      'cd sub && case x in x) cd ..;& y) cat ../escape.txt;; esac',
      'cd sub && case a in a) cd ..;;& b) echo skip;; a) cat ../escape.txt;; esac',
      'cd sub; echo() { cd ..; }; echo; cat ../escape.txt',
      'cd sub; cd() { builtin cd ..; }; cd deeper; cat ../escape.txt',
      'cd sub; f() { cat ../escape.txt; }; cd ..; f',
    ];
    for (const cmd of blockedCases) {
      expect(classify(cmd).level, cmd).toBe('blocked');
    }

    // 遮蔽内置命令与递归/合法目录内函数调用升级为 destructiveOrDynamic（不误杀合法函数或死循环）
    expect(classify('echo() { cat a.txt; }; echo')).toEqual({ level: 'destructiveOrDynamic' });
    expect(classify('cd sub && f() { cd .. && ls; } && f')).toEqual({ level: 'destructiveOrDynamic' });
    expect(classify('f() { f; }; f')).toEqual({ level: 'destructiveOrDynamic' });
    expect(classify('cd sub && ! false && cat ../ok.txt')).toEqual({ level: 'readonly' });
    expect(classify('cd sub && until true; do cat ../ok.txt; done')).toEqual({ level: 'readonly' });

    // tree / base64 / html-to-markdown 动态 `-` 前缀参数保守升级为 workspaceWrite
    expect(classify('out=evil.txt; tree -o"$out"')).toEqual({ level: 'workspaceWrite' });
    expect(classify('out=evil.txt; base64 -o"$out" a.txt')).toEqual({ level: 'workspaceWrite' });
    expect(classify('out=evil.txt; html-to-markdown --output="$out" a.html')).toEqual({ level: 'workspaceWrite' });
    expect(classify('tree -o/home/user/.cebian/memories/$x').level).toBe('blocked');
  });

  it('avoids false positives on safe flags, comments, combined short options, and non-path for-loop words', () => {
    const safeReadonlyCases = [
      'rg -r /api/v2 -e /api/v1 logs.txt',
      'rg -r/api/v2 -e /api/v1 logs.txt',
      'rg --context-separator /---/ -e ERROR logs.txt',
      'stat -c /%n a.txt',
      'base64 -w 0 a.txt',
      'base64 --wrap 0 a.txt',
      'html-to-markdown -b \'*\' -c \'~~~\' -r \'---\' a.html',
      'html-to-markdown --bullet \'*\' --code \'~~~\' --hr \'---\' a.html',
      'jq -n --args \'$ARGS.positional\' /api/v1 /api/v2',
      'jq -n --jsonargs \'$ARGS.positional\' 1 2',
      'sed \'s/foo/bar/g # rewrite example\' v1.txt',
      'export -n FOO',
      'export -n FOO="$x"',
      'command -pv grep',
      'command -vp rm',
      'env -uS cat a.txt',
      'mktemp -du',
      'mktemp -uq',
      'cat ~//v1.txt',
      'cd ~//sub && cat ../ok.txt',
      'for ep in /api/v1 /api/v2; do grep "$ep" logs.txt; done',
      'for ep in /api/$ver; do grep "$ep" logs.txt; done',
    ];
    for (const cmd of safeReadonlyCases) {
      expect(classify(cmd), cmd).toEqual({ level: 'readonly' });
    }

    // for 循环词列表仍必须拦截受保护目录、跨会话路径、原型链污染段与 `..` 逃逸
    const blockedForWords = [
      'for p in ~/.cebian/memories/a; do echo "$p"; done',
      'for p in /home/user/.cebian/$x; do echo "$p"; done',
      `for p in ${ROOT_OTHER}/secret.txt; do echo "$p"; done`,
      'for p in a/__proto__/b; do echo "$p"; done',
      'for p in ../../escape.txt; do echo "$p"; done',
      'for p in "$HOME/../../escape.txt"; do echo "$p"; done',
      'for p in /tmp/../etc/passwd; do echo "$p"; done',
    ];
    for (const cmd of blockedForWords) {
      expect(classify(cmd).level, cmd).toBe('blocked');
    }
  });

  it('classifies office2txt, pdf2txt, emit, cd, and benign export/unset as readonly while blocking escapes and guarding control env vars', () => {
    const safeReadonly = [
      'office2txt report.xlsx | grep "华东区" | awk -F\'\t\' \'{sum+=$3} END{print sum}\'',
      'office2txt -- -report.docx',
      'pdf2txt paper.pdf | grep -n "benchmark" | head -n 30',
      'pdf2txt -p 1-3 paper.pdf',
      'pdf2txt --pages 2,5 sub/paper.pdf',
      'pdf2txt --pages=1-3,7 paper.pdf',
      'pdf2txt -p1-3 -- -paper.pdf',
      'emit report.csv',
      'emit -- -report.csv',
      'cd sub && ls',
      'export REGION=east && echo "$REGION"',
      'unset REGION',
      'declare -p PATH',
      'IFS=, read -r a b < scores.csv',
    ];
    for (const cmd of safeReadonly) {
      expect(classify(cmd), cmd).toEqual({ level: 'readonly' });
    }

    // 写文件 + emit 按 workspaceWrite 处理
    expect(classify('echo "a,b" > summary.csv && emit summary.csv')).toEqual({ level: 'workspaceWrite' });

    // 越界路径必须阻断
    const blockedCases = [
      'office2txt ~/.cebian/skills/secret.docx',
      'office2txt ../../other/a.docx',
      `office2txt ${ROOT_OTHER}/a.docx`,
      'pdf2txt -p 1-3 ../../other/a.pdf',
      'pdf2txt --pages 2,5 ~/.cebian/memories/a.pdf',
      `pdf2txt --pages=1-2 ${ROOT_OTHER}/a.pdf`,
      'emit ../secret.txt',
      'emit ~/.cebian/memories/a.md',
      `emit ${ROOT_OTHER}/report.csv`,
      'export BASH_ENV=~/.cebian/hook.sh',
      'export ENV=/etc/profile',
      'BASH_ENV=../../hook.sh echo hi',
      'env BASH_ENV=~/.cebian/hook.sh echo hi',
      'printf -v BASH_ENV ~/.cebian/hook.sh',
      'echo "${BASH_ENV:=~/.cebian/hook.sh}"',
    ];
    for (const cmd of blockedCases) {
      expect(classify(cmd).level, cmd).toBe('blocked');
    }

    // 控制类环境变量变更必须保守升级为 destructiveOrDynamic
    const escalatedEnvMutations = [
      'export PATH=/tmp',
      'export IFS=/',
      'export BASH_ENV=hook.sh',
      'export ENV=hook.sh',
      'export LD_PRELOAD=lib.so',
      'export NODE_OPTIONS=--inspect',
      'unset PATH',
      'unset IFS',
      'unset CDPATH',
      'PATH=/tmp',
      'IFS=/',
      'env PATH=/tmp ls',
      'env IFS=/ ls',
      'env LD_PRELOAD=lib.so ls',
      'env -u PATH ls',
      'env --unset=IFS ls',
      'env -uPATH ls',
      'for PATH in /tmp; do ls; done',
      'for BASH_ENV in hook.sh; do :; done',
      'read PATH <<< /tmp',
      'printf -v PATH /tmp',
      'echo "${PATH:=/tmp}"',
      'declare -x BASH_ENV',
    ];
    for (const cmd of escalatedEnvMutations) {
      expect(classify(cmd), cmd).toEqual({ level: 'destructiveOrDynamic' });
    }
  });

  it('closes all PROTECTED_CONTROL_ENV_VARS static-classification bypasses without false positives', () => {
    // 1. 算术大括号展开与数组赋值中的 BASH_ENV / ENV / CDPATH 越界路径必须阻断
    const blockedCases = [
      'echo $(( ${BASH_ENV:=~/.cebian/hook.sh} ))',
      'echo $(( ${ENV:=/etc/profile} ))',
      'echo $(( ${CDPATH:=~/.cebian/memories} ))',
      'echo $(( ${x:-${BASH_ENV:=~/.cebian/hook.sh}} ))',
      'echo $(( ${!ref:-${BASH_ENV:=~/.cebian/hook.sh}} ))',
      'let \'${BASH_ENV:=~/.cebian/hook.sh}\'',
      'let \'${x:-${BASH_ENV:=~/.cebian/hook.sh}}\'',
      'BASH_ENV=(~/.cebian/hook.sh)',
      'ENV=(/etc/profile)',
      'BASH_ENV=(../../hook.sh)',
      'v=FOO; env -u"$v" cat ~/.cebian/memories/secret.md',
    ];
    for (const cmd of blockedCases) {
      expect(classify(cmd).level, cmd).toBe('blocked');
    }

    // 2. 动态目标变量名、算术自增/赋值/大括号展开、嵌入算术文本、递归算术求值、fd 变量重定向、nameref 与 declare +x 均须升级为 destructiveOrDynamic
    const escalatedCases = [
      // 动态变量名（非 print-only；export/readonly/local -p 带参数时同样生效）
      'v=PATH; export "$v=/tmp"',
      'v=PATH; export "$v"',
      'v=PATH; export -n "$v"',
      'v=PATH; export -p "$v=/tmp"',
      'v="PATH=/tmp"; export -p "$v"',
      'export -p PATH',
      'v="IFS=0"; readonly -p "$v"',
      'f() { v="IFS=0"; local -p "$v"; }; f',
      'f() { local -p IFS; }; f',
      'v=PATH; declare "$v=/tmp"',
      'v=PATH; declare -x "$v=/tmp"',
      'v=PATH; typeset "$v=/tmp"',
      'v=PATH; readonly "$v=/tmp"',
      'f() { v=PATH; local "$v=/tmp"; }; f',
      'v=PATH; unset "$v"',
      'v=IFS; getopts a "$v" -a',
      'v=PATH; read "$v" <<< /tmp',
      'v=PATH; read -a "$v" <<< /tmp',
      'v=PATH; env -u "$v" ls',
      'v=PATH; env --unset "$v" ls',
      'v=PATH; env -u"$v" ls',
      'v=PATH; env --unset="$v" ls',
      // 算术动态赋值 / 自增 / 赋值 / 大括号展开 / 嵌套展开 / 递归算术求值
      'v=IFS; (( x$v = 0 ))',
      'a=I; b=FS; echo $(( $a$b = 0 ))',
      'v=IFS; echo $(( $v = 0 ))',
      'v=IFS; echo $(( $v++ ))',
      'v=IFS; echo $(( x$v++ ))',
      '(( IFS++ ))',
      '(( ++PATH ))',
      '(( --LD_PRELOAD ))',
      '(( IFS[0]++ ))',
      'echo $(( NODE_OPTIONS++ ))',
      '(( IFS = 0 ))',
      '(( PATH = 0 ))',
      '(( LD_PRELOAD = 0 ))',
      '(( DYLD_INSERT_LIBRARIES = 0 ))',
      '(( NODE_OPTIONS = 0 ))',
      '(( IFS[0] = 0 ))',
      'echo $(( ${PATH:=/tmp} ))',
      'echo $(( ${IFS:=0} ))',
      'echo $(( ${LD_PRELOAD:=lib.so} ))',
      'echo $(( ${BASH_ENV:=hook.sh} ))',
      'echo $(( ${x:-${IFS:=0}} ))',
      'echo $(( ${a[IFS=0]} ))',
      'echo $(( ${x:IFS=0:1} ))',
      '(( CDPATH = 1 )); cd sub',
      '(( CDPATH++ )); cd sub',
      'declare -i x; x="IFS=0"',
      'v="IFS=0"; echo $(( v ))',
      'v="IFS=0"; (( v ))',
      'v="IFS=0"; [[ v -eq 0 ]]',
      'v="IFS=0"; let v',
      'v="IFS=0"; a=(1); echo ${a[v]}',
      'v="IFS=0"; x=abc; echo ${x:v:1}',
      'v="IFS=0"; for (( v; 0; 0 )); do :; done',
      // 文件描述符变量重定向
      ': {IFS}>/dev/null',
      ': {PATH}>/dev/null',
      ': {LD_PRELOAD}>/dev/null',
      ': {CDPATH}>/dev/null; cd sub',
      // 嵌入算术文本（let / declare -i / 数组下标 / [[ -eq ]] / [[ -v ]]）
      'let "IFS=0"',
      'let "++PATH"',
      'let "LD_PRELOAD=0"',
      'let "DYLD_X=0"',
      'let "NODE_OPTIONS=0"',
      'let "IFS[0]=0"',
      'declare -i x="IFS=0"',
      'declare -i x="++PATH"',
      'declare -i x="NODE_OPTIONS=0"',
      'a[IFS=0]=1',
      'a[PATH++ ]=1',
      'a[LD_PRELOAD=0]=1',
      '[[ IFS=0 -eq 0 ]]',
      '[[ ++PATH -eq 0 ]]',
      '[[ NODE_OPTIONS=0 -eq 0 ]]',
      '[[ -v a[IFS=0] ]]',
      // nameref 与 declare +x
      'declare -n r=PATH',
      'declare -n r=IFS',
      'declare -n r=BASH_ENV',
      'declare -n r=LD_PRELOAD',
      'declare -n r=NODE_OPTIONS',
      'typeset -n r=IFS',
      'declare -n r',
      'declare -n r=CDPATH; r=/tmp; cd sub',
      'declare +x PATH',
      'declare +x IFS',
      'declare +x BASH_ENV',
      'typeset +x LD_PRELOAD',
      'declare -x +x NODE_OPTIONS',
    ];
    for (const cmd of escalatedCases) {
      expect(classify(cmd), cmd).toEqual({ level: 'destructiveOrDynamic' });
    }

    // 3. 安全只读模式不受误伤
    const benignReadonly = [
      'declare -p "$v"',
      'typeset -p "$v"',
      'export -p',
      'readonly -p',
      'declare -n r=foo',
      'declare +x FOO',
      'export FOO="$val"',
      'let "IFS == 0"',
      '(( IFS == 0 ))',
      '[[ IFS -eq 0 ]]',
      'v="IFS=0"; echo "$v"',
      'v="IFS==0"; echo $(( v ))',
      'echo $(( ${x:-0} + 1 ))',
      'echo $(( ${#arr[@]} + 1 ))',
      ': {fd}>/dev/null',
    ];
    for (const cmd of benignReadonly) {
      expect(classify(cmd), cmd).toEqual({ level: 'readonly' });
    }
  });
});
