import { createHash } from 'node:crypto'

const style = String.raw`
  :root {
    color-scheme: dark;
    --backdrop: light-dark(#e4ebf3, #090d15);
    --surface: light-dark(#f6f8fc, #121824);
    --raised: light-dark(#ffffff, #1b2332);
    --hover: light-dark(#e7edf4, #263143);
    --line: light-dark(#d7e0ea, #2b3649);
    --text: light-dark(#19293d, #e9eff7);
    --muted: light-dark(#52627a, #9caec4);
    --accent: light-dark(#24428a, #f2c879);
    --accent-fill: light-dark(#1b326b, #fad48b);
    --accent-text: light-dark(#fff, #0b1226);
    --accent-wash: light-dark(#e8eefb, #1a2748);
    --warm: light-dark(#945916, #ffd48e);
    --warm-wash: light-dark(#fff3df, #34291f);
    --danger: light-dark(#a1354a, #ff9da8);
    --shadow: 0 12px 32px #0003;
    font: 13px/1.5 "Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif;
  }
  @media (prefers-color-scheme: light) { :root { color-scheme: light; } }
  :root[data-theme="light"] { color-scheme: light; }
  :root[data-theme="dark"] { color-scheme: dark; }
  *, *::before, *::after { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; width: 100%; height: 100dvh; overflow: hidden; }
  body {
    display: grid; place-items: center; color: var(--text);
    background: radial-gradient(ellipse at 50% 8%, light-dark(#ebf1fb,#162447), transparent 68%), var(--backdrop);
  }
  [data-host="webview2"] body { background: light-dark(rgba(248, 250, 253, 0.88), rgba(11, 18, 38, 0.88)); }
  button, textarea { font: inherit; color: inherit; }
  button { cursor: pointer; }
  button:disabled { cursor: default; opacity: .48; }
  button, a, textarea, summary, [tabindex="-1"] { -webkit-tap-highlight-color: transparent; }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  [hidden] { display: none !important; }
  .sr-only { position: absolute; width: 1px; height: 1px; padding: 0; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  .shell {
    position: relative; width: min(100%, 440px); height: min(100%, 620px); overflow: hidden;
    background: radial-gradient(ellipse at 28% 0, light-dark(#eaf0fb,#172546), transparent 60%), var(--surface);
  }
  [data-host="webview2"] .shell {
    width: 100%; height: 100%;
    background: radial-gradient(ellipse at 28% 0, light-dark(#89a8e624,#4e76c81c), transparent 60%);
  }
  @media (min-width: 520px) and (min-height: 680px) {
    :root:not([data-host="webview2"]) .shell { border-radius: 22px; box-shadow: 0 24px 90px #05091136; }
  }
  .layout { display: flex; flex-direction: column; height: 100%; }
  .layout > :not(.feed) { flex-shrink: 0; }
  .shell[data-collapsed="true"] { height: 48px; }
  .shell[data-collapsed="true"] .layout > :not(.header) { display: none; }
  .header {
    position: relative; z-index: 3; height: 48px; display: flex; align-items: center; gap: 8px;
    padding: 0 12px; user-select: none; background: linear-gradient(180deg, light-dark(#fff5,#b3cbff08), transparent);
  }
  [data-host="webview2"] .header { cursor: grab; }
  .header::after { content: ""; position: absolute; inset: auto 12px 0; height: 1px; background: var(--line); opacity: .65; }
  .avatar {
    --aura: light-dark(#2c4c9c, #f2c879);
    position: relative; display: grid; place-items: center; overflow: hidden; flex: none;
    width: 32px; height: 32px; border-radius: 11px; background: #0b1328;
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--aura) 52%, transparent),
      0 0 13px color-mix(in srgb, var(--aura) 24%, transparent);
    transition: box-shadow 220ms ease, background-color 220ms ease;
  }
  .avatar[data-mood="happy"] { --aura: light-dark(#b8741e,#fad48b); }
  .avatar[data-mood="thinking"] { --aura: light-dark(#565cbc,#a6abff); }
  .avatar[data-mood="working"] { --aura: light-dark(#2462b8,#8dc6ff); }
  .avatar[data-mood="alert"] { --aura: light-dark(#ab3956,#ff9da8); }
  .avatar[data-mood="sleepy"] { --aura: light-dark(#7553a1,#cdb1ff); }
  .avatar[data-mood="curious"] { --aura: light-dark(#2c5ea8,#93c5fd); }
  .avatar[data-mood="amused"] { --aura: light-dark(#c26a1d,#fdba74); }
  .avatar[data-mood="cozy"] { --aura: light-dark(#a4566e,#f9a8d4); }
  .avatar[data-mood="focused"] { --aura: light-dark(#2b5cb8,#93c5fd); }
  .avatar img { position: absolute; inset: 1px; width: calc(100% - 2px); height: calc(100% - 2px); border-radius: inherit; object-fit: cover; }
  .avatar svg { width: 100%; height: 100%; }
  .avatar-large { width: 66px; height: 66px; border-radius: 22px; margin-inline: auto; }
  .icon { width: 16px; height: 16px; display: block; flex: none; }
  .icon-button, .pill, .chip, .action {
    display: inline-flex; align-items: center; justify-content: center; gap: 5px;
    border: 0; white-space: nowrap; background: transparent; border-radius: 8px;
  }
  .icon-button { width: 28px; height: 28px; padding: 0; color: var(--muted); }
  .icon-button:hover:not(:disabled), .pill:hover:not(:disabled), .chip:hover:not(:disabled), .action:hover:not(:disabled) {
    background: var(--hover); color: var(--text);
  }
  .icon-button[aria-pressed="true"], .chip[aria-expanded="true"] { background: var(--accent-wash); color: var(--accent); }
  .identity { min-width: 0; padding: 4px 0 4px 2px; font-weight: 650; text-align: left; }
  .identity .icon, .target .icon { width: 12px; height: 12px; color: var(--muted); }
  .ellipsis { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .mood-label { flex: none; color: var(--accent); border-radius: 20px; padding: 1px 6px; background: var(--accent-wash); font-size: 10px; }
  .mood-label[data-mood="alert"] { color: var(--warm); background: var(--warm-wash); }
  .online { width: 6px; height: 6px; border-radius: 50%; flex: none; background: var(--muted); }
  .online[data-online="true"] { background: var(--accent); box-shadow: 0 0 7px var(--accent); }
  .header-actions { display: flex; align-items: center; gap: 2px; margin-left: auto; flex: none; }
  .menu {
    position: absolute; z-index: 6; width: min(270px, calc(100vw - 24px)); max-height: min(380px, 66dvh); overflow: auto;
    padding: 6px; border: 1px solid var(--line); border-radius: 13px; background: var(--raised); box-shadow: var(--shadow);
    scrollbar-width: thin;
  }
  .identity-menu { inset: 44px auto auto 12px; }
  .target-menu { inset: auto auto calc(100% - 4px) 0; }
  .menu-group + .menu-group { border-top: 1px solid var(--line); margin-top: 4px; padding-top: 4px; }
  .menu-label { color: var(--muted); font-size: 11px; padding: 4px 8px; }
  .menu-item {
    width: 100%; display: flex; align-items: center; gap: 7px; padding: 6px 8px; text-align: left;
    border: 0; border-radius: 7px; background: transparent;
  }
  .menu-item:hover, .menu-item:focus { outline: 0; background: var(--hover); }
  .menu-item[aria-checked="true"] { color: var(--accent); }
  .menu-mark { width: 13px; flex: none; font-weight: 700; }
  .approvals { max-height: min(34dvh, 205px); overflow: auto; padding: 8px 12px 0; scrollbar-width: thin; }
  .approval { padding: 8px 10px; border-radius: 10px; background: var(--warm-wash); color: var(--warm); }
  .approval + .approval { margin-top: 5px; }
  .approval pre { max-height: 68px; overflow: auto; margin: 4px 0; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--text); }
  .approval-actions { display: flex; justify-content: flex-end; gap: 5px; margin-top: 4px; }
  .action { min-height: 26px; padding: 3px 8px; color: var(--muted); font-size: 12px; }
  .accent-action { color: var(--accent); background: var(--accent-wash); font-weight: 650; }
  .approval .accent-action { color: var(--warm); background: light-dark(#f7e3bd,#4b382d); }
  .spinner { width: 10px; height: 10px; border: 1.5px solid currentColor; border-right-color: transparent; border-radius: 50%; animation: spin .8s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
  .feed {
    flex: 1; min-height: 0; display: flex; flex-direction: column; gap: 15px; overflow: auto;
    scrollbar-width: thin; scrollbar-color: var(--line) transparent; overscroll-behavior: contain;
    padding: 16px 14px; overflow-wrap: anywhere;
  }
  .feed > * { flex-shrink: 0; }
  .empty { margin: auto; text-align: center; }
  .empty h1 { margin: 13px 0 14px; font-size: 20px; letter-spacing: .015em; font-weight: 630; }
  .starters { display: grid; gap: 6px; }
  .starter {
    justify-content: space-between; gap: 14px; min-height: 33px; padding: 5px 10px;
    background: light-dark(#ffffffac,#b3cbff0b); color: var(--muted);
  }
  .starter .icon { width: 13px; height: 13px; color: var(--accent); }
  .message { align-self: flex-start; max-width: min(94%, 625px); min-width: 0; }
  .message[data-role="user"] { align-self: flex-end; max-width: min(87%, 590px); }
  .message[data-role="user"] .message-text {
    background: var(--accent-wash); border-radius: 13px 13px 3px 13px; padding: 7px 10px; white-space: pre-wrap;
  }
  .meta { display: flex; align-items: baseline; gap: 7px; color: var(--muted); font-size: 11px; margin-bottom: 3px; }
  .message[data-role="user"] .meta { justify-content: flex-end; }
  .meta strong { color: var(--accent); font-size: 12px; }
  .message[data-role="user"] .meta strong { color: var(--muted); font-weight: 500; }
  .message-text, .event p { font-size: 13px; line-height: 1.62; }
  .message-text > :first-child { margin-top: 0; }
  .message-text > :last-child { margin-bottom: 0; }
  .message-text :is(p, ul, ol, blockquote) { margin: 6px 0; }
  .message-text p { white-space: pre-line; }
  .message-text :is(h1, h2, h3) { margin: 8px 0 4px; line-height: 1.4; font-weight: 650; }
  .message-text h1 { font-size: 17px; }
  .message-text h2 { font-size: 15px; }
  .message-text h3 { font-size: 13px; }
  .message-text :is(ul, ol) { padding-inline-start: 21px; }
  .message-text blockquote { border-inline-start: 2px solid var(--accent); padding: 2px 8px; color: var(--muted); white-space: pre-line; }
  .message-text hr { border: 0; height: 1px; background: var(--line); margin: 10px 0; }
  .message-text a { color: var(--accent); text-underline-offset: 3px; }
  code, pre { font: 12px/1.5 "Cascadia Mono", Consolas, monospace; }
  .message-text :not(pre) > code { border-radius: 4px; background: var(--hover); padding: 1px 4px; }
  .code-block { margin: 8px 0; overflow: hidden; border-radius: 9px; background: var(--raised); }
  .code-bar { display: flex; align-items: center; justify-content: space-between; padding: 2px 6px 2px 9px; color: var(--muted); background: var(--hover); font-size: 11px; }
  .code-block pre { margin: 0; padding: 9px; overflow-x: auto; white-space: pre; }
  .stream-text { white-space: pre-wrap; }
  .stream-text::after {
    content: ""; display: inline-block; width: 2px; height: 1em; margin-left: 2px;
    vertical-align: -.1em; background: var(--accent); animation: blink 1s steps(2, jump-none) infinite;
  }
  @keyframes blink { 50% { opacity: 0; } }
  .tool-steps { margin: 3px 0 5px; color: var(--muted); font-size: 11px; }
  .tool-steps summary { display: inline-flex; align-items: center; gap: 6px; list-style: none; cursor: pointer; background: var(--raised); border-radius: 12px; padding: 3px 8px; }
  .tool-steps summary::-webkit-details-marker { display: none; }
  .tool-steps summary::after { content: "▸"; margin-left: 2px; }
  .tool-steps[open] summary::after { content: "▾"; }
  .tool-steps ul { margin: 4px 0 0; padding: 3px 7px 3px 12px; list-style: none; border-inline-start: 1px solid var(--line); }
  .tool-steps li { display: flex; gap: 6px; margin: 3px 0; }
  .step-state { color: var(--accent); min-width: 12px; }
  .step-state[data-phase="failed"] { color: var(--danger); }
  .step-state[data-phase="awaiting_approval"] { color: var(--warm); }
  .event { align-self: flex-start; max-width: 96%; padding: 5px 9px; border-inline-start: 2px solid var(--accent); color: var(--muted); }
  .event[data-severity="warn"], .event[data-severity="critical"] { border-color: var(--warm); }
  .event strong { color: var(--text); }
  .event p { margin: 2px 0; white-space: pre-wrap; }
  .event .action { padding-inline: 0; }
  .composer { margin: 0; min-width: 0; padding: 7px 12px 11px; }
  .chips { display: flex; align-items: center; gap: 5px; margin-bottom: 7px; overflow-x: auto; scrollbar-width: none; }
  .chip { flex: none; min-height: 26px; padding: 3px 7px; background: var(--raised); color: var(--muted); font-size: 11px; }
  .chip .icon { width: 13px; height: 13px; }
  .chip.primary { color: var(--accent); background: var(--accent-wash); }
  .draft-box { position: relative; border-radius: 13px; padding: 5px 8px 7px; background: var(--raised); box-shadow: inset 0 0 0 1px var(--line); }
  .draft-box:focus-within, .shell[data-drop="true"] .draft-box { box-shadow: inset 0 0 0 1px var(--accent); }
  textarea { display: block; width: 100%; padding: 5px 3px; resize: none; background: transparent; border: 0; outline: 0; min-height: 46px; font-size: 14px; line-height: 1.4; }
  .draft-box textarea:focus-visible { outline: 0; }
  textarea::placeholder { color: var(--muted); }
  .composer-actions { display: flex; align-items: center; justify-content: space-between; gap: 8px; position: relative; }
  .target { min-width: 0; justify-content: flex-start; background: var(--surface); color: var(--muted); padding: 3px 7px; min-height: 25px; font-size: 11px; }
  .send { color: var(--accent-text); background: var(--accent-fill); font-weight: 650; min-height: 29px; padding: 4px 8px 4px 10px; }
  .send:hover:not(:disabled) { background: var(--accent-fill); color: var(--accent-text); filter: brightness(1.08); }
  .send .icon { width: 13px; height: 13px; }
  .feedback { margin: 4px 2px 0; font-size: 11px; color: var(--muted); }
  .feedback[data-error="true"] { color: var(--danger); }
  .previews, .attachments { display: flex; align-items: center; flex-wrap: wrap; gap: 5px; margin-top: 5px; }
  .attachment { display: flex; align-items: center; gap: 4px; max-width: 100%; border-radius: 6px; padding: 3px 5px; background: var(--surface); color: var(--muted); font-size: 11px; }
  .attachment img { width: 27px; height: 22px; border-radius: 4px; object-fit: cover; }
  .attachments .attachment img { width: auto; max-width: min(130px, 35vw); height: auto; max-height: 84px; object-fit: contain; }
  .attachment .icon-button { width: 20px; height: 20px; }
  .attachment .icon { width: 13px; height: 13px; }
  .resource-card {
    position: relative; max-height: min(45dvh, 275px); overflow: auto; scrollbar-width: thin;
    margin: 0 12px 2px; padding: 8px 10px; border-radius: 12px; background: var(--raised); box-shadow: var(--shadow);
  }
  .card-heading { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
  .card-heading h2 { font-size: 13px; margin: 0; }
  .resource-body { display: grid; gap: 7px; }
  .resource-body p { margin: 4px 0; }
  .resource-line { display: flex; align-items: baseline; justify-content: space-between; gap: 9px; font-size: 11px; }
  .resource-line span:last-child { color: var(--muted); font-variant-numeric: tabular-nums; }
  .disk-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 3px 9px; }
  progress { display: block; width: 100%; height: 5px; margin: 3px 0 0; appearance: none; border: 0; border-radius: 10px; background: var(--hover); }
  progress::-webkit-progress-bar { border-radius: 10px; background: var(--hover); }
  progress::-webkit-progress-value { border-radius: 10px; background: var(--accent); }
  progress::-moz-progress-bar { border-radius: 10px; background: var(--accent); }
  .resource-actions { display: flex; justify-content: flex-end; margin-top: 6px; }
  .skin-layer { position: absolute; z-index: 10; inset: 0; display: flex; justify-content: flex-end; background: #060b1466; }
  .skins {
    display: flex; flex-direction: column; gap: 8px; width: min(100%, 334px); height: 100%; padding: 13px;
    color: var(--text); background: var(--surface); box-shadow: -9px 0 38px #0003; animation: slide-in 190ms ease-out;
  }
  @keyframes slide-in { from { transform: translateX(100%); } }
  .skins-header { padding-bottom: 5px; border-bottom: 1px solid var(--line); }
  .skin-persona { margin: 0; font-size: 12px; color: var(--muted); }
  .skin-slots { overflow: auto; display: grid; align-content: start; gap: 7px; scrollbar-width: thin; }
  .skin-slot { display: flex; align-items: center; justify-content: space-between; gap: 5px; padding: 5px 7px 5px 5px; border-radius: 10px; background: var(--raised); }
  .skin-slot[data-drop="true"] { outline: 1px solid var(--accent); outline-offset: -1px; }
  .skin-slot .avatar { width: 35px; height: 35px; }
  .skin-label { text-align: left; }
  .skin-label small { display: block; font-size: 10px; color: var(--muted); }
  .skin-slot .pill { justify-content: flex-start; padding: 3px 5px; flex: 1; }
  .skins-footer { margin-top: auto; }
  @media (max-width: 370px) {
    .header { padding-inline: 7px; gap: 5px; }
    .header-actions { gap: 0; }
    .icon-button { width: 24px; }
    .chip { padding-inline: 5px; }
    .chip .icon { display: none; }
  }
  @media (max-width: 310px) { .mood-label { display: none; } }
  @media (prefers-reduced-motion: reduce) {
    *, *::before, *::after { animation-duration: .01ms !important; transition-duration: .01ms !important; }
  }
`

