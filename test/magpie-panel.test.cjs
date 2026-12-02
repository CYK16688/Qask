const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const renderer = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer.js'), 'utf8');
const BROADCAST_STATUS = { success: 'success', partial: 'partial', pending: 'pending', skipped: 'skipped', error: 'error' };

function rendererFunctions(sections, bindings, exports) {
  const source = sections.map(([start, end]) => {
    const from = renderer.indexOf(start);
    const to = renderer.indexOf(end, from + start.length);
    assert.ok(from >= 0 && to > from, `Missing renderer section: ${start}`);
    return renderer.slice(from, to);
  }).join('\n');
  return new Function(...Object.keys(bindings), `${source}\nreturn { ${exports.join(', ')} };`)(...Object.values(bindings));
}

const magpiePanel = () => ({
  id: 'magpie-panel', kind: 'magpie', modelId: 'magpie', magpieModelId: 'model-a',
  magpieView: {}, magpieMessages: [], webview: null, ready: true,
});
const getPanelLabel = panel => panel.magpieModelId || panel.modelId;
const isMagpiePanel = panel => panel?.kind === 'magpie';

test('queued recipients bind the actual Magpie model and the original panel view at enqueue', async () => {
  const magpie = magpiePanel();
  const web = { id: 'web-panel', modelId: 'web', webview: {} };
  const panels = [magpie, web];
  const queuedMessages = [];
  const sent = [];
  const { enqueueMessage, dispatchSnapshotToPanels } = rendererFunctions([
    ['function createBroadcastSnapshot(', 'function shouldClearBroadcastDraft('],
    ['function enqueueMessage(', 'async function captureAnswerBaselines('],
    ['function isCurrentBroadcastRecipient(', 'async function deliverQueuedRecipients('],
  ], {
    attachments: new Map(), panels, activePanelCount: panels.length, queuedMessages, queueSequence: 0, QUEUE_LIMIT: 20,
    canQueueMessage: () => true, logStatus: () => {}, renderMessageQueue: () => {}, processMessageQueue: () => {},
    getPanelLabel, isMagpiePanel, BROADCAST_STATUS, dispatchCoordinator: {reset() {}},
    settleBroadcastTasks: (recipients, dispatch) => Promise.all(recipients.map(dispatch)),
    dispatchMessage: panel => { sent.push(getPanelLabel(panel)); return {status: 'success', attemptedAutoSend: true}; },
  }, ['enqueueMessage', 'dispatchSnapshotToPanels']);
  assert.equal(enqueueMessage('scheduled text'), true);
  const { snapshot } = queuedMessages[0];
  magpie.magpieModelId = 'model-b';
  assert.equal((await dispatchSnapshotToPanels(snapshot))[0].status, 'skipped');
  assert.deepEqual(sent, ['web']);
  magpie.magpieModelId = 'model-a';
  magpie.magpieView = {};
  assert.equal((await dispatchSnapshotToPanels(snapshot))[0].status, 'skipped');
  assert.deepEqual(sent, ['web', 'web']);
});

