import { EditorState, type Transaction } from '@codemirror/state';
import { history, isolateHistory, redo, undo } from '@codemirror/commands';
import { expect, it } from 'vitest';
import { findSkillTokens } from '@/lib/ai-config/skill-tokens';
import { composeInstruction, restoreSkillBindings } from './composer-content';
import { bindSkills, skillBindings, skillHistory, skillIndex, updateSkillIndex } from './skill-bindings';

const first = { name: 'arena', filePath: '~/.cebian/skills/one/SKILL.md' };
const second = { name: 'arena', filePath: '~/.cebian/skills/two/SKILL.md' };

it('keeps the selected path for preview and send through edits, replacement, undo and redo', () => {
  let state = EditorState.create({ extensions: [history(), skillBindings, skillHistory] });
  const editor = {
    get state() { return state; },
    dispatch(tr: Transaction) { state = tr.state; },
  };
  function select(skill: typeof first) {
    state = state.update({
      changes: { from: 0, to: state.doc.length, insert: '/arena ' },
      annotations: isolateHistory.of('full'),
      effects: bindSkills.of([{ ...skill, from: 0, to: 6 }]),
    }).state;
  }
  function check(expected: typeof first) {
    const text = state.doc.toString();
    const bindings = state.field(skillBindings);
    expect(findSkillTokens(text, [first, second], [], bindings).map(t => t.filePath)).toEqual([expected.filePath]);
    expect(composeInstruction(text, [second], [], [], bindings).skillsToSend).toEqual([expected]);
  }
  select(first);
  check(first);
  state = state.update({ changes: { from: 0, insert: 'before ' } }).state;
  check(first);
  select(second);
  check(second);
  expect(undo(editor)).toBe(true);
  check(first);
  expect(redo(editor)).toBe(true);
  check(second);
});

it('restores same-name paths in drafts and remapped queue text even after the index changes', () => {
  const text = 'attachment /arena /arena /arena';
  const bindings = [first, first, second].map((skill, i) => ({ ...skill, from: 11 + i * 7, to: 17 + i * 7 }));
  const { skillsToSend, references } = composeInstruction(text, [], [], [], bindings);
  const display = JSON.parse(JSON.stringify({ text, references }));
  for (const restored of [text, text.replace('attachment', 'new')]) {
    const saved = restoreSkillBindings(restored, skillsToSend, display);
    expect(findSkillTokens(restored, [second], [], saved).map(t => t.filePath))
      .toEqual([first.filePath, first.filePath, second.filePath]);
    expect(composeInstruction(restored, [second], [], [], saved).skillsToSend).toEqual([first, second]);
  }
  const legacy = restoreSkillBindings('/arena', [first]);
  expect(composeInstruction('/arena', [second], [], [], legacy).skillsToSend).toEqual([first]);
});

it('does not bind an ambiguous typed name or a restored reference missing its selected path to a replacement', () => {
  expect(findSkillTokens('/arena', [first, second], [])).toEqual([]);
  const display = { text: '/arena', references: [{ kind: 'skill' as const, name: 'arena', from: 0, to: 6 }] };
  const saved = restoreSkillBindings(display.text, [], display);
  expect(findSkillTokens(display.text, [second], [], saved)[0]?.filePath).toBe('');
  expect(composeInstruction(display.text, [second], [], [], saved).skillsToSend).toEqual([{ name: 'arena', filePath: '' }]);
});

it('pins a uniquely typed skill across rescans and removal of failed web references on both sides', () => {
  let state = EditorState.create({ extensions: [skillIndex, skillBindings] });
  state = state.update({ effects: updateSkillIndex.of({ skills: [first], promptNames: [] }) }).state;
  state = state.update({ changes: { from: 0, insert: 'page /arena page' } }).state;
  state = state.update({ effects: updateSkillIndex.of({ skills: [second], promptNames: [] }) }).state;
  expect(findSkillTokens(state.doc.toString(), [second], [], state.field(skillBindings))[0]?.filePath).toBe(first.filePath);
  state = state.update({ changes: [{ from: 0, to: 5 }, { from: 12, to: 16 }] }).state;
  expect(state.doc.toString()).toBe('/arena ');
  expect(composeInstruction(state.doc.toString(), [second], [], [], state.field(skillBindings)).skillsToSend).toEqual([first]);
});

it('keeps a literal ambiguous command before the selected occurrence when attachment offsets shift', () => {
  const display = {
    text: '/arena attachment /arena',
    references: [{ kind: 'skill' as const, name: 'arena', from: 18, to: 24 }],
  };
  for (const text of [display.text, '/arena new /arena']) {
    const saved = restoreSkillBindings(text, [first], display);
    expect(saved).toEqual([{ ...first, from: text.length - 6, to: text.length, explicit: true }]);
    const sent = composeInstruction(text, [first, second], [], [], saved);
    expect(sent.text).toBe(text.slice(0, -7));
    expect(sent.skillsToSend).toEqual([first]);
  }
});

it('keeps explicit skills across adjacent CJK/punctuation, restores them from display snapshots, and handles auto-typed release + undo', () => {
  let state = EditorState.create({ extensions: [history(), skillIndex, skillBindings, skillHistory] });
  const editor = {
    get state() { return state; },
    dispatch(tr: Transaction) { state = tr.state; },
  };
  state = state.update({ effects: updateSkillIndex.of({ skills: [first], promptNames: [] }) }).state;

  // 显式选中 Skill 后删空格紧贴中文和标点仍稳固保留，且队列/草稿快照可完整还原
  state = state.update({
    changes: { from: 0, insert: '请用/arena ' },
    effects: bindSkills.of([{ ...first, from: 2, to: 8, explicit: true }]),
  }).state;
  state = state.update({ changes: { from: 8, to: 9, insert: '，帮我分析' } }).state;
  const text = state.doc.toString();
  expect(findSkillTokens(text, [first], [], state.field(skillBindings))).toEqual([
    { ...first, from: 2, to: 8, explicit: true },
  ]);
  const sent = composeInstruction(text, [first], [], [], state.field(skillBindings));
  const restored = restoreSkillBindings(text, sent.skillsToSend, { text, references: sent.references });
  expect(restored).toEqual([{ ...first, from: 2, to: 8, explicit: true }]);

  // 手打自动匹配的 Skill 紧贴中文标点保留；紧接 `-` 释放后 Undo 可对称恢复；插 URL 前缀则释放
  state = state.update({ changes: { from: 0, to: state.doc.length, insert: '/arena' }, annotations: isolateHistory.of('full') }).state;
  expect(state.field(skillBindings)).toHaveLength(1);
  state = state.update({ changes: { from: 6, insert: '，你好' }, annotations: isolateHistory.of('full') }).state;
  expect(state.field(skillBindings)).toHaveLength(1);
  state = state.update({ changes: { from: 6, insert: '-' }, annotations: isolateHistory.of('full') }).state;
  expect(state.field(skillBindings)).toEqual([]);
  expect(undo(editor)).toBe(true);
  expect(state.doc.toString()).toBe('/arena，你好');
  expect(state.field(skillBindings)).toHaveLength(1);
  state = state.update({ changes: { from: 0, insert: 'https://x.com' } }).state;
  expect(state.field(skillBindings)).toEqual([]);
});