const script = String.raw`
  'use strict';
  const launchUrl = new URL(location.href);
  if (launchUrl.searchParams.has('token')) {
    launchUrl.searchParams.delete('token');
    history.replaceState(null, '', launchUrl.pathname + launchUrl.search + launchUrl.hash);
  }
  const webview = window.chrome?.webview;
  if (webview) document.documentElement.dataset.host = 'webview2';

  document.addEventListener('DOMContentLoaded', () => {
    const svgNS = 'http://www.w3.org/2000/svg';
    const icons = {
      chevron: 'm6 9 6 6 6-6',
      skin: 'M12 3a9 9 0 1 0 0 18h1a2 2 0 0 0 1.5-3.3 1.5 1.5 0 0 1 1.2-2.5H18a3 3 0 0 0 3-3A9 9 0 0 0 12 3ZM7.5 11h.01M10 7.5h.01m4.5 0h.01m3 3.5h.01',
      pin: 'm12 15 0 6M8 3h8m-7 0v6l-3 3v3h12v-3l-3-3V3',
      console: 'M13 5h6v6m0-6-9 9m7 1v4H5V7h4',
      theme: 'M20.5 14A8.5 8.5 0 0 1 10 3.5 8.5 8.5 0 1 0 20.5 14ZM16 4v4m-2-2h4',
      hide: 'M5 12h14',
      expand: 'M5 12h14m-7-7v14',
      close: 'm6 6 12 12M18 6 6 18',
      memory: 'M4 7h16v10H4zM1 10h3m-3 4h3m16-4h3m-3 4h3M8 10v4m4-4v4m4-4v4',
      region: 'M9 4H4v5m11-5h5v5M4 15v5h5m11-5v5h-5M9 9h6v6H9z',
      capture: 'M4 8V5h4m8 0h4v3m0 8v3h-4m-8 0H4v-3m3-4a5 5 0 0 1 10 0 5 5 0 0 1-10 0Z',
      window: 'M4 5h16v14H4zM4 9h16M7 7h.01M10 7h.01',
      clipboard: 'M9 4H6v17h12V4h-3m-6-1h6v4H9zm0 9h6m-6 4h6',
      send: 'M12 19V5m-6 6 6-6 6 6',
      arrow: 'M5 12h14m-6-6 6 6-6 6',
      folder: 'M3 6h7l2 2h9v11H3z',
    };
    const moods = {
      idle: ['就绪', '待机', 'M22 29q1-3 2 0m16 0q1-3 2 0', 'M28 36q4 4 8 0', ''],
      happy: ['开心', '开心', 'M19 30q3-6 7 0m12 0q3-6 7 0', 'M26 35q6 10 12 0Z', 'M48 18v7m-3.5-3.5h7'],
      thinking: ['思考中', '思考', 'M23 28v2m18-3v4', 'M27 37h7', 'M46 14h.1M51 11h.1'],
      working: ['干活中', '干活', 'M20 29h6m12 0h6m-21 0v2m18-2v2', 'M28 36q4 3 8 0', 'm47 14 4-4-1 5h4l-5 6 1-6Z'],
      alert: ['待确认', '警惕', 'M22 26v5m20-5v5', 'M30 37a2 2 0 1 0 4 0 2 2 0 1 0-4 0', 'M51 12v5m0 4h.1'],
      sleepy: ['小憩中', '小憩', 'M19 29q4 4 8 0m10 0q4 4 8 0', 'M30 37q2-2 4 0', 'M45 16h5l-5 5h5m1-11h4l-4 4h4'],
      curious: ['好奇', '好奇', 'M22 27v4m20-5v6', 'M30 37a2 2 0 1 0 4 0', 'M46 14q2-3 4 0'],
      amused: ['开心打趣', '打趣', 'M19 31q3-5 7-1m12 1q3-5 7-1', 'M27 36q5 6 10 0', 'M48 16l2 2m-2 0l2-2'],
      cozy: ['惬意', '惬意', 'M19 31q4-3 8 0m10 0q4-3 8 0', 'M29 37q3 2 6 0', 'M48 17c1-2 4-2 4 1'],
      focused: ['专注', '专注', 'M20 29h6m12 0h6', 'M28 37h8', 'M47 15h6'],
    };
    const avatarMoodKeys = ['idle', 'happy', 'thinking', 'working', 'alert', 'sleepy'];
    const statusLabels = { queued: '排队中', running: '执行中', awaiting_approval: '待批准', failed: '失败', completed: '已完成' };
    const contextLabels = { window: '上一窗口', clipboard: '剪贴板' };
    const imageExtensions = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
    const maxAttachments = 4;
    const maxAttachmentBase64 = 6000000;
    const maxAvatarBytes = 2 * 1024 * 1024;
    const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
    const drafts = new Map();
    const capturing = new Set();
    const deciding = new Map();
    const feedRows = new Map();
    const reveals = new Map();
    const streamedReplies = new Set();
    const expandedTools = new Set();
    const sessionResponses = new Set();
    let state = {
      connected: false, allowScreenCapture: false, activeSessionId: 'default', personaId: 'default', personaName: 'Hespera',
      mood: { mood: 'idle' }, availablePersonas: [], availableSessions: [], checkInBubblesEnabled: false, devices: [],
      pendingApprovals: [], recentTasks: [], messages: [], notifications: [], bubbles: [], avatarVersion: 0,
    };
    let streamReady = false;
    let sending = false;
    let composing = false;
    let targetId = '';
    let activeMenu;
    let pendingSession;
    let bubbleContext;
    let resourceSnapshot;
    let resourceLoading = false;
    let skinRequest = 0;
    let skinBusy = false;
    let skinPerson;
    let avatarKey;
    let captureTimer;
    let frameRequest = 0;
    let revealRequest = 0;

    function element(tag, className, text) {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    }
    function svgNode(tag, attributes) {
      const node = document.createElementNS(svgNS, tag);
      for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
      return node;
    }
    function icon(name) {
      const drawing = svgNode('svg', { viewBox: '0 0 24 24', class: 'icon', 'aria-hidden': 'true', focusable: 'false' });
      drawing.append(svgNode('path', {
        d: icons[name], fill: 'none', stroke: 'currentColor', 'stroke-width': 1.65, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
      }));
      return drawing;
    }
    function button(className, text, onClick) {
      const node = element('button', className, text);
      node.type = 'button';
      if (onClick) node.addEventListener('click', onClick);
      return node;
    }
    function iconButton(name, label, handler) {
      const node = button('icon-button', undefined, handler);
      node.title = label;
      node.setAttribute('aria-label', label);
      node.append(icon(name));
      return node;
    }
    function sendToHost(message) {
      if (!webview) return false;
      webview.postMessage(message);
      return true;
    }
    function httpUrl(value) {
      try {
        const url = new URL(value);
        if ((url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password) return url.href;
      } catch {}
    }
    function openUrl(value) {
      const url = httpUrl(value);
      if (url && !sendToHost({ type: 'open_url', url })) window.open(url, '_blank', 'noopener,noreferrer');
    }
    async function api(path, body) {
      const options = body === undefined ? undefined : {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      };
      const response = await fetch('/api/' + path, options);
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'request_failed');
      return data;
    }
    function connected() { return streamReady && state.connected; }
    function feedback(text = '', error = false) {
      announce.textContent = text;
      announce.hidden = !text;
      announce.dataset.error = String(error);
    }
    function avatarSlug(id) {
      return typeof id === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(id) && !id.includes('..') && !id.endsWith('.') &&
        !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(id) ? id : 'default';
    }
    function avatarUrl(id, mood) {
      return '/api/avatar/' + avatarSlug(id) + '/' + mood + '?v=' + state.avatarVersion;
    }
    let mascotSeq = 0;
    function mascot(mood) {
      const id = 'hm-' + (++mascotSeq);
      const drawing = svgNode('svg', { viewBox: '0 0 64 64', fill: 'none', 'aria-hidden': 'true', focusable: 'false' });
      const defs = svgNode('defs');
      const bg = svgNode('radialGradient', { id: id + '-bg', cx: '32%', cy: '24%', r: '88%' });
      bg.append(
        svgNode('stop', { offset: '0%', 'stop-color': '#1E3368' }),
        svgNode('stop', { offset: '55%', 'stop-color': '#0B1328' }),
        svgNode('stop', { offset: '100%', 'stop-color': '#050914' }),
      );
      const starGrad = svgNode('linearGradient', { id: id + '-star', x1: 20, y1: 12, x2: 46, y2: 52, gradientUnits: 'userSpaceOnUse' });
      starGrad.append(
        svgNode('stop', { offset: '0%', 'stop-color': '#FFFFFF' }),
        svgNode('stop', { offset: '48%', 'stop-color': '#FDF4DC' }),
        svgNode('stop', { offset: '100%', 'stop-color': mood === 'alert' ? '#FF9DA8' : '#F2BD62' }),
      );
      const orbitGrad = svgNode('linearGradient', { id: id + '-orbit', x1: 32, y1: 22, x2: 32, y2: 42, gradientUnits: 'userSpaceOnUse' });
      orbitGrad.append(
        svgNode('stop', { offset: '0%', 'stop-color': '#87A4DB', 'stop-opacity': '0.44' }),
        svgNode('stop', { offset: '58%', 'stop-color': '#DCE8FF', 'stop-opacity': '0.94' }),
        svgNode('stop', { offset: '100%', 'stop-color': '#F8D282' }),
      );
      const clipBack = svgNode('clipPath', { id: id + '-k' });
      clipBack.append(svgNode('rect', { x: 0, y: 0, width: 64, height: 32 }));
      const clipFront = svgNode('clipPath', { id: id + '-f' });
      clipFront.append(svgNode('rect', { x: 0, y: 32, width: 64, height: 32 }));
      defs.append(bg, starGrad, orbitGrad, clipBack, clipFront);

      const backGroup = svgNode('g', { transform: 'rotate(-26 32 32)' });
      backGroup.append(
        svgNode('ellipse', { cx: 32, cy: 32, rx: 24.5, ry: 9.5, stroke: 'url(#' + id + '-orbit)', 'stroke-width': 2.5, 'clip-path': 'url(#' + id + '-k)' }),
        svgNode('circle', { cx: 13.4, cy: 26.8, r: 1.7, fill: '#B9D4FF', opacity: .88 }),
      );
      const frontGroup = svgNode('g', { transform: 'rotate(-26 32 32)' });
      frontGroup.append(
        svgNode('ellipse', { cx: 32, cy: 32, rx: 24.5, ry: 9.5, stroke: 'url(#' + id + '-orbit)', 'stroke-width': 2.5, 'clip-path': 'url(#' + id + '-f)' }),
        svgNode('circle', { cx: 53.6, cy: 36.6, r: 3.4, fill: '#FAD48B' }),
        svgNode('circle', { cx: 9.8, cy: 35.8, r: 2.3, fill: '#D2E4FF' }),
      );
      drawing.append(
        defs,
        svgNode('rect', { width: 64, height: 64, rx: 14, fill: 'url(#' + id + '-bg)' }),
        backGroup,
        svgNode('path', {
          d: 'M 32 10 C 32 25.5, 36.5 32, 50 32 C 36.5 32, 32 38.5, 32 54 C 32 38.5, 27.5 32, 14 32 C 27.5 32, 32 25.5, 32 10 Z',
          fill: 'url(#' + id + '-star)',
        }),
        frontGroup,
        svgNode('rect', { x: 1, y: 1, width: 62, height: 62, rx: 13, stroke: 'var(--aura)', 'stroke-opacity': mood === 'sleepy' ? 0.35 : 0.55, 'stroke-width': 1.2 }),
      );
      return drawing;
    }
    function paintAvatar(node, mood, url) {
      node.dataset.mood = mood;
      node.replaceChildren(mascot(mood));
      if (url) {
        const image = element('img');
        image.alt = '';
        image.hidden = true;
        image.addEventListener('load', () => { image.hidden = false; }, { once: true });
        image.addEventListener('error', () => image.remove(), { once: true });
        image.src = url;
        node.append(image);
      }
    }

    const panel = element('main', 'shell');
    panel.setAttribute('aria-label', 'Hespera桌面伴侣');
    const layout = element('div', 'layout');
    const header = element('header', 'header');
    const avatar = element('span', 'avatar');
    avatar.setAttribute('aria-hidden', 'true');
    const identity = button('pill identity', undefined, () => toggleMenu(identity, identityMenu));
    const identityText = element('span', 'ellipsis');
    identity.append(identityText, icon('chevron'));
    const identityMenu = createMenu(identity, 'identity-menu', '人设与会话');
    const moodBadge = element('span', 'mood-label', '就绪');
    moodBadge.setAttribute('role', 'status');
    const online = element('span', 'online');
    online.setAttribute('role', 'img');
    const skinToggle = iconButton('skin', '换肤', toggleSkins);
    skinToggle.setAttribute('aria-haspopup', 'dialog');
    const pin = iconButton('pin', '置顶', () => {
      const pinned = pin.getAttribute('aria-pressed') !== 'true';
      if (sendToHost({ type: 'set_pinned', pinned })) pin.setAttribute('aria-pressed', String(pinned));
    });
    pin.setAttribute('aria-pressed', 'false');
    pin.disabled = !webview;
    if (!webview) pin.title = '置顶仅在桌面窗口可用';
    const consoleButton = iconButton('console', '控制台', () => openUrl(state.hubConsoleUrl));
    const theme = iconButton('theme', '明暗切换', toggleTheme);
    const hide = iconButton('hide', '收起', () => {
      if (panel.dataset.collapsed === 'true') window.__shilohFocusInput();
      else hideCompanion();
    });
    hide.setAttribute('aria-expanded', 'true');
    const headerActions = element('div', 'header-actions');
    headerActions.append(skinToggle, pin, consoleButton, theme, hide);
    header.append(avatar, identity, moodBadge, online, headerActions, identityMenu);
    header.addEventListener('pointerdown', event => {
      if (event.button === 0 && !event.target.closest('button, [role="menu"]') && sendToHost({ type: 'drag_start' })) event.preventDefault();
    });

    const approvals = element('section', 'approvals');
    approvals.setAttribute('aria-label', '待确认操作');
    const feed = element('section', 'feed');
    feed.setAttribute('role', 'log');
    feed.setAttribute('aria-label', '对话与事件');
    feed.tabIndex = 0;
    const empty = createEmptyState();
    const resourceCard = element('section', 'resource-card');
    resourceCard.id = 'local-resources';
    resourceCard.hidden = true;
    const resourceHeading = element('div', 'card-heading');
    const resourceTitle = element('h2', '', '本机资源');
    resourceTitle.id = 'local-resource-title';
    resourceCard.setAttribute('aria-labelledby', resourceTitle.id);
    resourceHeading.append(resourceTitle, iconButton('close', '关闭本机资源', () => toggleResources(false)));
    const resourceBody = element('div', 'resource-body');
    resourceBody.setAttribute('aria-live', 'polite');
    const resourceActions = element('div', 'resource-actions');
    const analyzeResources = button('action accent-action', '发给Hespera分析', sendResources);
    resourceActions.append(analyzeResources);
    resourceCard.append(resourceHeading, resourceBody, resourceActions);

    const form = element('form', 'composer');
    const chips = element('div', 'chips');
    chips.setAttribute('aria-label', '快捷操作');
    const resourcesChip = makeChip('memory', '查内存', () => toggleResources(resourceCard.hidden));
    resourcesChip.classList.add('primary');
    resourcesChip.setAttribute('aria-controls', resourceCard.id);
    resourcesChip.setAttribute('aria-expanded', 'false');
    const regionChip = makeChip('region', '框选截图', () => requestScreen('region'));
    const screenChip = makeChip('capture', '隐身截屏', () => requestScreen('full'));
    const windowChip = makeChip('window', '上一窗口', () => captureContext('window'));
    const clipboardChip = makeChip('clipboard', '剪贴板', () => captureContext('clipboard'));
    chips.append(resourcesChip, regionChip, screenChip, windowChip, clipboardChip);
    const draftBox = element('div', 'draft-box');
    const previews = element('div', 'previews');
    const command = element('textarea');
    command.rows = 2;
    command.maxLength = 16000;
    command.setAttribute('aria-label', '消息');
    command.setAttribute('aria-keyshortcuts', 'Enter Shift+Enter');
    const composerActions = element('div', 'composer-actions');
    const target = button('pill target', undefined, () => toggleMenu(target, targetMenu));
    const targetText = element('span', 'ellipsis');
    target.append(targetText, icon('chevron'));
    const targetMenu = createMenu(target, 'target-menu', '消息目标');
    const send = button('action send', '发送');
    send.type = 'submit';
    send.title = 'Enter 发送 · Shift+Enter 换行';
    send.append(icon('send'));
    composerActions.append(target, send, targetMenu);
    draftBox.append(previews, command, composerActions);
    const announce = element('p', 'feedback');
    announce.setAttribute('role', 'status');
    announce.hidden = true;
    const draftHint = element('p', 'feedback');
    draftHint.setAttribute('role', 'status');
    form.append(chips, draftBox, draftHint, announce);

    const skinLayer = element('div', 'skin-layer');
    skinLayer.hidden = true;
    const skins = element('section', 'skins');
    skins.setAttribute('role', 'dialog');
    skins.setAttribute('aria-modal', 'true');
    const skinsHeader = element('div', 'card-heading skins-header');
    const skinsTitle = element('h2', '', '立绘换肤');
    skinsTitle.id = 'skin-drawer-title';
    skins.setAttribute('aria-labelledby', skinsTitle.id);
    const skinClose = iconButton('close', '关闭换肤', toggleSkins);
    skinsHeader.append(skinsTitle, skinClose);
    const skinPersona = element('p', 'skin-persona');
    const skinSlots = element('div', 'skin-slots');
    const skinStatus = element('p', 'feedback');
    skinStatus.setAttribute('role', 'status');
    skinStatus.hidden = true;
    const openAvatarDir = button('action accent-action', '打开立绘文件夹', () => sendToHost({ type: 'open_avatars_dir' }));
    openAvatarDir.prepend(icon('folder'));
    openAvatarDir.disabled = !webview;
    if (!webview) openAvatarDir.title = '立绘文件夹可从桌面窗口打开';
    const skinsFooter = element('div', 'skins-footer');
    skinsFooter.append(openAvatarDir);
    skins.append(skinsHeader, skinPersona, skinSlots, skinStatus, skinsFooter);
    skinLayer.append(skins);
    skinLayer.addEventListener('click', event => { if (event.target === skinLayer) toggleSkins(); });
    layout.append(header, approvals, feed, resourceCard, form);
    panel.append(layout, skinLayer);
    document.body.append(panel);

    function makeChip(name, label, action) {
      const chip = button('chip', label, action);
      chip.prepend(icon(name));
      return chip;
    }
    function createEmptyState() {
      const node = element('div', 'empty');
      const mark = element('div', 'avatar avatar-large');
      paintAvatar(mark, 'idle');
      const starters = element('div', 'starters');
      for (const prompt of ['谁最吃我内存？', '看看我刚才的窗口', '汇报服务器和设备状态']) {
        const starter = button('chip starter', prompt, async () => {
          command.value = prompt;
          window.__shilohFocusInput();
          if (prompt === '看看我刚才的窗口') await captureContext('window');
          renderComposer();
        });
        starter.append(icon('arrow'));
        starters.append(starter);
      }
      node.append(mark, element('h1', '', '想先看看什么？'), starters);
      return node;
    }
    function toggleTheme() {
      const root = document.documentElement;
      const next = getComputedStyle(root).colorScheme === 'light' ? 'dark' : 'light';
      root.dataset.theme = next;
      try { localStorage.setItem('shiloh-companion-theme', next); } catch {}
    }
    function setCollapsed(collapsed) {
      panel.dataset.collapsed = String(collapsed);
      hide.setAttribute('aria-expanded', String(!collapsed));
      hide.title = collapsed ? '展开' : '收起';
      hide.setAttribute('aria-label', hide.title);
      hide.replaceChildren(icon(collapsed ? 'expand' : 'hide'));
    }
    function hideCompanion() {
      if (!sendToHost({ type: 'hide' })) setCollapsed(true);
    }
    function sessionTitle(id) {
      if (id === 'default') return '主会话';
      if (id.startsWith('desktop-')) return '桌面临时会话 · ' + id.slice(8);
      return state.availableSessions.find(session => session.id === id)?.title || id;
    }
    function renderHeader() {
      const mood = Object.hasOwn(moods, state.mood?.mood) ? state.mood.mood : 'idle';
      const key = avatarSlug(state.personaId) + '/' + mood + '/' + state.avatarVersion;
      if (key !== avatarKey) {
        avatarKey = key;
        paintAvatar(avatar, mood, avatarUrl(state.personaId, mood));
      }
      moodBadge.dataset.mood = mood;
      moodBadge.textContent = moods[mood][0];
      moodBadge.title = state.mood?.detail || '';
      online.dataset.online = String(connected());
      online.title = connected() ? '已连接' : '等待连接';
      online.setAttribute('aria-label', online.title);
      identityText.textContent = state.personaName + ' · ' + sessionTitle(state.activeSessionId);
      identity.title = identityText.textContent;
      command.placeholder = '发消息给' + state.personaName + '…';
      consoleButton.disabled = !state.hubConsoleUrl;
    }

    function createMenu(trigger, className, label) {
      const menu = element('div', 'menu ' + className);
      menu.id = className;
      menu.hidden = true;
      menu.setAttribute('role', 'menu');
      menu.setAttribute('aria-label', label);
      trigger.setAttribute('aria-haspopup', 'menu');
      trigger.setAttribute('aria-controls', menu.id);
      trigger.setAttribute('aria-expanded', 'false');
      trigger.addEventListener('keydown', event => {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
        event.preventDefault();
        openMenu(trigger, menu, event.key === 'ArrowUp');
      });
      menu.addEventListener('keydown', event => {
        const items = Array.from(menu.querySelectorAll('button:not(:disabled)'));
        const index = items.indexOf(document.activeElement);
        let next;
        if (event.key === 'ArrowDown') next = (index + 1) % items.length;
        else if (event.key === 'ArrowUp') next = (index + items.length - 1) % items.length;
        else if (event.key === 'Home') next = 0;
        else if (event.key === 'End') next = items.length - 1;
        else if (event.key === 'Tab') { closeMenu(true); return; }
        else return;
        event.preventDefault();
        items[next]?.focus();
      });
      return menu;
    }
    function closeMenu(restoreFocus = false) {
      if (!activeMenu) return;
      const { trigger, menu } = activeMenu;
      activeMenu = undefined;
      menu.hidden = true;
      trigger.setAttribute('aria-expanded', 'false');
      if (restoreFocus) trigger.focus();
    }
    function openMenu(trigger, menu, last = false) {
      if (trigger.disabled) return;
      closeMenu();
      menu.replaceChildren(...(trigger === identity ? identityGroups() : targetGroups()));
      activeMenu = { trigger, menu };
      menu.hidden = false;
      trigger.setAttribute('aria-expanded', 'true');
      const items = menu.querySelectorAll('button:not(:disabled)');
      (last ? items[items.length - 1] : items[0])?.focus();
    }
    function toggleMenu(trigger, menu) {
      if (activeMenu?.menu === menu) closeMenu(true);
      else openMenu(trigger, menu);
    }
    function menuGroup(label, items) {
      const group = element('div', 'menu-group');
      group.setAttribute('role', 'group');
      group.setAttribute('aria-label', label);
      const heading = element('div', 'menu-label', label);
      heading.setAttribute('aria-hidden', 'true');
      group.append(heading, ...items);
      return group;
    }
    function menuItem(label, action, checked, role = 'menuitemradio', disabled = false) {
      const item = button('menu-item', undefined, () => {
        closeMenu(true);
        action();
      });
      item.setAttribute('role', role);
      item.tabIndex = -1;
      item.disabled = disabled;
      if (checked !== undefined) item.setAttribute('aria-checked', String(checked));
      item.append(element('span', 'menu-mark', checked ? '✓' : ''), element('span', 'ellipsis', label));
      return item;
    }
    function identityGroups() {
      const personas = state.availablePersonas.filter(persona => persona.id !== 'default')
        .map(persona => menuItem(persona.name, () => changeSession({ personaId: persona.id }), state.personaId === persona.id));
      personas.push(menuItem('恢复默认人设', () => changeSession({ personaId: null }), state.personaId === 'default'));
      const sessionIds = new Set(['default', state.activeSessionId, ...state.availableSessions.map(session => session.id)]);
      const sessions = Array.from(sessionIds, id => menuItem(sessionTitle(id), () => changeSession({ sessionId: id }), id === state.activeSessionId));
      sessions.push(menuItem('新建桌面临时会话', () => changeSession({ sessionId: 'desktop-' + crypto.randomUUID().slice(0, 8) }), undefined, 'menuitem'));
      const checkIn = menuItem('偶尔主动关心冒泡', () => changeSession({ checkInBubblesEnabled: !state.checkInBubblesEnabled }),
        state.checkInBubblesEnabled, 'menuitemcheckbox');
      return [menuGroup('切换人设', personas), menuGroup('切换会话', sessions), menuGroup('主动关心', [checkIn])];
    }
    function targetGroups() {
      const items = [menuItem('直接对话 · ' + state.personaName, () => setTarget(''), !targetId)];
      for (const device of state.devices) {
        if (device.deviceId === state.deviceId || !device.online && device.deviceId !== targetId) continue;
        const label = '派发至 ' + device.name + (device.online ? '' : ' · 离线');
        items.push(menuItem(label, () => setTarget(device.deviceId), targetId === device.deviceId, 'menuitemradio', !device.online));
      }
      return [menuGroup('发送到', items)];
    }
    function setTarget(id) {
      targetId = id;
      renderComposer();
    }
    function finishSession(requestId, failed = false) {
      if (!pendingSession || requestId !== pendingSession.requestId) return;
      clearTimeout(pendingSession.timer);
      pendingSession = undefined;
      renderComposer();
      if (failed) {
        bubbleContext = undefined;
        feedback('会话更新未完成。', true);
      } else {
        feedback();
        showBubbleContext();
      }
    }
    function sessionResponse(requestId, failed = false) {
      if (!requestId || !pendingSession) return;
      if (pendingSession.requestId) finishSession(requestId, failed);
      else {
        // An SSE acknowledgment can arrive while the initiating HTTP request is still open.
        sessionResponses.add((failed ? 'failed:' : 'ok:') + requestId);
        if (sessionResponses.size > 16) sessionResponses.delete(sessionResponses.values().next().value);
      }
    }
    async function changeSession(change) {
      if (!connected() || pendingSession) return;
      const transition = {};
      sessionResponses.clear();
      pendingSession = transition;
      feedback('正在更新会话…');
      renderComposer();
      try {
        const { requestId } = await api('session', change);
        if (pendingSession !== transition) return;
        transition.requestId = requestId;
        if (sessionResponses.has('failed:' + requestId)) finishSession(requestId, true);
        else if (sessionResponses.has('ok:' + requestId)) finishSession(requestId);
        else transition.timer = setTimeout(() => finishSession(requestId, true), 12000);
      } catch {
        finishSession(transition.requestId, true);
      }
    }

    async function decide(approval, action) {
      if (!connected() || deciding.has(approval.id)) return;
      deciding.set(approval.id, { action });
      renderApprovals();
      feedback();
      try {
        await api('approval', { commitmentId: approval.id, action });
        const pending = deciding.get(approval.id);
        if (pending) pending.timer = setTimeout(() => {
          deciding.delete(approval.id);
          renderApprovals();
          feedback('尚未收到审批结果，请查看当前状态。');
        }, 12000);
      } catch {
        deciding.delete(approval.id);
        renderApprovals();
        feedback('审批决定发送失败，请重试。', true);
      }
    }
    function renderApprovals() {
      approvals.hidden = !state.pendingApprovals.length;
      for (const [id, pending] of deciding) {
        if (!state.pendingApprovals.some(item => item.id === id)) {
          clearTimeout(pending.timer);
          deciding.delete(id);
        }
      }
      const rows = state.pendingApprovals.map(approval => {
        const node = element('div', 'approval');
        node.dataset.approvalId = approval.id;
        node.tabIndex = -1;
        node.append(element('strong', '', approval.title));
        if (approval.summary) node.append(element('pre', '', approval.summary));
        const actions = element('div', 'approval-actions');
        const pending = deciding.get(approval.id);
        for (const [action, label] of [['reject', '拒绝'], ['approve', '批准执行']]) {
          const control = button('action' + (action === 'approve' ? ' accent-action' : ''), label, () => decide(approval, action));
          control.disabled = !connected() || !!pending;
          if (pending?.action === action) {
            control.prepend(element('span', 'spinner'));
            control.setAttribute('aria-busy', 'true');
          }
          actions.append(control);
        }
        node.append(actions);
        return node;
      });
      approvals.replaceChildren(...rows);
    }

    function inlineMarkdown(node, text) {
      const tokens = /\[([^\]\n]+)\]\(([^\s)]+)\)|(\x60)([^\x60\n]+)\x60|\*\*([^*\n]+)\*\*|\*([^*\n]+)\*|(https?:\/\/[^\s<>()[\]]+)/giu;
      let end = 0;
      for (const match of text.matchAll(tokens)) {
        node.append(text.slice(end, match.index));
        const [whole, label, destination, , code, bold, italic, bare] = match;
        if (destination || bare) {
          const link = destination || bare.replace(/[.,!?;:]+$/u, '');
          const url = httpUrl(link);
          if (url) {
            const anchor = element('a', '', label || link);
            anchor.href = url;
            anchor.target = '_blank';
            anchor.rel = 'noopener noreferrer';
            anchor.addEventListener('click', event => { event.preventDefault(); openUrl(url); });
            node.append(anchor, bare && link !== bare ? bare.slice(link.length) : '');
          } else node.append(whole);
        } else if (code !== undefined) node.append(element('code', '', code));
        else if (bold !== undefined) node.append(element('strong', '', bold));
        else node.append(element('em', '', italic));
        end = match.index + whole.length;
      }
      node.append(text.slice(end));
    }
    function codeBlock(language, text) {
      const block = element('div', 'code-block');
      const bar = element('div', 'code-bar');
      let timer;
      const copy = button('action', '复制', async () => {
        clearTimeout(timer);
        try {
          await navigator.clipboard.writeText(text);
          copy.textContent = '已复制';
        } catch {
          copy.textContent = '复制失败';
        }
        timer = setTimeout(() => { copy.textContent = '复制'; }, 1800);
      });
      copy.setAttribute('aria-live', 'polite');
      bar.append(element('span', '', language || '代码'), copy);
      const pre = element('pre');
      pre.append(element('code', '', text));
      block.append(bar, pre);
      return block;
    }
    function markdown(text) {
      const fragment = document.createDocumentFragment();
      const lines = text.split(/\r?\n/);
      const heading = /^(#{1,3})\s+(.+)$/u;
      const fence = /^ {0,3}(\x60{3,}|~{3,})[ \t]*([\w.+#-]*)[^\n]*$/u;
      const rule = /^\s*(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/u;
      const quote = /^\s*>\s?(.*)$/u;
      const bullet = /^\s*(?:([-+*])|(\d{1,9})[.)])\s+(.+)$/u;
      let line = 0;
      while (line < lines.length) {
        const current = lines[line++];
        if (!current.trim()) continue;
        const code = fence.exec(current);
        const title = heading.exec(current);
        const item = bullet.exec(current);
        if (code) {
          const content = [];
          while (line < lines.length) {
            const next = lines[line++];
            if (next.trim().startsWith(code[1]) && next.trim().split('').every(mark => mark === code[1][0])) break;
            content.push(next);
          }
          fragment.append(codeBlock(code[2], content.join('\n')));
        } else if (title) {
          const node = element('h' + title[1].length);
          inlineMarkdown(node, title[2]);
          fragment.append(node);
        } else if (rule.test(current)) {
          fragment.append(element('hr'));
        } else if (quote.test(current)) {
          const node = element('blockquote');
          const content = [quote.exec(current)[1]];
          while (line < lines.length && quote.test(lines[line])) content.push(quote.exec(lines[line++])[1]);
          inlineMarkdown(node, content.join('\n'));
          fragment.append(node);
        } else if (item) {
          const ordered = item[2] !== undefined;
          const list = element(ordered ? 'ol' : 'ul');
          if (ordered) list.start = Number(item[2]);
          let next = item;
          do {
            const row = element('li');
            inlineMarkdown(row, next[3]);
            list.append(row);
            next = bullet.exec(lines[line] || '');
            if (!next || (next[2] !== undefined) !== ordered || rule.test(lines[line])) break;
            line++;
          } while (next);
          fragment.append(list);
        } else {
          const content = [current];
          while (line < lines.length && lines[line].trim() && ![heading, fence, rule, quote, bullet].some(re => re.test(lines[line]))) {
            content.push(lines[line++]);
          }
          const node = element('p');
          inlineMarkdown(node, content.join('\n'));
          fragment.append(node);
        }
      }
      return fragment;
    }
    function toolSteps(message) {
      const details = element('details', 'tool-steps');
      const summary = element('summary');
      const steps = message.toolSteps;
      const running = message.streaming && steps.find(step => step.phase === 'start');
      const finished = steps.filter(step => step.phase === 'completed').length;
      const labels = { start: '执行中', completed: '完成', failed: '失败', awaiting_approval: '待批准' };
      const marks = { start: '•', completed: '✓', failed: '×', awaiting_approval: '!' };
      if (running) {
        const spinner = element('span', 'spinner');
        spinner.setAttribute('aria-hidden', 'true');
        summary.append(spinner, '正在' + (running.summary || '处理工具请求') + '…');
      } else if (finished === steps.length) {
        summary.textContent = '✓ 已执行 ' + finished + ' 项工具';
      } else {
        summary.textContent = steps.length + ' 项工具 · ' + finished + ' 项完成';
      }
      const list = element('ul');
      for (const step of steps) {
        const row = element('li');
        const indicator = element('span', 'step-state', marks[step.phase]);
        indicator.dataset.phase = step.phase;
        indicator.setAttribute('aria-label', labels[step.phase]);
        row.append(indicator, element('span', '', step.summary || step.toolName));
        list.append(row);
      }
      details.open = expandedTools.has(message.id);
      details.addEventListener('toggle', () => {
        if (!details.isConnected) return;
        if (details.open) expandedTools.add(message.id);
        else expandedTools.delete(message.id);
      });
      details.append(summary, list);
      return details;
    }
    function updateMessage(view, message) {
      view.row.dataset.role = message.role;
      const meta = element('div', 'meta');
      meta.append(element('strong', '', message.author));
      if (message.status === 'failed' || message.status === 'awaiting_approval') {
        meta.append(element('span', '', statusLabels[message.status]));
      }
      const body = element('div', 'message-text');
      const focused = view.row.contains(document.activeElement) && document.activeElement.tagName === 'SUMMARY';
      view.row.replaceChildren(meta);
      if (message.toolSteps?.length) {
        const tools = toolSteps(message);
        view.row.append(tools);
        if (focused) tools.firstElementChild.focus({ preventScroll: true });
      }
      view.row.append(body);
      view.body = body;
      if (message.attachments?.length) {
        const list = element('div', 'attachments');
        for (const attachment of message.attachments) {
          const label = attachment.name || (attachment.kind === 'image' ? '图片' : '文件');
          const preview = element('div', 'attachment');
          if (/^\/api\/attachment\/[a-f0-9-]{36}\/[0-3]$/u.test(attachment.previewUrl || '')) {
            const image = element('img');
            image.alt = label;
            image.loading = 'lazy';
            image.addEventListener('error', () => { image.replaceWith(element('span', 'ellipsis', label)); }, { once: true });
            image.src = attachment.previewUrl;
            preview.append(image);
          } else preview.append(element('span', 'ellipsis', label));
          list.append(preview);
        }
        view.row.append(list);
      }
      const receivedDelta = streamedReplies.delete(message.id);
      const reveal = reveals.get(message.id) || (message.streaming || receivedDelta ? { visible: '' } : undefined);
      if (reveal && message.role === 'assistant') {
        reveal.message = message;
        if (reduceMotion.matches || !message.text.startsWith(reveal.visible)) reveal.visible = message.text;
        if (message.streaming || reveal.visible !== message.text) {
          reveals.set(message.id, reveal);
          const text = element('div', 'stream-text', reveal.visible);
          text.setAttribute('aria-live', 'off');
          reveal.text = text;
          reveal.body = body;
          body.append(text);
          scheduleReveal();
          return;
        }
      }
      reveals.delete(message.id);
      renderMessageText(body, message);
    }
    function renderMessageText(body, message) {
      if (message.role === 'assistant') body.replaceChildren(markdown(message.text));
      else body.textContent = message.text;
      body.hidden = !message.text;
    }
    function atBottom() { return feed.scrollHeight - feed.scrollTop - feed.clientHeight < 35; }
    function scheduleReveal() {
      if (!revealRequest && Array.from(reveals.values()).some(reveal => reveal.visible !== reveal.message.text)) {
        revealRequest = requestAnimationFrame(advanceReveal);
      }
    }
    function advanceReveal() {
      revealRequest = 0;
      const follow = atBottom();
      for (const [id, reveal] of reveals) {
        const text = reveal.message.text;
        const remaining = text.length - reveal.visible.length;
        if (remaining > 0) {
          let end = reduceMotion.matches ? text.length : reveal.visible.length + Math.max(2, Math.ceil(remaining / 10));
          if (/[\uD800-\uDBFF]/u.test(text[end - 1] || '')) end++;
          reveal.visible = text.slice(0, end);
          reveal.text.textContent = reveal.visible;
        }
        if (reveal.visible === text && !reveal.message.streaming) {
          renderMessageText(reveal.body, reveal.message);
          reveals.delete(id);
        }
      }
      if (follow) feed.scrollTop = feed.scrollHeight;
      scheduleReveal();
    }
    function updateFeedEvent(row, item, kind) {
      row.dataset.severity = item.severity || 'info';
      row.replaceChildren(element('strong', '', item.title));
      const text = kind === 'task' ? item.summary : item.message;
      if (text && text !== item.title) row.append(element('p', '', text));
      if (kind === 'task') {
        row.append(element('div', 'meta', [statusLabels[item.status], item.targetDeviceId].filter(Boolean).join(' · ')));
      }
      if (kind === 'bubble' && (item.commitmentId || item.sessionId && item.sessionId !== state.activeSessionId)) {
        row.append(button('action', item.commitmentId ? '查看审批' : '打开会话', () => window.__shilohOpenBubbleContext(item)));
      }
    }
    function scheduleFeed() {
      if (!frameRequest) frameRequest = requestAnimationFrame(renderFeed);
    }
    function renderFeed() {
      frameRequest = 0;
      const follow = atBottom() || feed.firstChild === empty;
      const timeline = state.messages.map(item => ({ key: 'message:' + item.id, kind: 'message', item, ts: item.ts }));
      const assistantTexts = state.messages.filter(message => message.role === 'assistant' && !!message.text)
        .map(message => message.text);
      const shown = new Set(assistantTexts);
      for (const item of state.recentTasks) {
        timeline.push({ key: 'task:' + item.taskId, kind: 'task', item, ts: item.updatedAt });
        if (item.summary) shown.add(item.summary);
      }
      for (const item of state.bubbles) {
        if (item.category === 'reply' && (item.sessionId && item.sessionId !== state.activeSessionId ||
            assistantTexts.some(text => text.startsWith(item.message) || item.message.startsWith(text)))) continue;
        timeline.push({ key: 'bubble:' + item.bubbleId, kind: 'bubble', item, ts: item.ts });
        shown.add(item.message);
      }
      for (const item of state.notifications) {
        if (shown.has(item.message) || !item.message) continue;
        timeline.push({ key: 'notification:' + item.notificationId, kind: 'notification', item, ts: item.ts });
      }
      timeline.sort((a, b) => a.ts - b.ts);
      const current = new Set(timeline.map(entry => entry.key));
      for (const [key, view] of feedRows) {
        if (!current.has(key)) {
          view.row.remove();
          feedRows.delete(key);
          if (view.data?.role) {
            reveals.delete(view.data.id);
            expandedTools.delete(view.data.id);
          }
        }
      }
      if (!timeline.length) {
        if (!empty.isConnected) feed.append(empty);
        streamedReplies.clear();
        return;
      }
      empty.remove();
      let next = feed.firstChild;
      for (const { key, kind, item } of timeline) {
        let view = feedRows.get(key);
        if (!view) {
          view = { row: element('article', kind === 'message' ? 'message' : 'event') };
          feedRows.set(key, view);
        }
        if (view.data !== item || kind === 'bubble' && view.sessionId !== state.activeSessionId) {
          if (kind === 'message') updateMessage(view, item);
          else updateFeedEvent(view.row, item, kind);
          view.data = item;
          view.sessionId = state.activeSessionId;
        }
        if (view.row !== next) feed.insertBefore(view.row, next);
        next = view.row.nextSibling;
      }
      streamedReplies.clear();
      if (follow) feed.scrollTop = feed.scrollHeight;
    }
    function receiveMessage(message) {
      if (message.streaming && message.text) streamedReplies.add(message.id);
      const index = state.messages.findIndex(item => item.id === message.id);
      if (index === -1) {
        const reply = message.role === 'user' ? state.messages.findIndex(item => item.id === 'reply:' + message.id) : -1;
        state.messages.splice(reply === -1 ? state.messages.length : reply, 0, message);
        state.messages = state.messages.slice(-80);
      } else state.messages[index] = message;
      scheduleFeed();
    }

    function targetAvailable() {
      return !targetId || state.devices.some(device => device.online && device.deviceId === targetId);
    }
    function renderComposer() {
      const hasFiles = Array.from(drafts.values()).some(draft => draft.attachment);
      const blockedTask = !!targetId && hasFiles;
      const device = state.devices.find(item => item.deviceId === targetId);
      targetText.textContent = targetId ? '派发至 ' + (device?.name || targetId) : '直接对话 · ' + state.personaName;
      target.title = targetText.textContent;
      target.disabled = sending;
      identity.disabled = !connected() || !!pendingSession;
      command.readOnly = sending;
      draftHint.textContent = blockedTask ? '附件可随直接对话发送。' : !targetAvailable() ? '所选设备离线。' : '';
      draftHint.hidden = !draftHint.textContent;
      send.disabled = !connected() || sending || !!pendingSession || !!capturing.size || blockedTask || !targetAvailable() ||
        (!command.value.trim() && !drafts.size);
      const capturingScreen = capturing.has('screen');
      const screenHint = !state.allowScreenCapture ? '截屏未启用' : targetId ? '请切换到直接对话以附带截屏' : '';
      screenChip.disabled = sending || capturingScreen || !!screenHint;
      screenChip.title = screenHint || '隐身截屏';
      regionChip.disabled = !webview || screenChip.disabled;
      regionChip.title = webview ? screenHint || '框选截图' : '框选截图仅在桌面窗口可用';
      windowChip.disabled = sending || capturing.has('window');
      clipboardChip.disabled = sending || capturing.has('clipboard');
      analyzeResources.disabled = !resourceSnapshot || !connected() || sending || !!pendingSession || !!capturing.size;
      for (const remove of previews.querySelectorAll('button')) remove.disabled = sending;
    }
    function renderDrafts() {
      previews.hidden = !drafts.size;
      previews.replaceChildren();
      for (const [key, draft] of drafts) {
        const node = element('div', 'attachment');
        if (draft.image) {
          const image = element('img');
          image.alt = draft.label;
          image.src = draft.image;
          node.append(image);
        }
        const remove = iconButton('close', '移除' + draft.label, () => {
          drafts.delete(key);
          renderDrafts();
          renderComposer();
        });
        remove.disabled = sending;
        node.append(element('span', 'ellipsis', draft.label), remove);
        previews.append(node);
      }
    }
    function putDraft(key, draft) {
      const attachments = Array.from(drafts).filter(([id, item]) => id !== key && item.attachment).map(([, item]) => item.attachment);
      if (draft.attachment && (attachments.length >= maxAttachments ||
          attachments.reduce((size, item) => size + item.base64.length, draft.attachment.base64.length) > maxAttachmentBase64)) {
        throw new Error('attachment_limit');
      }
      drafts.set(key, draft);
      renderDrafts();
    }
    function attachmentName(name, fallback) {
      const clean = typeof name === 'string' ? name.replace(/[\p{Cc}\p{Cf}<>:"/\\|?*]/gu, '_').trim().slice(0, 240) : '';
      return clean && clean !== '.' && clean !== '..' ? clean : fallback;
    }
    async function prepareImage({ mime, width, height, base64, label }, name) {
      const needsRaster = !Object.hasOwn(imageExtensions, mime);
      if (needsRaster && !['image/avif', 'image/bmp', 'image/x-icon', 'image/tiff'].includes(mime) ||
          typeof base64 !== 'string' || base64.length > 48 * 1024 * 1024 || base64.length % 4 !== 0 ||
          !/^[A-Za-z0-9+/]+={0,2}$/u.test(base64)) throw new Error('invalid_image');
      let image = 'data:' + mime + ';base64,' + base64;
      const originalMime = mime;
      const imageBytes = base64.length / 4 * 3 - (base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0);
      if (needsRaster || imageBytes > 4 * 1024 * 1024) {
        const source = element('img');
        source.src = image;
        await source.decode();
        const scale = Math.min(1, 1800 / Math.max(source.naturalWidth, source.naturalHeight));
        const canvas = element('canvas');
        canvas.width = Math.max(1, Math.round(source.naturalWidth * scale));
        canvas.height = Math.max(1, Math.round(source.naturalHeight * scale));
        const context = canvas.getContext('2d', { alpha: false });
        context.fillStyle = '#fff';
        context.fillRect(0, 0, canvas.width, canvas.height);
        context.drawImage(source, 0, 0, canvas.width, canvas.height);
        mime = 'image/jpeg';
        image = canvas.toDataURL(mime, .84);
        base64 = image.slice(image.indexOf(',') + 1);
        if (!base64) throw new Error('invalid_image');
      }
      const fallback = (name ? '图片.' : '截屏.') + imageExtensions[mime];
      const originalName = attachmentName(name, fallback);
      const fileName = originalMime === mime ? originalName : originalName.replace(/\.[^.]+$/u, '') + '.jpg';
      const dimensions = Number.isSafeInteger(width) && width > 0 && Number.isSafeInteger(height) && height > 0;
      const nameLabel = attachmentName(label, name ? originalName : '截屏');
      return {
        label: dimensions ? nameLabel + ' · ' + width + ' × ' + height : nameLabel,
        image, attachment: { kind: 'image', name: fileName, mime, base64 },
      };
    }
    function readFileBase64(file) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.addEventListener('load', () => resolve(reader.result.slice(reader.result.indexOf(',') + 1)));
        reader.addEventListener('error', () => reject(reader.error));
        reader.addEventListener('abort', () => reject(new Error('read_cancelled')));
        reader.readAsDataURL(file);
      });
    }
    function imageMime(file) {
      const extension = file.name.split('.').pop().toLowerCase();
      const names = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };
      return file.type.startsWith('image/') ? file.type : Object.hasOwn(names, extension) ? names[extension] : undefined;
    }
    function attachmentError(error) {
      feedback(error.message === 'attachment_limit' ? '每条消息最多 4 个附件，合计大小已达到上限。' :
        '无法读取附件，请使用图片或不超过 256 KB 的文本文件。', true);
    }
    async function attachFiles(files) {
      if (sending || capturing.has('files') || !files.length) return false;
      capturing.add('files');
      feedback();
      renderComposer();
      let attached = 0;
      try {
        for (const file of files) {
          const mime = imageMime(file);
          const key = crypto.randomUUID();
          if (mime && file.size > 0 && file.size <= 32 * 1024 * 1024) {
            putDraft(key, await prepareImage({ mime, base64: await readFileBase64(file) }, file.name));
            attached++;
          } else if (file.size > 0 && file.size <= 256 * 1024 &&
              (file.type.startsWith('text/') || /\.(?:ts|tsx|js|jsx|mjs|cjs|cs|py|go|rs|java|c|cpp|h|hpp|vue|svelte|css|scss|html|xml|sql|sh|ps1|bat|toml|ini|env\.example|yaml|yml|json|md|txt|log|csv|diff|patch)$/iu.test(file.name))) {
            const name = attachmentName(file.name, '文本.txt');
            const text = await file.text();
            if (text.includes('\0')) throw new Error('invalid_file');
            putDraft(key, { label: name, attachment: { kind: 'file', name, mime: 'text/plain', base64: await readFileBase64(file) } });
            attached++;
          } else throw new Error('invalid_file');
        }
        return attached > 0;
      } catch (error) {
        attachmentError(error);
        return false;
      } finally {
        capturing.delete('files');
        renderComposer();
      }
    }
    async function captureContext(context) {
      if (capturing.has(context) || sending) return;
      capturing.add(context);
      renderComposer();
      feedback();
      try {
        const result = await api('context/' + context, {});
        const text = context === 'clipboard' ? result.text : [result.window.appName, result.window.title].filter(Boolean).join(' · ');
        if (!text.trim()) {
          feedback(contextLabels[context] + '没有可附带的文字。');
          return;
        }
        const preview = text.replace(/\s+/gu, ' ');
        putDraft(context, { label: contextLabels[context] + ' · ' + preview.slice(0, 44) + (preview.length > 44 ? '…' : ''),
          note: contextLabels[context] + '\n' + text });
      } catch {
        feedback('无法读取' + contextLabels[context] + '。', true);
      } finally {
        capturing.delete(context);
        renderComposer();
      }
    }
    function finishCapture() {
      clearTimeout(captureTimer);
      capturing.delete('screen');
      renderComposer();
    }
    async function requestScreen(mode) {
      if (!state.allowScreenCapture || targetId || sending || capturing.has('screen') || mode === 'region' && !webview) return;
      capturing.add('screen');
      renderComposer();
      feedback();
      if (sendToHost({ type: 'request_screen_capture', mode })) {
        captureTimer = setTimeout(() => {
          finishCapture();
          feedback('截屏请求已超时。', true);
        }, 60000);
        return;
      }
      try {
        await window.__shilohAttachCapture(await api('context/screen', {}));
      } catch {
        finishCapture();
        feedback('无法读取截屏。', true);
      }
    }

    function resourceLine(label, value) {
      const node = element('div', 'resource-line');
      node.append(element('span', 'ellipsis', label), element('span', '', value));
      return node;
    }
    function usageBar(label, percent) {
      const progress = element('progress');
      progress.max = 100;
      progress.value = Math.max(0, Math.min(100, percent));
      progress.setAttribute('aria-label', label);
      return progress;
    }
    function gigabytes(value) {
      return Number(value.toFixed(1)).toString();
    }
    function renderResources() {
      resourceBody.replaceChildren();
      if (resourceLoading) {
        resourceBody.append(element('p', '', '正在读取本机资源…'));
        return;
      }
      if (!resourceSnapshot) {
        resourceBody.append(element('p', 'feedback', '无法读取本机资源。'));
        return;
      }
      const { system, topProcesses, disks } = resourceSnapshot;
      const total = system?.memoryTotalBytes;
      const free = system?.memoryFreeBytes;
      if (Number.isFinite(total) && total > 0 && Number.isFinite(free)) {
        const used = Math.max(0, Math.min(total, total - free));
        const percent = Math.round(used / total * 100);
        const ram = element('div');
        ram.append(resourceLine('内存', gigabytes(used / 1073741824) + ' / ' + gigabytes(total / 1073741824) + ' GB · ' + percent + '%'),
          usageBar('内存用量', percent));
        resourceBody.append(ram);
      }
      const processes = topProcesses.slice(0, 5).filter(item => Number.isFinite(item.memoryMb));
      if (processes.length) {
        const top = element('div');
        for (const process of processes) {
          const size = process.memoryMb >= 1024 ? gigabytes(process.memoryMb / 1024) + ' GB' : Math.round(process.memoryMb) + ' MB';
          top.append(resourceLine(process.name, size));
        }
        resourceBody.append(top);
      }
      if (disks.length) {
        const grid = element('div', 'disk-grid');
        for (const disk of disks) {
          if (!Number.isFinite(disk.usedPercent)) continue;
          const drive = element('div');
          drive.append(resourceLine(disk.name, Math.round(disk.usedPercent) + '%'), usageBar(disk.name + ' 磁盘用量', disk.usedPercent));
          grid.append(drive);
        }
        if (grid.childElementCount) resourceBody.append(grid);
      }
      if (!resourceBody.childElementCount) resourceBody.append(element('p', 'feedback', '当前没有可用的本机资源数据。'));
    }
    async function toggleResources(open) {
      resourceCard.hidden = !open;
      resourcesChip.setAttribute('aria-expanded', String(open));
      if (!open) {
        if (resourceCard.contains(document.activeElement)) resourcesChip.focus();
        return;
      }
      if (resourceLoading) return;
      resourceLoading = true;
      resourceSnapshot = undefined;
      renderResources();
      renderComposer();
      try {
        const snapshot = await api('quick/resources');
        if (snapshot.system || snapshot.topProcesses.length || snapshot.disks.length) resourceSnapshot = snapshot;
      } catch {}
      finally {
        resourceLoading = false;
        renderResources();
        renderComposer();
      }
    }
    function sendResources() {
      if (!resourceSnapshot || analyzeResources.disabled) return;
      const { system, topProcesses, disks, capturedAt } = resourceSnapshot;
      const data = {
        capturedAt,
        memoryTotalBytes: system?.memoryTotalBytes, memoryFreeBytes: system?.memoryFreeBytes,
        topProcesses: topProcesses.slice(0, 8).map(({ name, pid, memoryMb }) => ({ name, pid, memoryMb })),
        disks: disks.map(({ name, totalGb, usedPercent }) => ({ name, totalGb, usedPercent })),
      };
      void sendPrompt({ prompt: '请分析这份本机资源快照，说明主要的内存占用和磁盘压力。', contextNote: JSON.stringify(data) }, false);
    }
    async function sendPrompt(body, clearDraft) {
      sending = true;
      feedback();
      renderComposer();
      let sent = false;
      try {
        await api('prompt', body);
        sent = true;
        if (clearDraft) {
          command.value = '';
          command.style.height = '';
          drafts.clear();
          renderDrafts();
        }
        feed.scrollTop = feed.scrollHeight;
      } catch (error) {
        feedback(error.message === 'node_offline' ? '设备离线，消息未发送。' :
          ['invalid_request', 'payload_too_large'].includes(error.message) ? '内容超出发送限制，请缩短文字或移除附件。' : '发送失败，请重试。', true);
      } finally {
        sending = false;
        renderComposer();
        if (clearDraft || sent) window.__shilohFocusInput();
      }
    }

    function toggleSkins() {
      const open = skinLayer.hidden;
      closeMenu();
      skinLayer.hidden = !open;
      layout.inert = open;
      if (open) {
        skinClose.focus();
        void loadSkins();
      } else {
        skinRequest++;
        skinToggle.focus();
      }
    }
    function skinFeedback(text, error = false) {
      skinStatus.textContent = text;
      skinStatus.hidden = !text;
      skinStatus.dataset.error = String(error);
    }
    async function loadSkins() {
      const request = ++skinRequest;
      const persona = avatarSlug(state.personaId);
      skinPersona.textContent = state.personaName;
      if (skinPerson !== persona) skinSlots.replaceChildren();
      skinPerson = persona;
      try {
        const { moods: custom } = await api('avatars?persona=' + encodeURIComponent(persona));
        if (request !== skinRequest) return;
        renderSkins(persona, custom);
      } catch {
        if (request === skinRequest) skinFeedback('无法读取立绘设置。', true);
      }
    }
    function renderSkins(persona, custom) {
      const focused = skinSlots.contains(document.activeElement) ? document.activeElement.dataset.skinControl : '';
      skinSlots.replaceChildren();
      for (const mood of avatarMoodKeys) {
        const labels = moods[mood];
        const slot = element('div', 'skin-slot');
        const preview = element('span', 'avatar');
        paintAvatar(preview, mood, custom[mood] ? avatarUrl(persona, mood) : undefined);
        const picker = element('input');
        picker.type = 'file';
        picker.accept = 'image/png,image/gif,image/webp,.png,.gif,.webp';
        picker.hidden = true;
        picker.addEventListener('change', () => {
          if (picker.files[0]) void changeSkin(persona, mood, picker.files[0]);
          picker.value = '';
        });
        const choose = button('pill', undefined, () => picker.click());
        choose.dataset.skinControl = 'upload-' + mood;
        choose.title = '上传 ' + labels[1] + ' 立绘';
        choose.setAttribute('aria-label', choose.title);
        const label = element('span', 'skin-label', labels[1]);
        label.append(element('small', '', mood));
        choose.append(preview, label);
        const reset = button('action', '恢复默认', () => changeSkin(persona, mood));
        reset.dataset.skinControl = 'reset-' + mood;
        reset.setAttribute('aria-label', '恢复' + labels[1] + '默认立绘');
        reset.disabled = !custom[mood];
        slot.append(choose, picker, reset);
        slot.addEventListener('dragover', event => {
          if (!event.dataTransfer.types.includes('Files')) return;
          event.preventDefault();
          slot.dataset.drop = 'true';
        });
        slot.addEventListener('dragleave', event => {
          if (!slot.contains(event.relatedTarget)) delete slot.dataset.drop;
        });
        slot.addEventListener('drop', event => {
          event.preventDefault();
          event.stopPropagation();
          delete slot.dataset.drop;
          if (event.dataTransfer.files[0]) void changeSkin(persona, mood, event.dataTransfer.files[0]);
        });
        skinSlots.append(slot);
      }
      if (focused) {
        (Array.from(skinSlots.querySelectorAll('button:not(:disabled)')).find(item => item.dataset.skinControl === focused) || skinClose).focus();
      }
    }
    async function changeSkin(personaId, mood, file) {
      if (skinBusy) return;
      if (file && (file.size > maxAvatarBytes || !file.size)) {
        skinFeedback('请选择 2 MiB 以内的 PNG、GIF 或 WebP 图片。', true);
        return;
      }
      skinBusy = true;
      skinSlots.setAttribute('aria-busy', 'true');
      skinFeedback(file ? '正在保存立绘…' : '正在恢复默认…');
      try {
        const change = file ? { base64: await readFileBase64(file) } : { remove: true };
        const result = await api('avatar', { personaId, mood, ...change });
        state.avatarVersion = Math.max(result.avatarVersion, state.avatarVersion);
        renderHeader();
        skinFeedback(file ? '立绘已保存。' : '已恢复默认立绘。');
        if (!skinLayer.hidden) await loadSkins();
      } catch {
        skinFeedback('无法保存立绘，请检查文件格式或大小。', true);
      } finally {
        skinBusy = false;
        skinSlots.removeAttribute('aria-busy');
      }
    }
    function focusBubbleContext() {
      if (!bubbleContext || bubbleContext.sessionId && bubbleContext.sessionId !== state.activeSessionId) return;
      const { commitmentId } = bubbleContext;
      bubbleContext = undefined;
      window.__shilohFocusInput();
      if (commitmentId) {
        const approval = Array.from(approvals.children).find(row => row.dataset.approvalId === commitmentId);
        if (approval) {
          approval.scrollIntoView({ block: 'nearest' });
          approval.focus({ preventScroll: true });
        } else feedback('这项审批已处理或暂不可用。');
      }
    }

    function showBubbleContext() {
      if (!bubbleContext || !streamReady || pendingSession) return;
      if (bubbleContext.sessionId && bubbleContext.sessionId !== state.activeSessionId) {
        if (connected()) void changeSession({ sessionId: bubbleContext.sessionId });
      } else focusBubbleContext();
    }
    window.__shilohFocusInput = () => {
      if (panel.dataset.collapsed === 'true') setCollapsed(false);
      if (!skinLayer.hidden) skinClose.focus({ preventScroll: true });
      else command.focus({ preventScroll: true });
    };
    window.__shilohAttachCapture = async capture => {
      clearTimeout(captureTimer);
      if (!state.allowScreenCapture || sending) {
        finishCapture();
        return;
      }
      capturing.add('screen');
      renderComposer();
      try {
        putDraft('screen', await prepareImage(capture));
        feedback();
      } catch (error) {
        if (error.message === 'attachment_limit') attachmentError(error);
        else feedback('无法附带截屏。', true);
      } finally {
        finishCapture();
        window.__shilohFocusInput();
      }
    };
    window.__shilohCaptureCancelled = () => {
      finishCapture();
      window.__shilohFocusInput();
    };
    function autosizeCommand() {
      command.style.height = 'auto';
      const height = command.scrollHeight;
      if (height > 0) command.style.height = Math.min(180, Math.max(46, height)) + 'px';
    }
    function sanitizeInline(value, limit) {
      return typeof value === 'string' ? value.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, limit) : '';
    }
    function formatDropSize(bytes) {
      if (!Number.isFinite(bytes) || bytes <= 0) return '';
      if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
      if (bytes >= 1024) return Math.max(1, Math.round(bytes / 1024)) + ' KB';
      return Math.round(bytes) + ' B';
    }
    function decodeDropFile(item) {
      if (typeof item.base64 !== 'string' || !item.base64 || typeof item.mime !== 'string') return;
      const mime = sanitizeInline(item.mime, 128).toLowerCase();
      if (!/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/u.test(mime)) return;
      try {
        const binary = atob(item.base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        const fallback = item.kind === 'image' ? 'image.png' : 'file.txt';
        return new File([bytes], attachmentName(item.name, fallback), { type: mime });
      } catch {
        return;
      }
    }
    window.__shilohHandleDrop = payload => {
      const items = Array.isArray(payload?.items) ? payload.items : [];
      if (!items.length) return;
      if (!skinLayer.hidden) toggleSkins();
      closeMenu();
      const files = [];
      const lines = [];
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        if (item.kind === 'image' || item.kind === 'text_file') {
          const file = decodeDropFile(item);
          if (file) {
            files.push(file);
            continue;
          }
          if (item.kind === 'text_file' && typeof item.text === 'string' && item.text.trim()) {
            const label = attachmentName(item.name, '文件');
            lines.push('[文件: ' + label + ']\n' + item.text);
          }
        } else if ((item.kind === 'url' || item.kind === 'text') && typeof item.text === 'string' && item.text.trim()) {
          lines.push(item.text.trim());
        } else if (item.kind === 'file_ref') {
          const target = sanitizeInline(item.path, 512) || attachmentName(item.name, '');
          if (target) {
            const size = formatDropSize(item.sizeBytes);
            lines.push('[文件引用: ' + target + (size ? ' (' + size + ')' : '') + ']');
          }
        }
      }
      if (!files.length && !lines.length) return;
      const source = payload?.sourceWindow;
      const appName = source && typeof source === 'object' ? sanitizeInline(source.appName, 80) : '';
      const winTitle = source && typeof source === 'object' ? sanitizeInline(source.title, 80) : '';
      if (appName && !command.value.trim() && lines.length) {
        lines.unshift('[来自 ' + appName + (winTitle ? ' · ' + winTitle : '') + ']');
      }
      if (lines.length) {
        const added = lines.join('\n\n');
        const current = command.value;
        const next = current.trim() ? current.trimEnd() + '\n\n' + added : added;
        command.value = next.slice(0, command.maxLength || 16000);
        autosizeCommand();
        command.dispatchEvent(new Event('input', { bubbles: true }));
      }
      const hint = '已接住拖入内容，按回车发送';
      if (files.length) {
        void attachFiles(files).then(() => {
          if (announce.dataset.error !== 'true') feedback(hint);
        });
      } else {
        feedback(hint);
      }
      window.__shilohFocusInput();
    };
    window.__shilohOpenBubbleContext = ({ sessionId, commitmentId } = {}) => {
      bubbleContext = {
        sessionId: typeof sessionId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(sessionId) ? sessionId : undefined,
        commitmentId: typeof commitmentId === 'string' && commitmentId.length <= 128 ? commitmentId : undefined,
      };
      if (!skinLayer.hidden) toggleSkins();
      closeMenu();
      window.__shilohFocusInput();
      showBubbleContext();
    };

    function isComposing(event) { return composing || event.isComposing || event.keyCode === 229; }
    command.addEventListener('compositionstart', () => { composing = true; });
    command.addEventListener('compositionend', () => { composing = false; renderComposer(); });
    command.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.shiftKey && !isComposing(event)) {
        event.preventDefault();
        form.requestSubmit();
      }
    });
    command.addEventListener('input', renderComposer);
    document.addEventListener('pointerdown', event => {
      if (activeMenu && !activeMenu.trigger.contains(event.target) && !activeMenu.menu.contains(event.target)) closeMenu();
    });
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && !isComposing(event)) {
        event.preventDefault();
        if (activeMenu) closeMenu(true);
        else if (!skinLayer.hidden) toggleSkins();
        else hideCompanion();
      }
      if (event.key === 'Tab' && !skinLayer.hidden) {
        const controls = skins.querySelectorAll('button:not(:disabled)');
        const first = controls[0];
        const last = controls[controls.length - 1];
        if (event.shiftKey && document.activeElement === first || !event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          (event.shiftKey ? last : first)?.focus();
        }
      }
    });
    document.addEventListener('paste', event => {
      if (!skinLayer.hidden || panel.dataset.collapsed === 'true') return;
      const images = Array.from(event.clipboardData?.items || [])
        .filter(item => item.kind === 'file' && item.type.startsWith('image/')).map(item => item.getAsFile()).filter(Boolean);
      if (images.length) {
        event.preventDefault();
        void attachFiles(images);
      }
    });
    panel.addEventListener('dragover', event => {
      if (!event.dataTransfer.types.includes('Files')) return;
      event.preventDefault();
      if (skinLayer.hidden) panel.dataset.drop = 'true';
    });
    panel.addEventListener('dragleave', event => {
      if (!panel.contains(event.relatedTarget)) delete panel.dataset.drop;
    });
    panel.addEventListener('drop', event => {
      if (!event.dataTransfer.files.length) return;
      event.preventDefault();
      delete panel.dataset.drop;
      if (skinLayer.hidden) void attachFiles(Array.from(event.dataTransfer.files));
    });
    form.addEventListener('submit', event => {
      event.preventDefault();
      if (send.disabled || composing) return;
      const attachments = Array.from(drafts.values(), draft => draft.attachment).filter(Boolean);
      const contextNote = Array.from(drafts.values(), draft => draft.note).filter(Boolean).join('\n\n');
      const prompt = command.value.trim() || (attachments.length ? '' : '请查看附带的上下文');
      void sendPrompt({ prompt, targetDeviceId: targetId || undefined, attachments, contextNote }, true);
    });
    try {
      const saved = localStorage.getItem('shiloh-companion-theme');
      if (saved === 'dark' || saved === 'light') document.documentElement.dataset.theme = saved;
    } catch {}

    function renderState() {
      renderHeader();
      renderApprovals();
      renderComposer();
      scheduleFeed();
      if (!skinLayer.hidden && avatarSlug(state.personaId) !== skinPerson) void loadSkins();
      showBubbleContext();
    }
    renderState();
    if (webview) window.__shilohFocusInput();
    const events = new EventSource('/api/events');
    events.addEventListener('state', event => {
      const snapshot = JSON.parse(event.data);
      const oldVersion = state.avatarVersion;
      state = snapshot;
      state.avatarVersion = Math.max(state.avatarVersion, oldVersion);
      streamReady = true;
      renderState();
    });
    events.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      receiveMessage(message);
      if (message.status === 'failed' && message.id.startsWith('reply:')) sessionResponse(message.id.slice(6), true);
    });
    for (const type of ['stream_delta', 'tool_event']) {
      events.addEventListener(type, event => { receiveMessage(JSON.parse(event.data).message); });
    }
    events.addEventListener('history', event => {
      const { sessionId, personaId, personaName, messages, requestId } = JSON.parse(event.data);
      Object.assign(state, { activeSessionId: sessionId, personaId, personaName, messages });
      sessionResponse(requestId);
      renderState();
    });
    events.addEventListener('mood', event => {
      state.mood = JSON.parse(event.data);
      state.personaId = state.mood.personaId;
      state.personaName = state.mood.personaName;
      renderHeader();
      renderComposer();
      if (!skinLayer.hidden && avatarSlug(state.personaId) !== skinPerson) void loadSkins();
    });
    events.addEventListener('bubble', event => {
      state.bubbles = [...state.bubbles, JSON.parse(event.data)].slice(-20);
      scheduleFeed();
    });
    events.addEventListener('notify', event => {
      state.notifications = [...state.notifications, JSON.parse(event.data)].slice(-20);
      scheduleFeed();
    });
    events.addEventListener('task_progress', event => {
      const task = JSON.parse(event.data);
      state.recentTasks = [task, ...state.recentTasks.filter(item => item.taskId !== task.taskId)].slice(0, 40);
      scheduleFeed();
    });
    events.addEventListener('avatar_updated', event => {
      const { avatarVersion } = JSON.parse(event.data);
      state.avatarVersion = Math.max(state.avatarVersion, avatarVersion);
      renderHeader();
      if (!skinLayer.hidden && !skinBusy) void loadSkins();
    });
    events.onerror = () => {
      streamReady = false;
      closeMenu();
      renderState();
    };
  });
`