test('Magpie preserves completed assistant turns and ignores failed or late chunks', async () => {
  const panel = magpiePanel();
  const listeners = new Set();
  const requests = [];
  const { magpieSendToPanel, getActiveComparisonPanels, extractPanelAnswer, isPanelGenerating } = rendererFunctions([
    ['async function magpieSendToPanel(', 'function setMagpieBusy('],
    ['function getActiveComparisonPanels(', 'function handleComparisonScroll('],
    ['async function isPanelGenerating(', 'async function areAnyPanelsGenerating('],
  ], {
    window: {qask: {magpie: {async chat(payload) { requests.push(payload); return {ok: true, started: true}; }}}},
    panels: [panel], BROADCAST_STATUS, COMPARISON_MAX_ANSWER_CHARS: 1000, getPanelLabel, isMagpiePanel,
    magpieCatalog: {running: true}, magpieChatListeners: listeners, randomIdFragment: () => String(requests.length),
    paintMagpieEmptyState() {}, magpieAppendMessage: () => ({classList: {add() {}}}),
    setMagpieStatus() {}, setMagpieUsage() {}, setMagpieBusy() {},
  }, ['magpieSendToPanel', 'getActiveComparisonPanels', 'extractPanelAnswer', 'isPanelGenerating']);
  const emit = (requestId, event) => { for (const listener of listeners) listener({requestId, ...event}); };
  const first = await magpieSendToPanel(panel, 'first');
  assert.equal(await isPanelGenerating(panel), true);
  emit(first.requestId, {type: 'chunk', text: 'assistant answer'});
  assert.equal((await extractPanelAnswer(panel)).ok, false);
  emit(first.requestId, {type: 'done', ok: true});
  assert.deepEqual(getActiveComparisonPanels(), [panel]);
  assert.equal((await extractPanelAnswer(panel)).text, 'assistant answer');
  assert.equal(await isPanelGenerating(panel), false);

  const second = await magpieSendToPanel(panel, 'aborted request');
  emit(first.requestId, {type: 'chunk', text: 'late'});
  emit(second.requestId, {type: 'chunk', text: 'partial'});
  emit(second.requestId, {type: 'done', ok: false, reason: 'aborted'});
  assert.equal((await extractPanelAnswer(panel)).ok, false);
  await magpieSendToPanel(panel, 'follow-up');
  assert.deepEqual(requests.at(-1).messages, [
    {role: 'user', content: 'first'},
    {role: 'assistant', content: 'assistant answer'},
    {role: 'user', content: 'follow-up'},
  ]);
  assert.deepEqual(requests.map(request => request.model), ['model-a', 'model-a', 'model-a']);
});

test('Magpie can summarize compared answers and accepts only the bound summary reply', async () => {
  const panel = magpiePanel();
  const summary = {textContent: ''};
  const statuses = [];
  const sent = [];
  let reads = 0;
  const { summarizeComparisonDifferences } = rendererFunctions([
    ['function createBroadcastSnapshot(', 'function shouldClearBroadcastDraft('],
    ['function canSummarizePanel(', 'function populateComparisonSummarizer('],
    ['async function waitForSummaryAnswer(', 'function isComparisonDialogOpen('],
    ['function isCurrentBroadcastRecipient(', 'async function dispatchSnapshotToPanels('],
  ], {
    panels: [panel], getPanelLabel, isMagpiePanel, window: {}, appSettings: {},
    modelRegistry: new Map([['magpie', { allowAutoSend: true }]]), magpieCatalog: {running: true},
    comparisonSummarizer: {value: panel.id}, comparisonAnswersState: [{ok: true, text: 'Magpie answer'}, {ok: true, text: 'web answer'}],
    comparisonLastPrompt: 'question', comparisonSummarizing: false, comparisonAnswersFrozen: false,
    comparisonSummaryText: summary, comparisonSummary: {hidden: true}, comparisonDialog: {hasAttribute: () => false},
    COMPARISON_SUMMARY_TIMEOUT_MS: 1000, COMPARISON_SUMMARY_POLL_MS: 1, setTimeout: callback => queueMicrotask(callback),
    populateComparisonSummarizer() {}, stopComparisonRefresh() {}, setComparisonStatus: message => statuses.push(message),
    buildDifferenceSummaryPrompt: answers => answers.map(answer => answer.text).join('\n'),
    async extractPanelAnswer() {
      reads += 1;
      if (reads === 1) return {ok: true, text: 'old reply'};
      if (reads === 2) return {ok: true, text: 'a reply from another request', requestId: 'unrelated'};
      return {ok: true, text: 'old reply', requestId: 'summary-request'};
    },
    async dispatchSnapshotToPanels(snapshot) {
      sent.push(snapshot);
      panel.magpiePending = 'summary-request';
      return [{attemptedAutoSend: true, requestId: 'summary-request'}];
    },
  }, ['summarizeComparisonDifferences']);
  await summarizeComparisonDifferences();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].recipients[0].magpieModelId, 'model-a');
  assert.equal(sent[0].text, 'Magpie answer\nweb answer');
  assert.equal(reads, 3);
  assert.equal(summary.textContent, 'old reply');
  assert.match(statuses.at(-1), /差异总结已生成/);
});

