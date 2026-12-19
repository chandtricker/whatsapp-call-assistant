import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseGeminiReply } from '../src/gemini.js';

test('parses output_text', () => {
  assert.equal(parseGeminiReply({ output_text: '  السلام علیکم  ' }), 'السلام علیکم');
});

test('parses steps content text items', () => {
  const data = {
    steps: [
      { type: 'thought', content: [{ type: 'text', text: '' }] },
      { type: 'model_output', content: [{ type: 'text', text: 'جی بھائی،' }, { type: 'text', text: 'بتائیں؟' }] },
    ],
  };
  assert.equal(parseGeminiReply(data), 'جی بھائی، بتائیں؟');
});

test('parses candidates parts', () => {
  const data = { candidates: [{ content: { parts: [{ text: 'ٹھیک ہے' }] } }] };
  assert.equal(parseGeminiReply(data), 'ٹھیک ہے');
});

test('empty/garbage responses give empty string', () => {
  assert.equal(parseGeminiReply(null), '');
  assert.equal(parseGeminiReply({}), '');
  assert.equal(parseGeminiReply({ steps: 'nope' }), '');
});
