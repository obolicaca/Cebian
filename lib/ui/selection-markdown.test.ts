import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { selectionToMarkdown } from './selection-markdown';

const require = createRequire(import.meta.url);
const { parseHTML } = createRequire(require.resolve('wxt'))('linkedom');

function makeBlock(html: string): HTMLDivElement {
  const block = document.createElement('div');
  block.innerHTML = html;
  document.body.appendChild(block);
  return block;
}

interface FakeRangeEndpoints {
  startContainer?: Node;
  startOffset?: number;
  endContainer?: Node;
  endOffset?: number;
}

/** 构造带起止边界节点的选区对象，在 linkedom 下精准覆盖浏览器 `Range.cloneContents()` 的各类表格边界情况。 */
function fakeRange(
  commonAncestorContainer: Node,
  fragmentHtml: string,
  endpoints: FakeRangeEndpoints = {},
): Range {
  return {
    commonAncestorContainer,
    startContainer: endpoints.startContainer ?? commonAncestorContainer,
    startOffset: endpoints.startOffset ?? 0,
    endContainer: endpoints.endContainer ?? commonAncestorContainer,
    endOffset: endpoints.endOffset ?? 0,
    cloneContents() {
      const tpl = document.createElement('template');
      tpl.innerHTML = fragmentHtml;
      return tpl.content.cloneNode(true) as DocumentFragment;
    },
  } as unknown as Range;
}

