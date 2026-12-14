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
async function eventually(description, check) {
  for (let attempt = 0; attempt < 80; attempt++) {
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
try {
  await message('Page.addScriptToEvaluateOnNewDocument', { source: `if (location.origin === ${JSON.stringify(origin)}) {
    const id = 'terminal-upgrade-qa';
    localStorage.setItem('flownote_auth_user',JSON.stringify({id,username:'qa',nickname:'Synthetic',email:'qa@example.invalid',role:'USER'}));
    localStorage.setItem('flownote.device-mode:' + id,'device');
  }` });
  await message('Page.navigate', { url: origin + '/canvas' });
  await eventually('Updated stage app shell not detected', () => evaluate("document.documentElement.dataset.androidApp === 'true'"));
  await tap('button', '탭 추가');
  await tap('dialog[open] button', '원격 터미널');
  await eventually('The workspace terminal tab did not open', () => evaluate("location.pathname === '/canvas/tools/terminal'"));
  await tap('a', 'PC 연결 열기');
  await eventually('The user gesture did not open the native terminal', async () => resumed().includes('kr.flownote.remote.RemoteTerminalActivity'));
  execFileSync('adb', ['shell', 'input', 'keyevent', '4']);
  await eventually('Native back did not return to the app', async () => resumed().includes('com.flownote.mobile.MainActivity'));
  assert.equal(await evaluate('location.pathname'), '/canvas/tools/terminal');
  console.log('PASS Android WebView tap opened the native terminal and Back returned to the workspace terminal tab.');
} finally {
  socket.close();
}