test('queue retries only recipients whose busy response confirms they were not sent', async () => {
  const recipients = [{label: 'A'}, {label: 'B'}, {label: 'C'}];
  const item = {snapshot: {recipients, text: 'question', attachments: []}, baselines: new Map()};
  const attempts = [];
  const states = [];
  const { deliverQueuedRecipients } = rendererFunctions([
    ['function mergePendingBroadcastResults(', 'function getPendingBroadcastAction('],
    ['async function deliverQueuedRecipients(', 'async function waitForQueuedAnswers('],
  ], {
    BROADCAST_STATUS, queueSkipWaitRequested: false, QUEUE_ANSWER_POLL_MS: 1,
    captureAnswerBaselines: async recipients => new Map(recipients.map(recipient => [recipient.label, 'baseline'])),
    renderMessageQueue: () => states.push(item.statusText), logStatus() {},
    setTimeout: callback => queueMicrotask(callback),
    async dispatchSnapshotToPanels({recipients}) {
      attempts.push(recipients.map(recipient => recipient.label));
      return attempts.length === 1 ? [
        {status: 'success', attemptedAutoSend: true},
        {status: 'pending'},
        {status: 'error', timedOut: true},
      ] : [{status: 'success', attemptedAutoSend: true, requestId: 'magpie-request'}];
    },
  }, ['deliverQueuedRecipients']);
  await deliverQueuedRecipients(item, false);
  assert.deepEqual(attempts, [['A', 'B', 'C'], ['B']]);
  assert.equal(item.results[0].attemptedAutoSend, true);
  assert.equal(item.results[1].requestId, 'magpie-request');
  assert.equal(item.results[2].timedOut, true);
  assert.match(states[0], /等待 1 个面板空闲/);
});

test('the queue waits for a Magpie turn without depending on visible text', async () => {
  const panel = magpiePanel();
  panel.magpiePending = 'magpie-request';
  const item = {baselines: new Map(), snapshot: {recipients: [{panelState: panel, label: 'A'}]},
    results: [{attemptedAutoSend: true, requestId: 'magpie-request'}]};
  let sleeps = 0;
  const { waitForQueuedAnswers } = rendererFunctions([
    ['async function waitForQueuedAnswers(', 'async function processMessageQueue('],
  ], {
    queueSkipWaitRequested: false, QUEUE_ANSWER_POLL_MS: 1, QUEUE_ANSWER_TIMEOUT_MS: 1000,
    isCurrentBroadcastRecipient: () => true, getPanelLabel, isMagpiePanel,
    extractPanelAnswer() { assert.fail('Magpie waits for the actual request, without text heuristics'); },
    setTimeout(callback) { if (++sleeps === 3) panel.magpiePending = null; queueMicrotask(callback); },
    renderMessageQueue() {}, logStatus() {},
  }, ['waitForQueuedAnswers']);
  await waitForQueuedAnswers(item);
  assert.equal(sleeps, 3);
  assert.equal(item.statusText, '回答完成');
});

test('fill-only skips Magpie without sending or classifying it as a manual attachment', async () => {
  const { dispatchMessage, summarizeBroadcastResults } = rendererFunctions([
    ['function isTimedOutResult(', 'function createBroadcastSnapshot('],
    ['async function dispatchMessage(', 'function getResultStatusLevel('],
  ], {
    getPanelLabel, BROADCAST_STATUS, magpieSendToPanel() { assert.fail('fill-only must not send'); },
  }, ['dispatchMessage', 'summarizeBroadcastResults']);
  const result = await dispatchMessage(magpiePanel(), 'web draft', [{name: 'image.png'}], {fillOnly: true});
  assert.equal(result.status, 'skipped');
  assert.match(result.message, /本次没有发送/);
  const summary = summarizeBroadcastResults([result]);
  assert.equal(summary.skipped, 1);
  assert.equal(summary.attemptedAutoSend, 0);
  assert.equal(summary.attachmentOnly, 0);
});
