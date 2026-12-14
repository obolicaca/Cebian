import { history, isolateHistory, redo, undo } from '@codemirror/commands';
import { EditorState, type Transaction } from '@codemirror/state';
import { expect, it } from 'vitest';
import { composeInstruction, restorePromptBindings } from './composer-content';
import { bindPrompts, promptBindings, promptHistory, promptInsertion } from './prompt-bindings';

const first = { name: 'recap', body: 'First page', filePath: '~/.cebian/prompts/a.md' };
const second = { name: 'recap', body: 'Second page', filePath: '~/.cebian/prompts/b.md' };

it('restores the captured prompt and path after same-name replacement, deletion, undo and redo', () => {
  let state = EditorState.create({ extensions: [history(), promptBindings, promptHistory] });
  const editor = {
    get state() { return state; },
    dispatch(tr: Transaction) { state = tr.state; },
  };
  function replace(prompt?: typeof first) {
    state = state.update({
      changes: { from: 0, to: state.doc.length, insert: prompt ? '/recap ' : '' },
      effects: prompt && bindPrompts.of([{ name: prompt.name, prompt, from: 0, to: 6 }]),
      annotations: isolateHistory.of('full'),
    }).state;
  }
  function check(expected?: typeof first) {
    const bindings = state.field(promptBindings);
    const sent = composeInstruction(state.doc.toString(), [], [], [], [], bindings);
    expect(bindings.map(token => token.prompt)).toEqual(expected ? [expected] : []);
    expect(sent.promptsToSend).toEqual(expected ? [expected] : []);
  }
  replace(first);
  replace(second);
  check(second);
  replace();
  check();
  undo(editor);
  check(second);
  undo(editor);
  check(first);
  redo(editor);
  check(second);
});

it('restores only the chosen occurrences after queue attachment remapping and preserves both expanded bodies', () => {
  const text = '/recap attachment /recap /recap';
  const selected = [first, second].map((prompt, i) => ({ name: prompt.name, prompt, from: 18 + i * 7, to: 24 + i * 7 }));
  const sent = composeInstruction(text, [], [], [], [], selected);
  expect(sent.text).toBe('/recap attachment');
  const display = JSON.parse(JSON.stringify({ text, references: sent.references }));
  const remapped = '/recap new /recap /recap';
  const restored = restorePromptBindings(remapped, JSON.parse(JSON.stringify(sent.promptsToSend)), display);
  expect(restored.map(({ from, prompt }) => [from, prompt])).toEqual([[11, first], [18, second]]);
  expect(composeInstruction(remapped, [], [], [], [], restored).promptsToSend).toEqual([first, second]);
  const legacy = { name: 'recap', body: 'Legacy text' };
  expect(restorePromptBindings('/recap', [legacy])[0].prompt).toEqual(legacy);
});

it('sends repeated picks of the same expansion once while keeping both references', () => {
  const selected = [0, 7].map(from => ({ name: 'recap', prompt: { ...first }, from, to: from + 6 }));
  const sent = composeInstruction('/recap /recap', [], [], [], [], selected);
  expect(sent.promptsToSend).toEqual([first]);
  expect(sent.references).toHaveLength(2);
});

it.each(['recap', 'weekly recap'])('keeps the bound /%s when neighboring text touches the pill', name => {
  const prompt = { ...first, name };
  const text = `attachment /${name}hello`;
  const selected = [{ name, prompt, from: 11, to: 12 + name.length }];
  const sent = composeInstruction(text, [], [], [], [], selected);
  expect(sent.text).toBe('attachment hello');
  expect(sent.promptsToSend).toEqual([prompt]);
  const display = { text, references: sent.references };
  expect(restorePromptBindings(text, [prompt], display)).toEqual(selected);
  const queued = `new /${name}hello`;
  const restored = restorePromptBindings(queued, [prompt], display);
  expect(restored).toEqual([{ name, prompt, from: 4, to: 5 + name.length }]);
  expect(composeInstruction(queued, [], [], [], [], restored).text).toBe('new hello');
});

it.each([{ anchor: 8, head: 8 }, { anchor: 8, head: 5 }])('maps continued typing and selection through async insertion %o', selection => {
  const state = EditorState.create({ doc: '/rehello', selection, extensions: [promptBindings] });
  const result = state.update(promptInsertion(state, '/re', { from: 0, to: 3 }, first)).state;
  expect(result.doc.toString()).toBe('/recap hello');
  expect(result.selection.main.anchor).toBe(selection.anchor + 4);
  expect(result.selection.main.head).toBe(selection.head + 4);
  expect(result.field(promptBindings)[0].prompt).toEqual(first);
});
