import { createHash } from 'node:crypto'

const style = String.raw`
  :root {
    color-scheme: dark;
    --backdrop: light-dark(#e7ebf4, #080b11);
    --surface: light-dark(#f8f9fd, #0e1118);
    --card: light-dark(#fff, #151923);
    --raised: light-dark(#eef1f8, #1c2230);
    --border: light-dark(#dce2ed, rgba(255,255,255,0.09));
    --text: light-dark(#182033, #eef2fa);
    --muted: light-dark(#526079, #a2aec5);
    --accent: light-dark(#365dc4, #7c9cf5);
    --accent-fill: light-dark(#365dc4, #7c9cf5);
    --accent-text: light-dark(#fff, #10182c);
    --accent-soft: light-dark(#e8eefe, #1b2540);
    --green: light-dark(#16744e, #78d7ae);
    --amber: light-dark(#8a5716, #f4c27c);
    --amber-soft: light-dark(#fff2dc, #24201c);
    --warning: light-dark(#a83545, #f5a4aa);
    font-family: 'Inter', 'Segoe UI', 'Microsoft YaHei UI', system-ui, sans-serif;
  }
  @media (prefers-color-scheme: light) { :root { color-scheme: light; } }
  :root[data-theme='light'] { color-scheme: light; }
  :root[data-theme='dark'] { color-scheme: dark; }
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  body {
    min-height: 100dvh; margin: 0; padding: 16px; display: grid; place-items: center;
    background: radial-gradient(ellipse at 50% 0%, var(--accent-soft), var(--backdrop) 72%);
    color: var(--text); font-size: 13px;
  }
  button, textarea, select { font: inherit; color: inherit; }
  button, select { cursor: pointer; }
  button:disabled, select:disabled { cursor: default; opacity: .48; }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .panel {
    width: min(100%, 740px); height: min(660px, calc(100dvh - 32px));
    min-height: 280px; display: flex; flex-direction: column;
    overflow: hidden; border: 1px solid var(--border); border-radius: 20px; background: var(--surface);
    box-shadow: 0 20px 80px light-dark(#33426733, #0009), 0 2px 8px #0002;
  }
  .panel > :not(.feed) { flex-shrink: 0; }
  .panel[data-collapsed='true'] { height: auto; min-height: 0; }
  .panel[data-collapsed='true'] > :not(.header) { display: none; }
  .header {
    min-width: 0; display: flex; align-items: center; flex-wrap: wrap; gap: 8px 14px;
    padding: 13px 15px; border-bottom: 1px solid var(--border); background: var(--card); user-select: none;
  }
  .identity, .actions, .connection { display: flex; align-items: center; gap: 8px; }
  .identity { min-width: 0; }
  .actions { margin-left: auto; gap: 4px; }
  .drag-handle {
    width: 12px; height: 23px; flex: 0 0 12px; cursor: grab; opacity: .6;
    background: radial-gradient(circle, var(--muted) 1px, transparent 1.5px) 0 0 / 6px 7px;
  }
  .persona { color: var(--accent); background: var(--accent-soft); padding: 4px 9px; border-radius: 7px; font-size: 14px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .connection, .presence { color: var(--muted); font-size: 11px; white-space: nowrap; }
  .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--amber); flex: 0 0 7px; }
  .dot[data-online='true'], .device::before { background: var(--green); }
  .dot[data-online='true'] { animation: pulse 2.6s ease-out infinite; }
  @keyframes pulse { 0% { box-shadow: 0 0 0 0 var(--green); } 70%, 100% { box-shadow: 0 0 0 5px transparent; } }
  @media (prefers-reduced-motion: reduce) { .dot[data-online='true'] { animation: none; } }
  .presence { border-left: 1px solid var(--border); padding-left: 9px; }
  .presence[data-busy='true'] { color: var(--accent); }
  .control, .chip, .remove, .send {
    min-height: 30px; border: 1px solid transparent; border-radius: 8px; background: transparent; padding: 4px 8px;
  }
  .control:hover:not(:disabled), .chip:hover:not(:disabled), .remove:hover:not(:disabled) { background: var(--raised); color: var(--text); }
  .control[aria-pressed='true'] { color: var(--accent); background: var(--accent-soft); }
  .control { white-space: nowrap; color: var(--muted); }
  .console { color: var(--text); border-color: var(--border); }
  .approvals { max-height: min(25dvh, 190px); overflow: auto; padding: 10px 14px; border-bottom: 1px solid var(--border); background: var(--amber-soft); }
  .approvals h2 { margin: 0 0 7px; color: var(--amber); font-size: 11px; }
  .approval { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; padding: 5px 0; }
  .approval-details { flex: 1 1 180px; min-width: 0; overflow-wrap: anywhere; }
  .approval-buttons { display: flex; gap: 5px; }
  .approval-buttons button { border-color: var(--border); }
  .approve { background: var(--accent-soft); color: var(--accent); }
  .feed { flex: 1; display: flex; flex-direction: column; gap: 11px; min-height: 0; padding: 16px; overflow-x: hidden; overflow-y: auto; overscroll-behavior: contain; scrollbar-color: var(--border) transparent; }
  .empty { margin: auto; text-align: center; color: var(--muted); font-size: 13px; }
  .empty-mark { width: 42px; height: 38px; margin: 0 auto 12px; border: 1px solid var(--border); border-radius: 12px; background: var(--card); display: grid; place-items: center; }
  .empty-mark::before { content: ''; width: 18px; height: 12px; border: 1.5px solid var(--accent); border-radius: 4px 4px 4px 1px; }
  .message, .task, .notification { flex-shrink: 0; border: 1px solid var(--border); border-radius: 12px; background: var(--card); padding: 10px 12px; overflow-wrap: anywhere; }
  .message { align-self: flex-start; max-width: min(90%, 570px); }
  .message[data-role='user'] { align-self: flex-end; background: var(--accent-soft); }
  .meta, .muted { color: var(--muted); font-size: 11px; }
  .meta { display: flex; flex-wrap: wrap; gap: 6px 10px; align-items: baseline; }
  .meta strong { color: var(--text); font-size: 12px; }
  .message p, .task p, .notification p { margin: 5px 0 0; white-space: pre-wrap; line-height: 1.55; }
  .task { border-left: 2px solid var(--accent); }
  .notification[data-severity='warn'], .notification[data-severity='critical'] { border-left: 2px solid var(--amber); }
  .composer { min-width: 0; padding: 0 14px 11px; }
  .command { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 9px; align-items: end; padding: 9px; border: 1px solid var(--border); border-radius: 13px; background: var(--card); }
  .command:focus-within { border-color: var(--accent); }
  textarea { width: 100%; min-height: 43px; max-height: 115px; padding: 6px 4px; resize: none; border: 0; outline: 0; background: transparent; font-size: 16px; line-height: 1.45; }
  .command textarea:focus-visible { outline: none; }
  textarea::placeholder { color: var(--muted); }
  .send { min-height: 34px; color: var(--accent-text); background: var(--accent-fill); font-weight: 600; padding: 5px 11px; }
  .send:hover:not(:disabled) { filter: brightness(1.09); }
  .toolbar, .previews { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
  .toolbar { margin-top: 8px; }
  .previews { margin-bottom: 8px; }
  .chip, select, .preview { color: var(--muted); background: var(--card); border: 1px solid var(--border); border-radius: 8px; }
  select { min-height: 30px; max-width: min(255px, 100%); padding: 4px 7px; color: var(--text); }
  .preview { display: flex; align-items: center; gap: 6px; height: 34px; padding: 3px 4px 3px 7px; max-width: 100%; }
  .preview span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .preview img { width: 32px; height: 24px; border-radius: 4px; object-fit: cover; }
  .remove { padding: 0; width: 25px; min-height: 24px; flex: 0 0 25px; border-radius: 5px; font-size: 16px; }
  .feedback { margin: 6px 0 0; color: var(--muted); font-size: 12px; }
  .feedback[data-error='true'] { color: var(--warning); }
  .footer { display: flex; align-items: center; flex-wrap: wrap; gap: 5px 12px; min-height: 38px; padding: 7px 14px; border-top: 1px solid var(--border); background: var(--card); color: var(--muted); font-size: 11px; }
  .devices { display: flex; flex: 1; flex-wrap: wrap; gap: 5px 9px; }
  .device { display: inline-flex; align-items: center; gap: 5px; }
  .device::before { content: ''; width: 5px; height: 5px; border-radius: 50%; }
  .shortcuts { white-space: nowrap; }
  .visually-hidden { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  @media (max-width: 520px) {
    body { padding: 6px; }
    .panel { height: calc(100dvh - 12px); border-radius: 14px; }
    .header { gap: 4px 10px; padding: 8px; }
    .feed { padding: 10px; }
    .composer, .footer { padding-left: 9px; padding-right: 9px; }
  }
`

