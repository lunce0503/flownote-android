import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const origin = 'https://flownote-react-staging.vercel.app';
const port = process.env.FOT_WEBVIEW_PORT;
assert.match(port, /^\d+$/);
const findTarget = async () => {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`);
  const targets = await response.json();
  return targets.find(target => target.type === 'page' && target.url.startsWith(origin));
};
async function eventually(description, check, attempts = 80) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const value = await check().catch(() => undefined);
    if (value) return value;
    await delay(500);
  }
  throw new Error(description);
}
const target = await eventually('The signed staging WebView did not open the staging origin', findTarget);
const socket = new WebSocket(target.webSocketDebuggerUrl);
const replies = new Map();
let sequence = 0;
socket.addEventListener('message', event => {
  const message = JSON.parse(event.data);
  const pending = replies.get(message.id);
  if (!pending) return;
  replies.delete(message.id);
  if (message.error) pending.reject(new Error(message.error.message));
  else pending.resolve(message.result);
});
await new Promise((resolve, reject) => {
  socket.addEventListener('open', resolve, { once: true });
  socket.addEventListener('error', reject, { once: true });
});
function message(method, params = {}) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      replies.delete(id);
      reject(new Error(`WebView did not respond to ${method}`));
    }, 10000);
    replies.set(id, {
      resolve: result => { clearTimeout(timer); resolve(result); },
      reject: error => { clearTimeout(timer); reject(error); },
    });
    socket.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const { result, exceptionDetails } = await message('Runtime.evaluate', { expression, returnByValue: true });
  if (exceptionDetails) throw new Error(exceptionDetails.text);
  return result.value;
}
async function tap(selector, label) {
  const expression = `(() => {
    for (const item of document.querySelectorAll(${JSON.stringify(selector)})) {
      const name = item.getAttribute('aria-label') || item.textContent.trim();
      const box = item.getBoundingClientRect();
      if (name === ${JSON.stringify(label)} && box.width > 0 && box.height > 0) {
        return {x:box.x + box.width/2,y:box.y + box.height/2};
      }
    }
  })()`;
  const point = await eventually(`Control unavailable: ${label}`, () => evaluate(expression));
  await message('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
  await message('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}
function resumed() {
  return execFileSync('adb', ['shell', 'dumpsys', 'activity', 'activities'], { encoding: 'utf8' })
    .split('\n').filter(line => /topResumedActivity|mResumedActivity/.test(line)).join('\n');
}
async function tapNative(label) {
  execFileSync('adb', ['shell', 'uiautomator', 'dump', '/sdcard/terminal-workspace-ui.xml'], { timeout: 12000 });
  const xml = execFileSync('adb', ['shell', 'cat', '/sdcard/terminal-workspace-ui.xml'], { encoding: 'utf8', timeout: 5000 });
  const node = [...xml.matchAll(/<node\b[^>]*>/g)].map(match => match[0])
    .find(value => value.includes(`content-desc="${label}"`));
  const bounds = node?.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/);
  if (!bounds) return false;
  const [left, top, right, bottom] = bounds.slice(1).map(Number);
  execFileSync('adb', ['shell', 'input', 'tap', String(Math.round((left + right) / 2)), String(Math.round((top + bottom) / 2))]);
  return true;
}

try {
  await eventually('The staging WebView document did not load', () => evaluate(`location.origin === ${JSON.stringify(origin)} && document.readyState !== 'loading'`));
  await evaluate(`(() => {
    const id = 'terminal-upgrade-qa';
    localStorage.setItem('flownote_auth_user',JSON.stringify({id,username:'qa',nickname:'Synthetic',email:'qa@example.invalid',role:'USER'}));
    localStorage.setItem('flownote.device-mode:' + id,'device');
    setTimeout(() => location.assign('/canvas'), 0);
    return true;
  })()`);
  await eventually('Updated app did not render the device workspace', () => evaluate(
    "location.pathname === '/canvas' && document.documentElement.dataset.androidApp === 'true' && Boolean(document.querySelector('.workspace-tab-bar'))"
  ));
  await tap('button', '탭 추가');
  await tap('dialog[open] button', '원격 터미널');
  await eventually('The workspace terminal tab did not open', () => evaluate("location.pathname === '/canvas/tools/terminal'"));
  await tap('a', 'PC 연결 열기');
  await eventually('The user gesture did not open the native terminal', async () => resumed().includes('kr.flownote.remote.RemoteTerminalActivity'));
  console.log('PASS trusted WebView touch opened the native terminal activity.');
  await eventually('The initial PC editor did not show its computer list control', () => tapNative('컴퓨터 목록'), 12);
  await eventually('The computer list did not show its terminal close control', () => tapNative('원격 터미널 닫기'), 12);
  await eventually('The native Close control did not return to the app', async () =>
    /com\.flownote\.mobile\.staging\/(?:com\.flownote\.mobile\.)?\.?(?:MainActivity)\b/.test(resumed()));

  assert.equal(await evaluate('location.pathname'), '/canvas/tools/terminal');
  console.log('PASS Android WebView tap opened the native terminal and its Close control returned to the workspace terminal tab.');
} catch (error) {
  const diagnostics = await evaluate(`({
    path: location.pathname,
    title: document.title,
    android: document.documentElement.dataset.androidApp,
    workspace: Boolean(document.querySelector('.workspace-tab-bar')),
    headings: [...document.querySelectorAll('h1')].map(node => node.textContent),
    links: [...document.querySelectorAll('nav a')].map(node => node.getAttribute('href')),
    hasDeviceProfile: localStorage.getItem('flownote.device-mode:terminal-upgrade-qa') === 'device'
  })`).catch(() => ({}));
  console.error('Staging WebView state:', diagnostics, resumed());
  throw error;
} finally {
  socket.close();
}
