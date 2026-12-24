import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

// Speech transcription for console voice messages (#56): an optional, deployment-level HTTP service. Only the bot
// talks to it, the address and the token file come from the deployment's own variables, and nothing turns the
// service on unless the deployment sets one.
const compose = parse(readFileSync('docker/compose.yaml', 'utf8'));
const { bot } = compose.services;

test('the speech transcription service is opt-in, carried only by the bot, and never ships as a Compose service', () => {
  assert.equal(bot.environment.BOT_SPEECH_TRANSCRIBE_URL, '${BOT_SPEECH_TRANSCRIBE_URL:-}');
  assert.equal(bot.environment.BOT_SPEECH_TRANSCRIBE_TOKEN_FILE, '${BOT_SPEECH_TRANSCRIBE_TOKEN_FILE:-}');
  // No transcription service ships in the Compose file: the deployment brings its own, at the address it sets.
  assert.ok(!Object.keys(compose.services).some(name => /transcri/i.test(name)), 'no transcription service is bundled');
  // Only the bot carries the configuration; no other service is told where the recordings go.
  for (const [name, service] of Object.entries(compose.services)) {
    if (name !== 'bot') assert.ok(!JSON.stringify(service.environment ?? {}).includes('BOT_SPEECH_TRANSCRIBE'), name + ' does not carry speech transcription configuration');
  }
});