const script = String.raw`
  'use strict';
  const launchUrl = new URL(location.href);
  if (launchUrl.searchParams.has('token')) {
    launchUrl.searchParams.delete('token');
    history.replaceState(null, '', launchUrl.pathname + launchUrl.search + launchUrl.hash);
  }

  document.addEventListener('DOMContentLoaded', () => {
    const byId = id => document.getElementById(id);
    const panel = byId('companion');
    const command = byId('command');
    const form = byId('composer');
    const target = byId('target');
    const feed = byId('feed');
    const hide = byId('hide');
    const pin = byId('pin');
    const theme = byId('theme');
    const consoleButton = byId('console');
    const drafts = new Map();
    const capturing = new Set();
    const deciding = new Set();
    const contextButtons = [...document.querySelectorAll('[data-context]')];
    const contextLabels = { screen: '截屏', clipboard: '剪贴板', window: '当前窗口' };
    const presenceLabels = { idle: '就绪', listening: '聆听中', thinking: '思考中', working: '执行中', alert: '待处理' };
    const statusLabels = { queued: '排队中', running: '执行中', awaiting_approval: '待批准', completed: '已完成', failed: '失败' };
    let state = { connected: false, allowScreenCapture: false, personaName: '希洛', devices: [], pendingApprovals: [], recentTasks: [], messages: [], notifications: [] };
    let streamReady = false;
    let sending = false;
    let composing = false;

    function element(tag, className, text) {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    }
    function button(className, text, onClick) {
      const node = element('button', className, text);
      node.type = 'button';
      node.addEventListener('click', onClick);
      return node;
    }
    function sendToHost(message) {
      const webview = window.chrome?.webview;
      if (!webview) return false;
      webview.postMessage(message);
      return true;
    }
    function setCollapsed(collapsed) {
      panel.dataset.collapsed = String(collapsed);
      hide.setAttribute('aria-expanded', String(!collapsed));
      hide.textContent = collapsed ? '展开' : '收起';
    }
    window.__shilohFocusInput = () => {
      if (panel.dataset.collapsed === 'true') setCollapsed(false);
      command.focus({ preventScroll: true });
    };
    function hideCompanion() {
      if (!sendToHost({ type: 'hide' })) setCollapsed(true);
    }
    function connected() { return streamReady && state.connected; }
    function targetAvailable() {
      return !target.value || state.devices.some(device => device.online && device.deviceId === target.value);
    }
    function feedback(text = '', error = false) {
      const node = byId('feedback');
      node.textContent = text;
      node.hidden = !text;
      node.dataset.error = String(error);
    }
    async function post(path, body = {}) {
      const response = await fetch('/api/' + path, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error);
      return result;
    }

    function renderHeader() {
      byId('connection-dot').dataset.online = String(connected());
      byId('connection-label').textContent = connected() ? '已连接' : '等待连接';
      byId('persona').textContent = state.personaName;
      byId('presence').textContent = presenceLabels[state.presence?.state] || '就绪';
      byId('presence').title = state.presence?.detail || '';
      byId('presence').dataset.busy = String(['thinking', 'working'].includes(state.presence?.state));
      command.placeholder = '发消息给' + state.personaName + '…';
      consoleButton.disabled = !state.hubConsoleUrl;
    }
    function renderDevices() {
      const selected = target.value;
      const online = state.devices.filter(device => device.online && device.deviceId !== state.deviceId);
      const options = [new Option('直接对话 · ' + state.personaName, '')];
      for (const device of online) options.push(new Option('派发至 ' + device.name, device.deviceId));
      if (selected && !online.some(device => device.deviceId === selected)) {
        const known = state.devices.find(device => device.deviceId === selected);
        options.push(new Option((known?.name || selected) + ' · 离线', selected));
      }
      target.replaceChildren(...options);
      target.value = selected;

      const ids = connected() ? [state.deviceId, ...online.map(device => device.deviceId)] : [];
      byId('devices').replaceChildren(...(ids.length
        ? ids.map(id => element('span', 'device', id))
        : [element('span', '', '设备离线')]));
    }
    async function decide(approval, action) {
      if (!connected() || deciding.has(approval.id)) return;
      deciding.add(approval.id);
      renderApprovals();
      feedback();
      try {
        await post('approval', { commitmentId: approval.id, action });
      } catch (error) {
        feedback(error.message === 'node_offline' ? '设备离线，审批决定未发送。' : '审批决定发送失败，请重试。', true);
      } finally {
        deciding.delete(approval.id);
        renderApprovals();
      }
    }
    function renderApprovals() {
      const list = byId('approval-list');
      list.replaceChildren();
      byId('approvals').hidden = state.pendingApprovals.length === 0;
      for (const approval of state.pendingApprovals) {
        const row = element('div', 'approval');
        const details = element('div', 'approval-details');
        details.append(element('strong', '', approval.title));
        if (approval.summary) details.append(element('div', 'muted', approval.summary));
        const actions = element('div', 'approval-buttons');
        const approve = button('control approve', '批准执行', () => decide(approval, 'approve'));
        const reject = button('control', '拒绝', () => decide(approval, 'reject'));
        approve.disabled = reject.disabled = !connected() || deciding.has(approval.id);
        actions.append(approve, reject);
        row.append(details, actions);
        list.append(row);
      }
    }
    function renderFeed() {
      const follow = feed.scrollTop + feed.clientHeight >= feed.scrollHeight - 36;
      const scrollTop = feed.scrollTop;
      const timeline = [];
      const shown = new Set();
      for (const message of state.messages) {
        const row = element('article', 'message');
        row.dataset.role = message.role;
        const meta = element('div', 'meta');
        meta.append(element('strong', '', message.author));
        if (message.status && message.status !== 'completed') meta.append(element('span', '', statusLabels[message.status]));
        row.append(meta, element('p', '', message.text));
        if (message.attachments?.length) {
          row.append(element('div', 'muted', message.attachments.map(item => item.name || (item.kind === 'image' ? '图片' : '文件')).join(' · ')));
        }
        if (message.role === 'assistant') shown.add(message.text);
        timeline.push({ ts: message.ts, row });
      }
      for (const task of [...state.recentTasks].reverse()) {
        const row = element('article', 'task');
        const meta = element('div', 'meta');
        meta.append(element('strong', '', task.title), element('span', '', statusLabels[task.status]));
        if (task.targetDeviceId) meta.append(element('span', '', task.targetDeviceId));
        row.append(meta);
        if (task.summary && task.summary !== task.title) row.append(element('p', '', task.summary));
        shown.add(task.summary);
        timeline.push({ ts: task.updatedAt, row });
      }
      for (const notification of state.notifications) {
        if (shown.has(notification.message)) continue;
        const row = element('article', 'notification');
        row.dataset.severity = notification.severity;
        row.append(element('strong', '', notification.title), element('p', '', notification.message));
        timeline.push({ ts: notification.ts, row });
      }
      if (timeline.length) {
        timeline.sort((left, right) => left.ts - right.ts);
        feed.replaceChildren(...timeline.map(entry => entry.row));
      } else {
        const empty = element('div', 'empty');
        empty.append(element('div', 'empty-mark'), element('span', '', '暂无对话'));
        feed.replaceChildren(empty);
      }
      feed.scrollTop = follow ? feed.scrollHeight : scrollTop;
    }
    function renderComposer() {
      const screenDraft = !!target.value && drafts.has('screen');
      byId('draft-hint').hidden = !screenDraft && targetAvailable();
      byId('draft-hint').textContent = screenDraft ? '移除截屏后可派发任务。' : '所选设备离线。';
      byId('send').disabled = !connected() || sending || capturing.size > 0 || screenDraft || !targetAvailable() ||
        (!command.value.trim() && !drafts.size);
      command.readOnly = sending;
      target.disabled = sending;
      for (const control of contextButtons) {
        const context = control.dataset.context;
        control.disabled = sending || capturing.has(context) ||
          (context === 'screen' && (!state.allowScreenCapture || !!target.value));
        control.title = context === 'screen' && !state.allowScreenCapture ? '截屏未启用' :
          context === 'screen' && target.value ? '截屏可附在直接对话中' : '';
      }
    }
    function renderDrafts() {
      const previews = byId('previews');
      previews.replaceChildren();
      previews.hidden = !drafts.size;
      for (const [context, draft] of drafts) {
        const preview = element('div', 'preview');
        if (draft.image) {
          const thumb = element('img');
          thumb.alt = '截屏预览';
          thumb.src = draft.image;
          preview.append(thumb);
        }
        const remove = button('remove', '×', () => {
          drafts.delete(context);
          renderDrafts();
          renderComposer();
        });
        remove.disabled = sending;
        remove.setAttribute('aria-label', '移除' + contextLabels[context]);
        preview.append(element('span', '', draft.label), remove);
        previews.append(preview);
      }
    }
    async function prepareScreen({ mime, width, height, base64 }) {
      if (!['image/png', 'image/jpeg', 'image/webp'].includes(mime) || typeof base64 !== 'string' ||
          !/^[a-zA-Z0-9+/]+={0,2}$/.test(base64)) throw new Error('invalid_capture');
      let image = 'data:' + mime + ';base64,' + base64;
      if (base64.length > 6000000) {
        const source = element('img');
        source.src = image;
        await source.decode();
        const scale = Math.min(1, 1600 / Math.max(source.width, source.height));
        const canvas = element('canvas');
        canvas.width = Math.max(1, Math.round(source.width * scale));
        canvas.height = Math.max(1, Math.round(source.height * scale));
        canvas.getContext('2d').drawImage(source, 0, 0, canvas.width, canvas.height);
        mime = 'image/jpeg';
        image = canvas.toDataURL(mime, .85);
        base64 = image.slice(image.indexOf(',') + 1);
      }
      return {
        label: width && height ? '截屏 · ' + width + ' × ' + height : '截屏',
        image,
        attachment: { kind: 'image', name: mime === 'image/jpeg' ? '截屏.jpg' : mime === 'image/webp' ? '截屏.webp' : '截屏.png', mime, base64 },
      };
    }
    async function capture(context) {
      if (capturing.has(context)) return;
      capturing.add(context);
      renderComposer();
      feedback();
      try {
        const result = await post('context/' + context);
        if (context === 'screen') {
          drafts.set(context, await prepareScreen(result));
        } else {
          const text = context === 'clipboard' ? result.text : [result.window.appName, result.window.title].filter(Boolean).join(' · ');
          if (!text.trim()) {
            feedback(contextLabels[context] + '没有可附带的文字。');
            return;
          }
          const preview = text.replace(/\s+/g, ' ');
          drafts.set(context, { label: contextLabels[context] + ' · ' + preview.slice(0, 55) + (preview.length > 55 ? '…' : ''),
            note: contextLabels[context] + '\n' + text });
        }
      } catch {
        feedback('无法读取' + contextLabels[context] + '。', true);
      } finally {
        capturing.delete(context);
        renderDrafts();
        renderComposer();
      }
    }

    byId('header').addEventListener('pointerdown', event => {
      if (event.button === 0 && !event.target.closest('button') && sendToHost({ type: 'drag_start' })) event.preventDefault();
    });
    hide.addEventListener('click', () => {
      if (panel.dataset.collapsed === 'true') window.__shilohFocusInput();
      else hideCompanion();
    });
    pin.addEventListener('click', () => {
      const pinned = pin.getAttribute('aria-pressed') !== 'true';
      pin.setAttribute('aria-pressed', String(pinned));
      sendToHost({ type: 'set_pinned', pinned });
    });
    consoleButton.addEventListener('click', () => {
      const url = state.hubConsoleUrl;
      if (url && !sendToHost({ type: 'open_url', url })) window.open(url, '_blank', 'noopener,noreferrer');
    });
    try {
      const saved = localStorage.getItem('shiloh-companion-theme');
      if (saved === 'dark' || saved === 'light') document.documentElement.dataset.theme = saved;
    } catch {}
    theme.addEventListener('click', () => {
      const root = document.documentElement;
      const next = getComputedStyle(root).colorScheme === 'light' ? 'dark' : 'light';
      root.dataset.theme = next;
      try { localStorage.setItem('shiloh-companion-theme', next); } catch {}
    });
    command.addEventListener('compositionstart', () => { composing = true; });
    command.addEventListener('compositionend', () => { composing = false; });
    function isComposing(event) { return composing || event.isComposing || event.keyCode === 229; }
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && !isComposing(event)) {
        event.preventDefault();
        hideCompanion();
      }
    });
    command.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.shiftKey && !isComposing(event)) {
        event.preventDefault();
        form.requestSubmit();
      }
    });
    command.addEventListener('input', renderComposer);
    target.addEventListener('change', renderComposer);
    for (const control of contextButtons) control.addEventListener('click', () => capture(control.dataset.context));
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (byId('send').disabled) return;
      const contextNote = [...drafts.values()].map(draft => draft.note).filter(Boolean).join('\n\n');
      const attachments = [...drafts.values()].map(draft => draft.attachment).filter(Boolean);
      const prompt = command.value.trim() || (attachments.length ? '' : '请查看附带的上下文');
      sending = true;
      renderDrafts();
      renderComposer();
      feedback();
      try {
        await post('prompt', { prompt, targetDeviceId: target.value || undefined, attachments, contextNote });
        command.value = '';
        drafts.clear();
        feed.scrollTop = feed.scrollHeight;
      } catch (error) {
        feedback(error.message === 'node_offline' ? '设备离线，消息未发送。' :
          ['invalid_request', 'payload_too_large'].includes(error.message) ? '内容超出发送限制，请缩短文字或移除附件。' : '发送失败，请重试。', true);
      } finally {
        sending = false;
        renderDrafts();
        renderComposer();
        window.__shilohFocusInput();
      }
    });

    function renderState() {
      renderHeader();
      renderDevices();
      renderApprovals();
      renderFeed();
      renderComposer();
    }
    renderState();
    window.__shilohFocusInput();
    const events = new EventSource('/api/events');
    events.addEventListener('state', event => {
      state = JSON.parse(event.data);
      streamReady = true;
      renderState();
    });
    events.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      const existing = state.messages.findIndex(item => item.id === message.id);
      if (existing === -1) state.messages.push(message);
      else state.messages[existing] = message;
      state.messages = state.messages.slice(-80);
      renderFeed();
    });
    events.addEventListener('presence', event => { state.presence = JSON.parse(event.data); renderHeader(); });
    events.addEventListener('notify', event => {
      state.notifications = [...state.notifications, JSON.parse(event.data)].slice(-20);
      renderFeed();
    });
    events.addEventListener('task_progress', event => {
      const task = JSON.parse(event.data);
      state.recentTasks = [task, ...state.recentTasks.filter(item => item.taskId !== task.taskId)].slice(0, 40);
      renderFeed();
    });
    events.onerror = () => { streamReady = false; renderState(); };
  });
`

