import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildGeminiTtsBody, parseGeminiTtsAudio, useGeminiTts } from '../src/tts.js';

test('gemini tts body: Aoede voice, style annotation, verbatim Urdu text', () => {
  const body = buildGeminiTtsBody('السلام علیکم بھائی', {
    model: 'gemini-3.8-flash-lite-tts',
    voice: 'Aoede',
    style: 'natural Pakistani Urdu accent, warm friendly conversational',
  });
  assert.equal(body.model, 'gemini-3.8-flash-lite-tts');
  assert.deepEqual(body.generation_config.speech_config, [{ voice: 'Aoede' }]);
  assert.deepEqual(body.response_format, { type: 'audio' });
  const content = body.input[0].content[0];
  assert.equal(content.text, 'السلام علیکم بھائی'); // verbatim, no instructions
  assert.equal(content.annotations[0].type, 'speech_metadata');
  assert.match(content.annotations[0].style, /Urdu/);
});

function fakeWav(extraBytes = 0) {
  const buf = Buffer.alloc(44 + 100 + extraBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + 100, 4);
  buf.write('WAVE', 8, 'ascii');
  return buf;
}

test('parses audio from steps content', () => {
  const wav = fakeWav();
  const data = { steps: [{ type: 'model_output', content: [
    { type: 'text', text: '' },
    { type: 'audio', data: wav.toString('base64') },
  ] }] };
  const out = parseGeminiTtsAudio(data);
  assert.equal(out.length, wav.length);
  assert.equal(out.toString('ascii', 0, 4), 'RIFF');
});

test('parses output_audio and trims trailing C2PA chunk', () => {
  const wav = fakeWav(500);
  const out = parseGeminiTtsAudio({ output_audio: { data: wav.toString('base64') } });
  assert.equal(out.length, 144);
});

test('no audio / garbage gives null', () => {
  assert.equal(parseGeminiTtsAudio(null), null);
  assert.equal(parseGeminiTtsAudio({ steps: [] }), null);
  assert.equal(parseGeminiTtsAudio({ output_audio: { data: Buffer.from('nope').toString('base64') } }), null);
});

test('gemini tts selection: needs key, edge forces off', () => {
  assert.equal(useGeminiTts('gemini', 'key'), true);
  assert.equal(useGeminiTts('edge', 'key'), false);
  assert.equal(useGeminiTts('gemini', ''), false);
});
