// Deployment-level speech transcription for the voice messages of the management assistant (#56, section 3.3). The
// service is one HTTP endpoint the operator configures — BOT_SPEECH_TRANSCRIBE_URL, its optional token in
// BOT_SPEECH_TRANSCRIBE_TOKEN_FILE — and the control plane posts the audio to it as multipart/form-data and reads a
// UTF-8 transcript back. No audio ever goes to a model, and no address a user could choose is ever called: the
// endpoint and the credentials stay on the server. An empty or invalid URL keeps transcription off for the whole
// deployment, and the console then never offers the button.
import { readFileSync } from 'node:fs';
import { boundedText } from '../service-roles/web-search.js';

/** One request to the transcription service is bounded the way its contract is: this long, and this much answer. */
const requestTimeoutMs = 60_000, maxResponseBytes = 64 * 1024;
/** What a transcript may hold: enough for ten minutes of speech, not enough to smuggle a document in. */
export const transcriptCharLimit = 32 * 1024;

export interface SpeechTranscriptionService { url: string; tokenFile: string | null }
/** The deployment's transcription service, or null when transcription is off for the whole deployment. */
export function speechTranscriptionService(env: NodeJS.ProcessEnv = process.env): SpeechTranscriptionService | null {
  const raw = String(env.BOT_SPEECH_TRANSCRIBE_URL ?? '').trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return { url: url.href.replace(/\/+$/, ''), tokenFile: String(env.BOT_SPEECH_TRANSCRIBE_TOKEN_FILE ?? '').trim() || null };
  } catch { return null; }
}

/** The service's token, or null when it has none or the file cannot be read: a service without a token still works. */
function serviceToken(service: SpeechTranscriptionService): string | null {
  if (!service.tokenFile) return null;
  try { return readFileSync(service.tokenFile, 'utf8').trim() || null; } catch { return null; }
}

/** One recording as the service receives it: the bytes the platform sealed, under the name and type they carry. */
export interface TranscriptionRequest { data: Buffer; mime: string; filename: string }
export type TranscriptionAnswer = { text: string } | { error: string; detail: string };

/**
 * One attempt to transcribe one recording. The whole audio file is sent as one `file` part; the answer must be a JSON
 * object whose `text` is a non-empty string within the limit. Everything else — a wrong status, a payload that is not
 * JSON, a missing or oversized or blank text — is an explicit refusal the person sees and may retry, never a guess
 * and never a silent success.
 */
export async function transcribeAudio(service: SpeechTranscriptionService, request: TranscriptionRequest): Promise<TranscriptionAnswer> {
  const body = new FormData();
  body.set('file', new Blob([new Uint8Array(request.data)], { type: request.mime }), request.filename);
  let response: Response;
  try {
    response = await fetch(service.url, {
      method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(requestTimeoutMs),
      headers: { accept: 'application/json', ...(serviceToken(service) ? { authorization: 'Bearer ' + serviceToken(service) } : {}) },
    });
  } catch (error) {
    const failure = error as { message?: string; cause?: { code?: string; message?: string } };
    return { error: 'transcription_request_failed', detail: String(failure.cause?.code ?? failure.cause?.message ?? failure.message ?? error).slice(0, 200) };
  }
  if (!response.ok) return { error: 'transcription_service_error', detail: `The transcription service answered ${response.status}.`.slice(0, 200) };
  let answer: string | null;
  try { answer = await boundedText(response, maxResponseBytes); }
  catch { answer = null; }
  if (answer === null) return { error: 'transcription_service_error', detail: 'The transcription service answered more bytes than its contract allows.'.slice(0, 200) };
  const parsed: unknown = (() => { try { return JSON.parse(answer.trim() || 'null'); } catch { return undefined; } })();
  if (!parsed || typeof parsed !== 'object' || typeof (parsed as { text?: unknown }).text !== 'string') {
    return { error: 'transcription_service_error', detail: 'The transcription service answered no transcript.'.slice(0, 200) };
  }
  const value = (parsed as { text: string }).text;
  if (!value.trim()) return { error: 'transcription_service_error', detail: 'The transcription service answered an empty transcript.'.slice(0, 200) };
  if (value.length > transcriptCharLimit) return { error: 'transcription_service_error', detail: `The transcript is longer than ${transcriptCharLimit} characters.`.slice(0, 200) };
  return { text: value };
}

/** One transcription per person at a time: the guard is the process's own, and the row's pending state backs it up
 * for a crash. The map holds principals whose request is running, never any audio or transcript. */
const running = new Set<string>();
/** Whether the person's one slot is free; false leaves the refusal to the caller. */
export function beginTranscription(principal: string): boolean {
  if (running.has(principal)) return false;
  running.add(principal);
  return true;
}
export function endTranscription(principal: string): void {
  running.delete(principal);
}