const digest = (text: string) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`

export const pcCompanionContentSecurityPolicy = [
  "default-src 'none'", `script-src ${digest(script)}`, `style-src ${digest(style)}`, 'img-src data:',
  "connect-src 'self'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
].join('; ')

export const pcCompanionHtml = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>希洛桌面伴侣</title>
  <script>${script}</script>
  <style>${style}</style>
</head>
<body>
  <main class="panel" id="companion" aria-label="希洛桌面伴侣">
    <header id="header" class="header">
      <span class="drag-handle" aria-hidden="true"></span>
      <div class="identity">
        <strong id="persona" class="persona">希洛</strong>
        <span class="connection" role="status"><span id="connection-dot" class="dot"></span><span id="connection-label">等待连接</span></span>
        <span id="presence" class="presence" role="status">就绪</span>
      </div>
      <div class="actions">
        <button type="button" class="control console" id="console" disabled>控制台 ↗</button>
        <button type="button" class="control" id="pin" aria-pressed="false">置顶</button>
        <button type="button" class="control" id="theme" aria-label="切换浅色和深色外观" title="切换外观">◐</button>
        <button type="button" class="control" id="hide" aria-expanded="true">收起</button>
      </div>
    </header>
    <section id="approvals" class="approvals" aria-labelledby="approval-title" hidden>
      <h2 id="approval-title">待确认操作</h2>
      <div id="approval-list"></div>
    </section>
    <section id="feed" class="feed" role="log" aria-label="对话与任务"></section>
    <form id="composer" class="composer">
      <div id="previews" class="previews" hidden></div>
      <div class="command">
        <label for="command" class="visually-hidden">消息</label>
        <textarea id="command" rows="2" maxlength="16000" placeholder="发消息给希洛…"></textarea>
        <button id="send" type="submit" class="send" disabled>发送 ↵</button>
      </div>
      <div class="toolbar">
        <label for="target" class="visually-hidden">消息目标</label>
        <select id="target"><option value="">直接对话 · 希洛</option></select>
        <button type="button" class="chip" data-context="screen" disabled>附带截屏</button>
        <button type="button" class="chip" data-context="clipboard">附带剪贴板</button>
        <button type="button" class="chip" data-context="window">当前窗口</button>
      </div>
      <p id="draft-hint" class="feedback" role="status" hidden></p>
      <p id="feedback" class="feedback" role="status" hidden></p>
    </form>
    <footer class="footer"><div id="devices" class="devices"></div><span class="shortcuts">Enter 发送 · Shift+Enter 换行 · Esc 隐藏</span></footer>
  </main>
</body>
</html>
`