const digest = (text: string) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`

export const pcCompanionContentSecurityPolicy = [
  "default-src 'none'", `script-src ${digest(script)}`, `style-src ${digest(style)}`, "img-src 'self' data:",
  "connect-src 'self'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
].join('; ')

export const pcCompanionHtml = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64' fill='none'%3E%3Cdefs%3E%3CradialGradient id='b' cx='32%25' cy='24%25' r='88%25'%3E%3Cstop offset='0%25' stop-color='%231E3368'/%3E%3Cstop offset='55%25' stop-color='%230B1328'/%3E%3Cstop offset='100%25' stop-color='%23050914'/%3E%3C/radialGradient%3E%3ClinearGradient id='s' x1='20' y1='12' x2='46' y2='52' gradientUnits='userSpaceOnUse'%3E%3Cstop offset='0%25' stop-color='%23FFFFFF'/%3E%3Cstop offset='48%25' stop-color='%23FDF4DC'/%3E%3Cstop offset='100%25' stop-color='%23F2BD62'/%3E%3C/linearGradient%3E%3ClinearGradient id='o' x1='32' y1='22' x2='32' y2='42' gradientUnits='userSpaceOnUse'%3E%3Cstop offset='0%25' stop-color='%2387A4DB' stop-opacity='0.42'/%3E%3Cstop offset='58%25' stop-color='%23DCE8FF' stop-opacity='0.92'/%3E%3Cstop offset='100%25' stop-color='%23F8D282'/%3E%3C/linearGradient%3E%3CclipPath id='k'%3E%3Crect width='64' height='32'/%3E%3C/clipPath%3E%3CclipPath id='f'%3E%3Crect y='32' width='64' height='32'/%3E%3C/clipPath%3E%3C/defs%3E%3Crect width='64' height='64' rx='14' fill='url(%23b)'/%3E%3Cg transform='rotate(-26 32 32)'%3E%3Cellipse cx='32' cy='32' rx='24.5' ry='9.5' stroke='url(%23o)' stroke-width='2.6' clip-path='url(%23k)'/%3E%3C/g%3E%3Cpath d='M32 10C32 25.5 36.5 32 50 32C36.5 32 32 38.5 32 54C32 38.5 27.5 32 14 32C27.5 32 32 25.5 32 10Z' fill='url(%23s)'/%3E%3Cg transform='rotate(-26 32 32)'%3E%3Cellipse cx='32' cy='32' rx='24.5' ry='9.5' stroke='url(%23o)' stroke-width='2.6' clip-path='url(%23f)'/%3E%3Ccircle cx='53.6' cy='36.6' r='3.4' fill='%23FAD48B'/%3E%3Ccircle cx='9.8' cy='35.8' r='2.3' fill='%23D2E4FF'/%3E%3C/g%3E%3C/svg%3E">
  <title>Hespera桌面伴侣</title>
  <script>${script}</script>
  <style>${style}</style>
</head>
<body></body>
</html>
`
