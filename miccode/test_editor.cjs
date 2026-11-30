/* Real browser regression test. Run the MiCCode server on port 8765 first.
 * Uses the installed Edge and Node 22+; no npm dependencies or browser profile data.
 */
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { mkdtempSync, rmSync, mkdirSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createServer } = require('node:net');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url), pending = new Map();
    let id = 0;
    ws.addEventListener('open', () => resolve({ ws, call(method, params = {}) {
      return new Promise((ok, bad) => {
        const next = ++id;
        pending.set(next, { ok, bad });
        ws.send(JSON.stringify({ id: next, method, params }));
      });
    }}));
    ws.addEventListener('error', reject);
    ws.addEventListener('message', event => {
      const message = JSON.parse(event.data.toString());
      const promise = pending.get(message.id);
      if (!promise) return;
      pending.delete(message.id);
      message.error ? promise.bad(Error(message.error.message)) : promise.ok(message.result);
    });
  });
}

(async () => {
  const port = await new Promise((resolve, reject) => {
    const listener = createServer();
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', () => {
      const port = listener.address().port;
      listener.close(() => resolve(port));
    });
  });
  const debuggerRoot = 'http://127.0.0.1:' + port;
  const profile = mkdtempSync(join(tmpdir(), 'miccode-regression-'));
  const browser = spawn(process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', [
    '--headless=new', '--disable-gpu', '--disable-extensions', '--disable-sync',
    '--no-first-run', '--no-default-browser-check', '--window-size=1280,800',
    '--user-data-dir=' + profile, '--remote-debugging-port=' + port, '--remote-allow-origins=*',
    'about:blank'
  ], { windowsHide: true, stdio: 'ignore' });
  let connection, context, target;
  try {
    let version;
    for (let i = 0; i < 80; i++) {
      try { version = await (await fetch(debuggerRoot + '/json/version')).json(); break; }
      catch { await sleep(100); }
    }
    assert(version, 'isolated Edge must start');
    connection = await connect(version.webSocketDebuggerUrl);
    context = (await connection.call('Target.createBrowserContext', { disposeOnDetach: true })).browserContextId;
    target = (await connection.call('Target.createTarget', { url: 'http://127.0.0.1:8765/', browserContextId: context })).targetId;
    const targets = await (await fetch(debuggerRoot + '/json/list')).json();
    const page = await connect(targets.find(item => item.id === target).webSocketDebuggerUrl);
    await page.call('Runtime.enable');
    await page.call('Page.enable');
    const errors = [];
    page.ws.addEventListener('message', event => {
      const message = JSON.parse(event.data.toString());
      if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.text);
    });
    const evaluate = async expression => {
      const response = await page.call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (response.exceptionDetails) throw Error(JSON.stringify(response.exceptionDetails));
      return response.result.value;
    };
    const key = async (name, code, value, modifiers = 0) => {
      const event = { key: name, code, windowsVirtualKeyCode: value, modifiers };
      await page.call('Input.dispatchKeyEvent', { type: 'keyDown', ...event });
      await page.call('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
    };
    assert.equal(await evaluate("new Promise(resolve => { let n = 0; const t = setInterval(() => { if (ready && UNITY_TYPE_SET.size) { clearInterval(t); resolve('ready'); } else if (++n > 60) { clearInterval(t); resolve('timeout'); } }, 100); })"), 'ready');
    const info = await evaluate("({ mode: MODE, version: APP_VERSION, methods: SYM['PlayerPrefs.SetInt'].map(x => x.s), size: MEMBERS.PlayerPrefs.size })");
    assert.equal(info.mode, 'csharp', 'C# starter must not accidentally enable Unity');
    assert.equal(info.version, '2.11');
    assert(info.methods.some(value => value.includes('int value')));
    assert(info.size >= 10);
    for (const source of [
      'class P { static void Main() { System.Console.WriteLine(42); } }',
      'using System; class P { void T() { System.Random r = new System.Random(); r.Next(); } }',
      'class P { void T() { System.Diagnostics.Debug.WriteLine(42); } }',
      'class P { void T() { global::System . Diagnostics . Debug.WriteLine(42); } }',
      'class P { System.Numerics.Vector3 position; }'
    ]) {
      const result = await evaluate("MODE = 'csharp'; modeExplicitlySelected = false; cm.setValue(" + JSON.stringify(source) + "); ({ mode: MODE, unity: containsUnityCode(cm.getValue()) })");
      assert.deepEqual(result, { mode: 'csharp', unity: false }, 'qualified BCL names must remain runnable C#: ' + source);
    }
    for (const source of [
      'class P : MonoBehaviour {}',
      'global::UnityEngine.Debug.Log(42);',
      'UnityEngine.Rendering.VirtualTexturing.System.Update();',
      'System.Console.WriteLine(42); PlayerPrefs.Save();'
    ]) {
      assert(await evaluate('containsUnityCode(' + JSON.stringify(source) + ')'), 'Unity names must still enable Unity APIs: ' + source);
    }
    await evaluate("cm.setValue(''); MODE = 'csharp'; modeExplicitlySelected = false; cm.focus()");
    await page.call('Input.insertText', { text: 'Play' });
    await sleep(180);
    assert(await evaluate("Array.from(document.querySelectorAll('.CodeMirror-hint')).some(x => x.textContent === 'PlayerPrefs')"), 'short Unity prefixes must be visible in automatic mode');
    await key('Tab', 'Tab', 9);
    assert.equal(await evaluate('MODE'), 'unity', 'accepting a Unity type enables its API');
    assert((await evaluate('cm.getValue()')).includes('using UnityEngine;'));
    assert((await evaluate('cm.getValue()')).includes('PlayerPrefs'));
    await evaluate("cm.setValue(''); MODE = 'csharp'; modeExplicitlySelected = false; cm.focus()");
    await page.call('Input.insertText', { text: 'PlayerPrefs.' });
    await sleep(180);
    const auto = await evaluate("({ mode: MODE, active: !!cm.state.completionActive, items: Array.from(document.querySelectorAll('.CodeMirror-hint')).map(x => x.textContent) })");
    assert.equal(auto.mode, 'unity');
    assert(auto.active, 'real typing must open completion popup');
    for (const member of ['GetInt', 'SetInt', 'GetFloat', 'SetFloat', 'GetString', 'SetString', 'HasKey', 'DeleteKey', 'DeleteAll', 'Save']) {
      assert(auto.items.some(item => item.startsWith(member)), 'missing PlayerPrefs.' + member);
    }
    await key('Escape', 'Escape', 27);
    const csharp = await evaluate("MODE = 'csharp'; cm.setValue('Console.'); cm.setCursor(0, 8); ({ mode: MODE, list: csharpHint(cm).list.map(x => x.text) })");
    assert.equal(csharp.mode, 'csharp');
    assert(csharp.list.includes('WriteLine'));
    const inference = await evaluate("MODE = 'csharp'; cm.setValue('Random R = new Random();\\nR.'); cm.setCursor(1, 2); csharpHint(cm).list.map(x => x.text)");
    assert(inference.includes('Next'), 'System.Random aliases work on variables');
    assert(!inference.includes('Range'), 'Unity Random must not shadow System.Random variables');
    const inherited = await evaluate("MODE = 'unity'; cm.setValue('class P : MonoBehaviour { void Test() { this.'); cm.setCursor(0, cm.getLine(0).length); csharpHint(cm).list.map(x => x.text)");
    for (const member of ['GetComponent', 'transform', 'gameObject', 'StartCoroutine']) assert(inherited.includes(member), 'missing inherited ' + member);
    const array = await evaluate("cm.setValue('int[] Scores = new int[2];\\nScores.'); cm.setCursor(1, 7); csharpHint(cm).list.map(x => x.text)");
    assert(array.includes('Length'), 'array and uppercase variable declarations are inferred');
    const generic = await evaluate("cm.setValue('Dictionary<string, List<int>> Items;\\nItems.'); cm.setCursor(1, 6); csharpHint(cm).list.map(x => x.text)");
    assert(generic.includes('Add'), 'nested generic declarations are inferred');
    for (const type of ['GUI', 'Terrain', 'Cloth', 'VisualEffect', 'XRSettings', 'UnityWebRequestTexture', 'WheelCollider', 'ScreenCapture']) {
      const result = await evaluate("MODE = 'csharp'; modeExplicitlySelected = false; cm.setValue(" + JSON.stringify(type + '.') + "); cm.setCursor(0, " + (type.length + 1) + "); ({ mode: MODE, count: csharpHint(cm)?.list.length })");
      assert.equal(result.mode, 'unity', 'automatic mode must include ' + type);
      assert(result.count > 0, type + ' APIs must be visible');
    }
    await evaluate("MODE = 'csharp'; modeExplicitlySelected = true; cm.setValue('PlayerPrefs.'); cm.setCursor(0, 12)");
    assert.equal(await evaluate('csharpHint(cm)'), null, 'explicit C# mode remains respected');
    await evaluate("modeExplicitlySelected = false; MODE = 'csharp'; cm.setValue('// PlayerPrefs.SetInt'); cm.setCursor(0, 21)");
    assert.equal(await evaluate('csharpHint(cm)'), null, 'no completion inside comments');
    await evaluate("cm.setValue('foo foo'); cm.focus()");
    await key('f', 'KeyF', 70, 2);
    assert.equal(await evaluate('document.activeElement.id'), 'findInput');
    await evaluate("findInput.value = 'foo'; findInput.dispatchEvent(new Event('input', { bubbles: true }))");
    await key('Enter', 'Enter', 13);
    assert.equal(await evaluate("cm.indexFromPos(cm.getCursor('from'))"), 0);
    await key('Enter', 'Enter', 13);
    assert.equal(await evaluate("cm.indexFromPos(cm.getCursor('from'))"), 4);
    await key('Enter', 'Enter', 13);
    assert.equal(await evaluate("cm.indexFromPos(cm.getCursor('from'))"), 0);
    await key('Escape', 'Escape', 27);
    await key('h', 'KeyH', 72, 2);
    assert.equal(await evaluate('document.activeElement.id'), 'findInput');
    await evaluate("findInput.value = 'foo'; findInput.dispatchEvent(new Event('input', { bubbles: true })); replaceInput.value = 'bar'; replaceAll.click()");
    assert.equal(await evaluate('cm.getValue()'), 'bar bar');
    await evaluate("cm.setValue('a+b a+b'); findInput.value = 'a+b'; findInput.dispatchEvent(new Event('input')); replaceInput.value = '$1'; replaceAll.click()");
    assert.equal(await evaluate('cm.getValue()'), '$1 $1', 'search and replacement are literal, including regex metacharacters');
    const replacementStart = Date.now();
    await evaluate("cm.setValue(Array(2002).join('a ')); findInput.value = 'a'; findInput.dispatchEvent(new Event('input')); replaceInput.value = 'b'; replaceAll.click()");
    const replacementMs = Date.now() - replacementStart;
    assert(replacementMs < 10000, 'bulk replacement must not stall editing');
    assert.equal(await evaluate("(cm.getValue().match(/b/g) || []).length"), 2001, 'replace-all processes matches beyond the highlight cap');
    await key('Escape', 'Escape', 27);
    await evaluate("cm.setValue('int score = 1;'); cm.setCursor(0, 0); cm.focus()");
    await key('/', 'Slash', 191, 2);
    assert.equal(await evaluate('cm.getValue()'), '// int score = 1;');
    await key('/', 'Slash', 191, 2);
    assert.equal(await evaluate('cm.getValue()'), 'int score = 1;');
    await key('F6', 'F6', 117);
    assert.equal(await evaluate('document.activeElement.id'), 'fileBtn');
    await key('o', 'KeyO', 79, 2);
    assert.equal(await evaluate('document.activeElement.id'), 'fileClose');
    await key('Tab', 'Tab', 9, 8);
    assert.equal(await evaluate('document.activeElement.id'), 'fileClearAll', 'Shift+Tab wraps inside the dialog');
    await key('Tab', 'Tab', 9);
    assert.equal(await evaluate('document.activeElement.id'), 'fileClose', 'Tab wraps inside the dialog');
    await key('Escape', 'Escape', 27);
    assert.equal(await evaluate('document.activeElement.id'), 'fileBtn', 'Escape restores keyboard focus');
    await evaluate("MODE = 'csharp'; modeExplicitlySelected = false; cm.setValue('class Program { static void Main() { System.Console.WriteLine(6 * 7); } }'); cm.focus()");
    await key('Enter', 'Enter', 13, 2);
    assert.equal(await evaluate("new Promise(resolve => { let n = 0; const timer = setInterval(() => { if (output.textContent.includes('42')) { clearInterval(timer); resolve('42'); } else if (++n > 100) { clearInterval(timer); resolve(output.textContent); } }, 100); })"), '42', 'Ctrl+Enter compiles and runs C# through the local server');
    await evaluate("closeFindBar(); cm.setValue('one two three four'); cm.focus()");
    const divider = await evaluate("(() => { const r = editorDivider.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, direction: editorDivider.getAttribute('aria-orientation') }; })()");
    assert.equal(divider.direction, 'vertical');
    await page.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: divider.x, y: divider.y });
    await page.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: divider.x, y: divider.y, button: 'left', buttons: 1, clickCount: 1 });
    await page.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 590, y: divider.y, button: 'left', buttons: 1 });
    await page.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 590, y: divider.y, button: 'left', buttons: 0, clickCount: 1 });
    const mouseRatio = Number(await evaluate("editorDivider.getAttribute('aria-valuenow')"));
    assert.notEqual(mouseRatio, 70);
    await evaluate('editorDivider.focus()');
    await key('ArrowRight', 'ArrowRight', 39);
    assert(Number(await evaluate("editorDivider.getAttribute('aria-valuenow')")) > mouseRatio);
    await evaluate("MODE = 'unity'; cm.setValue('class Example { void Save() { PlayerPrefs.SetInt(\"score\", 2); } }')");
    const point = await evaluate("(() => { const p = cm.charCoords({ line: 0, ch: 44 }, 'window'); return { x: p.left, y: p.top + 7 }; })()");
    await page.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
    await sleep(240);
    assert.equal(await evaluate('tip.style.display'), 'block');
    if (process.env.MICCODE_SCREENSHOT_DIR) {
      mkdirSync(process.env.MICCODE_SCREENSHOT_DIR, { recursive: true });
      await evaluate('hideTip()');
      const screenshot = await page.call('Page.captureScreenshot', { format: 'png' });
      writeFileSync(join(process.env.MICCODE_SCREENSHOT_DIR, 'desktop.png'), Buffer.from(screenshot.data, 'base64'));
    }
    await page.call('Emulation.setDeviceMetricsOverride', { width: 480, height: 900, deviceScaleFactor: 1, mobile: true });
    await sleep(200);
    assert.equal(await evaluate("editorDivider.getAttribute('aria-orientation')"), 'horizontal');
    if (process.env.MICCODE_SCREENSHOT_DIR) {
      const screenshot = await page.call('Page.captureScreenshot', { format: 'png' });
      writeFileSync(join(process.env.MICCODE_SCREENSHOT_DIR, 'narrow.png'), Buffer.from(screenshot.data, 'base64'));
    }
    await page.call('Emulation.clearDeviceMetricsOverride', {});
    await sleep(200);
    assert.equal(await evaluate("window.matchMedia('(min-width: 900px)').matches"), true);
    assert(await evaluate("Math.abs(outputWrap.getBoundingClientRect().height - document.querySelector('main').getBoundingClientRect().height) < 2"), 'output fills desktop height after a narrow-to-wide resize');
    assert.deepEqual(errors, []);
    console.log('PASS: PlayerPrefs short-prefix/Tab/using/popup, 10 PlayerPrefs APIs, 8 module families, qualified BCL/Unity detection, C# aliases, inherited/array/nested-generic completion, manual-mode/comments, literal/2001-match replace-all (' + replacementMs + 'ms), search, Ctrl+/, F6, modal keyboard/focus, Ctrl+Enter System.Console compile/run=42, mouse/keyboard split, hover, responsive height, zero browser errors.');
  } finally {
    if (connection) {
      if (target) try { await connection.call('Target.closeTarget', { targetId: target }); } catch {}
      if (context) try { await connection.call('Target.disposeBrowserContext', { browserContextId: context }); } catch {}
      try { await connection.call('Browser.close'); } catch {}
    }
    browser.kill();
    await sleep(300);
    try { rmSync(profile, { recursive: true, force: true }); } catch {}
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