describe('selectionToMarkdown — table selections', () => {
  beforeEach(() => {
    const { window } = parseHTML('<!doctype html><html><body></body></html>');
    for (const key of ['window', 'document', 'HTMLElement', 'Element', 'Node']) {
      vi.stubGlobal(key, window[key]);
    }
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const TABLE_HTML = `
    <div class="overflow-x-auto border rounded-md my-3">
      <table class="w-full chat-text-small border-collapse">
        <thead class="bg-muted/65">
          <tr>
            <th class="px-3 py-2.5" align="left">钩子</th>
            <th class="px-3 py-2.5" align="center">触发时机</th>
            <th class="px-3 py-2.5" align="right">用途</th>
          </tr>
        </thead>
        <tbody class="[&_tr:hover]:bg-muted/40">
          <tr>
            <td class="px-3 py-2.5"><code>transformContext</code></td>
            <td class="px-3 py-2.5">LLM 调用前</td>
            <td class="px-3 py-2.5">裁剪历史、上下文压缩</td>
          </tr>
          <tr>
            <td class="px-3 py-2.5"><code>prepareRequest</code></td>
            <td class="px-3 py-2.5">每次请求前</td>
            <td class="px-3 py-2.5">从 <strong>session</strong> 重建权威上下文</td>
          </tr>
        </tbody>
      </table>
    </div>
  `;

  it('单个单元格内纯文本划词直接输出纯文本，不带 HTML/CSS 或表格竖线', () => {
    const block = makeBlock(TABLE_HTML);
    const cell = block.querySelectorAll('tbody td')[1];
    const range = fakeRange(cell.firstChild!, 'LLM 调用前', {
      startContainer: cell.firstChild!,
      startOffset: 0,
      endContainer: cell.firstChild!,
      endOffset: cell.firstChild!.textContent!.length,
    });

    const md = selectionToMarkdown(range, block);
    expect(md).toBe('LLM 调用前');
    expect(md).not.toContain('<table');
    expect(md).not.toContain('class=');
  });

  it('单个单元格内包含行内代码或加粗时保留行内 Markdown，不套外层表格', () => {
    const block = makeBlock(TABLE_HTML);
    const cell = block.querySelectorAll('tbody td')[5];
    const range = fakeRange(cell, '从 <strong>session</strong> 重建权威上下文');
    expect(selectionToMarkdown(range, block)).toBe('从 **session** 重建权威上下文');

    const codeCell = block.querySelectorAll('tbody td')[3];
    const codeText = codeCell.querySelector('code')!.firstChild!;
    const codeRange = fakeRange(codeText, 'prepareRequest', {
      startContainer: codeText,
      startOffset: 0,
      endContainer: codeText,
      endOffset: codeText.textContent!.length,
    });
    expect(selectionToMarkdown(codeRange, block)).toBe('`prepareRequest`');
  });

  it('单格 td 或 th 三击/拖选擦过下一格偏移 0 时自动剥离边界空占位格并解包为纯文本', () => {
    const block = makeBlock(TABLE_HTML);
    const bodyCells = block.querySelectorAll('tbody td');
    const bodyRow = block.querySelectorAll('tbody tr')[0];
    const bodyRange = fakeRange(
      bodyRow,
      '<td class="px-3 py-2.5">LLM 调用前</td><td class="px-3 py-2.5"></td>',
      {
        startContainer: bodyCells[1].firstChild!,
        startOffset: 0,
        endContainer: bodyCells[2].firstChild!,
        endOffset: 0,
      },
    );
    expect(selectionToMarkdown(bodyRange, block)).toBe('LLM 调用前');

    // 表头 <th> 三击擦过下一个 <th> 偏移 0 也同样解包为纯文本，不泄露空列或分隔行
    const headCells = block.querySelectorAll('thead th');
    const headRow = block.querySelector('thead tr')!;
    const headRange = fakeRange(
      headRow,
      '<th class="px-3 py-2.5" align="center">触发时机</th><th class="px-3 py-2.5" align="right"></th>',
      {
        startContainer: headCells[1].firstChild!,
        startOffset: 0,
        endContainer: headCells[2].firstChild!,
        endOffset: 0,
      },
    );
    expect(selectionToMarkdown(headRange, block)).toBe('触发时机');
  });

  it('从前一单元格末尾起拖跨选多格时自动剥离前导空占位格', () => {
    const block = makeBlock(TABLE_HTML);
    const bodyCells = block.querySelectorAll('tbody td');
    const bodyRow = block.querySelectorAll('tbody tr')[0];
    const col1Text = bodyCells[0].querySelector('code')!.firstChild!;
    const range = fakeRange(
      bodyRow,
      '<td><code></code></td><td>LLM 调用前</td><td>裁剪历史、上下文压缩</td>',
      {
        startContainer: col1Text,
        startOffset: col1Text.textContent!.length,
        endContainer: bodyCells[2].firstChild!,
        endOffset: bodyCells[2].firstChild!.textContent!.length,
      },
    );

    expect(selectionToMarkdown(range, block)).toBe('| LLM 调用前 | 裁剪历史、上下文压缩 |');
  });

  it('无表头局部多行选区完整保留真实表格中原有的空白角落单元格，不发生列错位', () => {
    const html = `
      <table>
        <tbody>
          <tr><td></td><td>b1</td><td>c1</td></tr>
          <tr><td>a2</td><td>b2</td><td></td></tr>
        </tbody>
      </table>
    `;
    const block = makeBlock(html);
    const tbody = block.querySelector('tbody')!;
    const range = fakeRange(tbody, tbody.innerHTML, {
      startContainer: tbody,
      startOffset: 0,
      endContainer: tbody,
      endOffset: tbody.childNodes.length,
    });

    expect(selectionToMarkdown(range, block)).toBe(
      '|  | b1 | c1 |\n' +
      '| a2 | b2 |  |',
    );
  });

  it('跨多行局部选中无表头单元格时输出干净 Markdown 表格行并保留行内代码，不泄露 HTML/CSS', () => {
    const block = makeBlock(TABLE_HTML);
    const tbody = block.querySelector('tbody')!;
    const cells = block.querySelectorAll('tbody td');
    const range = fakeRange(
      tbody,
      '<tr><td class="px-3 py-2.5">LLM 调用前</td><td class="px-3 py-2.5">裁剪历史、上下文压缩</td></tr>' +
        '<tr><td class="px-3 py-2.5"><code>prepareRequest</code></td><td class="px-3 py-2.5">每次请求前</td></tr>',
      {
        startContainer: cells[1].firstChild!,
        startOffset: 0,
        endContainer: cells[4].firstChild!,
        endOffset: cells[4].firstChild!.textContent!.length,
      },
    );

    const md = selectionToMarkdown(range, block);
    expect(md).toBe(
      '| LLM 调用前 | 裁剪历史、上下文压缩 |\n' +
      '| `prepareRequest` | 每次请求前 |',
    );
    expect(md).not.toContain('<table');
    expect(md).not.toContain('class=');
  });

  it('选中包含表头的完整表格时输出标准 GFM Markdown 表格（含对齐分隔行）', () => {
    const block = makeBlock(TABLE_HTML);
    const table = block.querySelector('table')!;
    const range = fakeRange(block, table.outerHTML);

    const md = selectionToMarkdown(range, block);
    expect(md).toBe(
      '| 钩子 | 触发时机 | 用途 |\n' +
      '| :--- | :---: | ---: |\n' +
      '| `transformContext` | LLM 调用前 | 裁剪历史、上下文压缩 |\n' +
      '| `prepareRequest` | 每次请求前 | 从 **session** 重建权威上下文 |',
    );
  });

  it('多行 thead、colgroup 与 caption 并存时仅在首行后输出一次 GFM 分隔行', () => {
    const html = `
      <table>
        <caption>指标总览</caption>
        <colgroup><col><col></colgroup>
        <thead>
          <tr><th>阶段</th><th>说明</th></tr>
          <tr><th>子项</th><th>细节</th></tr>
        </thead>
        <tbody>
          <tr><td>构建</td><td>通过</td></tr>
        </tbody>
      </table>
    `;
    const block = makeBlock(html);
    const range = fakeRange(block, html);

    const md = selectionToMarkdown(range, block);
    expect(md).toContain('指标总览');
    expect(md).toContain('| 阶段 | 说明 |\n| --- | --- |\n| 子项 | 细节 |\n| 构建 | 通过 |');
  });

  it('单元格内含竖线、反斜杠紧贴竖线（a\\|b）、行内代码竖线与换行时均正确转义', () => {
    const html = `
      <table>
        <tbody>
          <tr>
            <td>A | B</td>
            <td>a\\|b</td>
            <td><code>x | y</code></td>
            <td>第一行<br>第二行</td>
          </tr>
        </tbody>
      </table>
    `;
    const block = makeBlock(html);
    const range = fakeRange(block, html);

    expect(selectionToMarkdown(range, block)).toBe('| A \\| B | a\\\\\\|b | `x \\| y` | 第一行 第二行 |');
  });

  it('1×1 表格带非空 caption 时解包单元格且保留 caption 文本（兼容 textOnly 模式）', () => {
    const html = '<table><caption>Figure 1</caption><tbody><tr><td>$100M</td></tr></tbody></table>';
    const block = makeBlock(html);
    const range = fakeRange(block, html);

    const md = selectionToMarkdown(range, block, true);
    expect(md).toBe('Figure 1\n\n$100M');
  });

  it('textOnly 模式下收藏局部表格选区同样输出干净文本/Markdown', () => {
    const block = makeBlock(TABLE_HTML);
    const row = block.querySelectorAll('tbody tr')[0];
    const cells = block.querySelectorAll('tbody td');
    const range = fakeRange(
      row,
      '<td class="px-3 py-2.5">LLM 调用前</td><td class="px-3 py-2.5">裁剪历史、上下文压缩</td>',
      {
        startContainer: cells[1].firstChild!,
        startOffset: 0,
        endContainer: cells[2].firstChild!,
        endOffset: cells[2].firstChild!.textContent!.length,
      },
    );

    expect(selectionToMarkdown(range, block, true)).toBe('| LLM 调用前 | 裁剪历史、上下文压缩 |');
  });

  it('无 thead 但首行全为 <th>（即使前有 caption/colgroup）时正确输出 GFM 分隔行', () => {
    const html = `
      <table>
        <colgroup><col><col></colgroup>
        <tbody>
          <tr><th>列一</th><th>列二</th></tr>
          <tr><td>值一</td><td>值二</td></tr>
        </tbody>
      </table>
    `;
    const block = makeBlock(html);
    const range = fakeRange(block, html);

    expect(selectionToMarkdown(range, block)).toBe(
      '| 列一 | 列二 |\n' +
      '| --- | --- |\n' +
      '| 值一 | 值二 |',
    );
  });

  it('普通段落与行内链接、代码块划词保持原有 Markdown 转换行为', () => {
    const block = makeBlock('<p>查看 <a href="https://example.com"><strong>示例</strong></a> 与 <code>demo()</code></p>');
    const p = block.querySelector('p')!;
    const range = fakeRange(p, p.innerHTML);

    expect(selectionToMarkdown(range, block)).toBe('查看 [**示例**](https://example.com) 与 `demo()`');
  });
});
