import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createLocalApi } from '../scripts/local-preview-api.mjs';
import { buildExpressSubmissionPayload } from '../src/lib/expressQuestionnairePayload.js';

const directories = [];
test.afterEach(() => { for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true }); });

test('local Express retains submission intent and accepts the current secured delivery envelope without remote IO', () => {
  const network = test.mock.method(globalThis, 'fetch', () => assert.fail('Local preview cannot contact a remote service.'));
  try {
    const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'express-local-intent-'));
    directories.push(dataDirectory);
    const root = path.resolve(new URL('../', import.meta.url).pathname);
    const api = createLocalApi(root, { dataDirectory });
    const credentials = { sessionId: 'local_intent_12345678901234567890', accessKey: 'local_intent_key_123456789012345678901234567890' };
    const boot = api.invoke('questionnaireDraftData', { ...credentials, action: 'bootstrap' });
    const raw = JSON.parse(boot.draft.responses_json);
    raw.idealClient = 'The answers captured when Submit was pressed.';
    const payload = buildExpressSubmissionPayload({ formData: raw, businessName: boot.draft.business_name, domain: boot.draft.domain, sessionId: credentials.sessionId, submitAttemptId: 'local-intent-attempt' });
    const body = { ...credentials, draftId: boot.draftId, baseRevision: boot.lastConfirmedRevision, rawResponses: raw, payload };
    const captured = api.invoke('registerExpressSubmissionIntent', body);
    assert.equal(captured.captured, true);
    assert.equal(captured.localOnly, true);
    assert.equal(api.invoke('registerExpressSubmissionIntent', body).automaticRetry.id, captured.automaticRetry.id);
    raw.idealClient = 'A later browser-only edit.';
    const restarted = createLocalApi(root, { dataDirectory });
    const frozen = restarted.state.submissionIntents[0];
    assert.equal(frozen.responses.idealClient, 'The answers captured when Submit was pressed.');
    assert.equal(frozen.automaticEnabled, false);
    assert.notEqual(JSON.parse(restarted.state.drafts[boot.draftId].responses_json).idealClient, frozen.responses.idealClient);

    restarted.invoke('questionnaireDraftData', { ...credentials, action: 'save', draft: {
      mutation_id: 'local-intent-save', client_instance_id: 'local-intent-tab', client_sequence: 1, base_revision: 0,
      responses_json: JSON.stringify(frozen.responses), changed_keys_json: JSON.stringify(Object.keys(frozen.responses)), deleted_keys_json: '[]'
    } });
    const submitted = restarted.invoke('submitExpressQuestionnaireFallback', { questionnaireSessionId: credentials.sessionId, rawResponses: frozen.responses, transformedPayload: frozen.payload });
    assert.equal(submitted.submissionCreated, true);
    const clean = { metadata: frozen.payload.metadata, userdata: frozen.payload.userdata };
    assert.equal(restarted.invoke('sendExpressToZapier', { payload: clean, draftId: boot.draftId, draftAccessKey: credentials.accessKey }).localOnly, true);
    assert.deepEqual(restarted.state.captures.at(-1).payload, clean);
    assert.equal(JSON.stringify(restarted.state.captures).includes(credentials.accessKey), false);
    assert.throws(() => restarted.invoke('registerExpressSubmissionIntent', body), /read-only/);
    assert.equal(network.mock.callCount(), 0);
  } finally { network.mock.restore(); }
});

test('forged local Express intent credentials cannot mutate disk', () => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'express-local-intent-denied-'));
  directories.push(dataDirectory);
  const root = path.resolve(new URL('../', import.meta.url).pathname);
  const api = createLocalApi(root, { dataDirectory });
  assert.throws(() => api.invoke('registerExpressSubmissionIntent', { sessionId: 'unknown', accessKey: 'wrong', rawResponses: {} }), /credential/);
  assert.equal(fs.existsSync(api.statePath), false);
});
