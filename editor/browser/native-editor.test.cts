const assert = require('node:assert/strict');
const {readFile} = require('node:fs/promises');
const path = require('node:path');
const {after, before, test} = require('node:test');

// Optional standalone browser contract suite. Point GOSX_PLAYWRIGHT_MODULE at
// an existing Playwright installation; this module needs no npm dependencies.
const modulePath = process.env.GOSX_PLAYWRIGHT_MODULE;
let browser, script, intelligenceScript, collabScript, editorStylesheet;
const readAsset = async name => {
  try {
    return await readFile(path.join(__dirname, '../assets', name + '.js'), 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return readFile(path.join(__dirname, '../assets', name + '.ts'), 'utf8');
  }
};
before(async () => {
  if (!modulePath) return;
  const {chromium} = require(modulePath);
  browser = await chromium.launch({
    executablePath: process.env.GOSX_BROWSER_EXECUTABLE || undefined,
    headless: true,
  });
  script = await readAsset('native-editor');
  intelligenceScript = await readAsset('code-intelligence');
  collabScript = await readAsset('collaborative-editor');
  editorStylesheet = await readFile(path.join(__dirname, '../assets/editor.css'), 'utf8');
});
after(async () => { await browser?.close(); });

const escape = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
async function mount(t, source, options = {}) {
  const context = await browser.newContext({viewport: {width: 900, height: 700}});
  t.after(() => context.close());
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.setContent(`<!doctype html><style>
    .editor-source-shell { position: relative; width: 600px; height: 300px; }
    textarea, .editor-highlight-layer { position: absolute; inset: 0; width: 600px; height: 300px; margin: 0; border: 0; box-sizing: border-box; padding: 8px; font: 16px/24px monospace; white-space: pre-wrap; overflow-wrap: break-word; overflow: auto; }
    textarea { z-index: 1; }
    .editor-line-numbers { height: 300px; overflow: hidden; box-sizing: border-box; padding: 8px 0; }
    .editor-line-numbers span { display: block; height: 24px; }
  </style><main class="editor-page-native"><form data-editor-native="true"
    data-editor-surface="${options.surface || 'code'}" data-code-tab-width="${options.width || 2}"
    ${options.unsaved ? 'data-code-unsaved' : ''}
    ${options.tabs ? '' : 'data-code-insert-spaces'} data-code-highlight-source="external" ${options.formAttrs || ''}>
    <div class="editor-source-shell"><div id="editor-line-numbers" class="editor-line-numbers"></div>
    <pre class="editor-highlight-layer"><code id="editor-highlight-content"><span class="syntax-initial">${escape(source)}</span></code></pre>
    <textarea id="editor-content" name="content">${escape(source)}</textarea></div>
    <div><span id="editor-save-status"></span></div>
    <button type="button" data-code-command="goto">Go to line</button>
    <div data-code-goto-panel hidden><input data-code-goto="query" aria-label="Line and column">
      <button type="button" data-code-goto="go">Go</button><button type="button" data-code-goto="close">Close go to line</button>
      <span data-code-goto="status" aria-live="polite"></span>
    </div>
    <div class="editor-code-find" hidden><input data-code-find="query"><input data-code-find="replacement">
      <span class="editor-code-find-status"></span>
      <button type="button" data-code-find-action="replace">Replace</button>
      <button type="button" data-code-find-action="close">Close</button>
    </div>
    ${options.extraHTML || ''}
  </form></main>`);
  await page.evaluate(platform => Object.defineProperty(navigator, 'platform', {configurable: true, value: platform}), options.platform || 'Linux x86_64');
  await page.addScriptTag({content: script});
  await page.waitForFunction(() => document.querySelector('form').dataset.undoDepth === '0');
  const textarea = page.locator('#editor-content');
  await textarea.focus();
  return {page, textarea};
}

async function select(textarea, start, end = start, direction = 'forward') {
  await textarea.evaluate((node, value) => node.setSelectionRange(...value), [start, end, direction]);
}
async function snapshot(textarea) {
  return textarea.evaluate(node => ({value: node.value, start: node.selectionStart, end: node.selectionEnd, direction: node.selectionDirection}));
}
async function caretVisible(textarea, clipSelector) {
  return textarea.evaluate((node, clipSelector) => {
    const walker = document.createTreeWalker(document.querySelector('#editor-highlight-content'), NodeFilter.SHOW_TEXT);
    let offset = node.selectionStart, text;
    while ((text = walker.nextNode())) {
      if (offset >= text.length) { offset -= text.length; continue; }
      const range = document.createRange();
      range.setStart(text, offset); range.setEnd(text, offset + 1);
      const rect = range.getBoundingClientRect(), bounds = node.getBoundingClientRect();
      const clip = clipSelector ? document.querySelector(clipSelector).getBoundingClientRect() : bounds;
      const view = {top: Math.max(bounds.top, clip.top, 0), bottom: Math.min(bounds.bottom, clip.bottom, innerHeight),
        left: Math.max(bounds.left, clip.left, 0), right: Math.min(bounds.right, clip.right, innerWidth)};
      return rect.top >= view.top && rect.bottom <= view.bottom && rect.left >= view.left && rect.right <= view.right;
    }
    return false;
  }, clipSelector);
}
const browserTest = (name, run) => test(name, {skip: !modulePath && 'Set GOSX_PLAYWRIGHT_MODULE to run browser contracts'}, run);

// Wait through both render and measurement, including one observer delivery.
const settleRows = page => page.evaluate(async () => {
  for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame);
});

browserTest('line numbers keep existing rows and measure only the edit in a large buffer', async t => {
  const source = Array.from({length: 1200}, (_, i) => 'line ' + i).join('\n');
  const {page, textarea} = await mount(t, source);
  await settleRows(page);
  const count = await textarea.evaluate(node => {
    const gutter = node.parentElement.querySelector('.editor-line-numbers');
    let rows = 0;
    const observer = new MutationObserver(records => {
      for (const r of records) {
        if (r.target.closest?.('.editor-highlight-layer')) continue;
        for (const n of r.addedNodes) if (n.nodeType === 1) rows++;
      }
    });
    observer.observe(node.parentElement, {childList: true, subtree: true});
    window.rowChanges = () => { const result = rows; rows = 0; return result; };
    return gutter.children.length;
  });
  assert.equal(count, 1200);
  await select(textarea, source.indexOf('line 600') + 6);
  await page.keyboard.type('X');
  await settleRows(page);
  const changed = await page.evaluate(() => window.rowChanges());
  assert.ok(changed < 8, 'one character added ' + changed + ' elements');
  await page.keyboard.press('Enter');
  await settleRows(page);
  assert.equal(await page.locator('#editor-line-numbers span').last().textContent(), '1201');
  const inserted = await page.evaluate(() => window.rowChanges());
  assert.ok(inserted < 8, 'splitting a line added ' + inserted + ' elements');
  await page.keyboard.press('Backspace');
  await settleRows(page);
  assert.equal(await page.locator('#editor-line-numbers span').last().textContent(), '1200');
  assert.ok(await page.evaluate(() => window.rowChanges()) < 8);
});

browserTest('line numbers follow a panel resize, soft wraps, and a hidden editor becoming visible', async t => {
  const {page, textarea} = await mount(t, 'a'.repeat(50) + '\n\nthree');
  await settleRows(page);
  const rows = () => page.locator('#editor-line-numbers span').allTextContents();
  assert.deepEqual(await rows(), ['1', '2', '3']);
  await textarea.evaluate(node => { node.style.width = '222px'; });
  await settleRows(page);
  assert.deepEqual(await rows(), ['1', '.', '.', '2', '3']);
  await textarea.evaluate(node => {
    node.parentElement.style.display = 'none';
    node.value += '\n' + 'x'.repeat(50);
    node.dispatchEvent(new Event('gosx:remote-input', {bubbles: true}));
  });
  await settleRows(page);
  await textarea.evaluate(node => { node.parentElement.style.display = ''; });
  await settleRows(page);
  assert.deepEqual(await rows(), ['1', '.', '.', '2', '3', '4', '.', '.']);
  await textarea.evaluate(node => { node.style.width = '600px'; });
  await settleRows(page);
  assert.deepEqual(await rows(), ['1', '2', '3', '4']);
});

browserTest('clicks after a wrapped edit use the new blank line before the next frame', async t => {
  const {page, textarea} = await mount(t, 'a\n\nlast');
  await settleRows(page);
  const selection = await textarea.evaluate(node => {
    node.value = 'a'.repeat(90) + '\n\nlast';
    node.dispatchEvent(new Event('input', {bubbles: true}));
    const rect = node.getBoundingClientRect();
    node.dispatchEvent(new MouseEvent('mousedown', {clientX: rect.left + 64,
      clientY: rect.top + 8 + 2 * 24 + 12, bubbles: true, cancelable: true}));
    return [node.selectionStart, node.selectionEnd];
  });
  assert.deepEqual(selection, [91, 91]);
});

browserTest('Code preserves source whitespace and updates stale external highlights before analysis', async t => {
  const source = '// café 🎵\n  \n';
  const {page, textarea} = await mount(t, source);
  assert.equal(await textarea.inputValue(), source);
  assert.equal(await page.locator('.syntax-initial').count(), 1, 'mount discarded matching semantic spans');
  await select(textarea, source.length);
  await page.keyboard.type('note');
  const value = await textarea.inputValue();
  assert.equal(value, source + 'note');
  await page.waitForFunction(() => document.querySelector('#editor-highlight-content').textContent === document.querySelector('#editor-content').value + '\n');
  assert.equal(await page.locator('.syntax-initial').count(), 0, 'stale semantic spans remained over new text');
  await page.locator('form').evaluate(form => form.dispatchEvent(new CustomEvent('gosx:highlight-spans', {detail: [{startUTF16: 0, endUTF16: 2, capture: 'comment'}]})));
  await page.keyboard.press('ArrowLeft');
  assert.equal(await page.locator('.syntax-comment').textContent(), '//', 'matching fresh semantic spans were lost');
});

browserTest('a hidden external layer leaves native text visible without rewriting the document', async t => {
  const source = '// 🎧 notes\n'.repeat(1400);
  const {page, textarea} = await mount(t, source);
  await textarea.evaluate(node => node.classList.add('editor-source'));
  await page.addStyleTag({content: editorStylesheet});
  await settleRows(page);
  const overlay = page.locator('.editor-highlight-layer');
  const ink = () => textarea.evaluate(node => {
    const style = getComputedStyle(node);
    return [style.color, style.webkitTextFillColor];
  });
  const clear = ['rgba(0, 0, 0, 0)', 'rgba(0, 0, 0, 0)'];
  assert.deepEqual(await ink(), clear);
  await overlay.evaluate(node => { node.hidden = true; });
  await select(textarea, source.length);
  await page.keyboard.type('draft');
  await settleRows(page);
  assert.equal(await textarea.inputValue(), source + 'draft');
  assert.equal(await overlay.isVisible(), false);
  for (const color of await ink()) assert.notEqual(color, clear[0], 'the pending edit is invisible');
  assert.equal(await overlay.locator('.syntax-initial').count(), 1, 'the hidden provider was overwritten');
  await overlay.evaluate(node => {
    node.closest('form').dispatchEvent(new CustomEvent('gosx:highlight-spans', {detail: [{startUTF16: 0, endUTF16: 2, capture: 'comment'}]}));
    node.hidden = false;
  });
  assert.equal(await overlay.locator('.syntax-comment').textContent(), '//');
  assert.equal((await overlay.textContent()).trimEnd(), source + 'draft');
  assert.deepEqual(await ink(), clear);
});

browserTest('multiline insertText updates Code once and keeps the replacement in view', async t => {
  const {page, textarea} = await mount(t, 'head\nchange\ntail');
  const block = ('// 🎛 one\n   \n'.repeat(160)) + 'final';
  await select(textarea, 5, 11);
  const events = await textarea.evaluateHandle(node => {
    const edits = [];
    node.addEventListener('input', e => edits.push([e.inputType, e.data?.length, e.bubbles]));
    return edits;
  });
  await page.keyboard.insertText(block);
  await settleRows(page);
  const inserted = 'head\n' + block + '\ntail';
  assert.equal(await textarea.inputValue(), inserted);
  const observed = await events.jsonValue();
  assert.equal(observed.length, 1, 'one replacement generated duplicate input events');
  assert.deepEqual(observed[0], ['insertText', block.length, true]);
  const end = 5 + block.length;
  assert.deepEqual(await textarea.evaluate(n => [n.selectionStart, n.selectionEnd, n.form.dataset.undoDepth]), [end, end, '1']);
  assert.equal(await caretVisible(textarea), true);
  await page.keyboard.press('Control+z');
  assert.equal(await textarea.inputValue(), 'head\nchange\ntail');
  assert.deepEqual(await textarea.evaluate(n => [n.selectionStart, n.selectionEnd]), [5, 11]);
  await page.keyboard.press('Control+Shift+z');
  assert.equal(await textarea.inputValue(), inserted);
  await events.dispose();
});

browserTest('multiline input respects native length limits and a cancelled beforeinput', async t => {
  const {page, textarea} = await mount(t, 'first');
  await textarea.evaluate(node => { node.maxLength = 9; });
  await select(textarea, 5);
  await page.keyboard.insertText('\nabc\ndef\nxyz');
  assert.equal(await textarea.inputValue(), 'first\nabc');
  await textarea.evaluate(node => {
    node.removeAttribute('maxlength');
    node.addEventListener('beforeinput', e => e.preventDefault(), {capture: true, once: true});
  });
  await page.keyboard.insertText('\nsecond\nthird');
  assert.equal(await textarea.inputValue(), 'first\nabc');
  await page.keyboard.press('Control+z');
  assert.equal(await textarea.inputValue(), 'first');
});

browserTest('Code Tab follows spaces or tabs settings and ShiftTab is its inverse', async t => {
  const {page, textarea} = await mount(t, 'note');
  await select(textarea, 0);
  await page.keyboard.press('Tab');
  assert.equal(await textarea.inputValue(), '  note');
  await page.keyboard.press('Shift+Tab');
  assert.equal(await textarea.inputValue(), 'note');
  await page.keyboard.press('Control+z');
  assert.equal(await textarea.inputValue(), '  note');
  const tabs = await mount(t, 'note', {tabs: true, width: 8});
  await select(tabs.textarea, 0);
  await tabs.page.keyboard.press('Tab');
  assert.equal(await tabs.textarea.inputValue(), '\tnote');
});

browserTest('multiline indentation excludes a trailing column-zero line and retains backward selection', async t => {
  const {page, textarea} = await mount(t, 'one\ntwo\nthree');
  await select(textarea, 0, 8, 'backward');
  await page.keyboard.press('Tab');
  assert.deepEqual(await snapshot(textarea), {value: '  one\n  two\nthree', start: 2, end: 12, direction: 'backward'});
  await page.keyboard.press('Shift+Tab');
  assert.deepEqual(await snapshot(textarea), {value: 'one\ntwo\nthree', start: 0, end: 8, direction: 'backward'});
  await select(textarea, 1, 5);
  await page.keyboard.press('Control+/');
  assert.equal(await textarea.inputValue(), '// one\n// two\nthree', 'comment command edited partial lines');
});

browserTest('Code Enter preserves indentation, expands matching braces, and undoes once', async t => {
  const {page, textarea} = await mount(t, '  pattern {}');
  await select(textarea, 11);
  await page.keyboard.press('Enter');
  assert.deepEqual(await snapshot(textarea), {value: '  pattern {\n    \n  }', start: 16, end: 16, direction: 'forward'});
  await page.keyboard.press('Control+z');
  assert.equal(await textarea.inputValue(), '  pattern {}');
  await page.keyboard.press('Control+Shift+z');
  assert.equal(await textarea.inputValue(), '  pattern {\n    \n  }');
  await page.keyboard.type('note');
  await page.keyboard.press('Enter');
  assert.equal(await textarea.inputValue(), '  pattern {\n    note\n    \n  }');
});

browserTest('composition bypasses keyboard and multicursor interception and remains one undo step', async t => {
  const {page, textarea} = await mount(t, 'alpha\nbeta');
  await select(textarea, 1);
  await page.keyboard.press('Control+Alt+ArrowDown');
  assert.equal(await page.locator('form').getAttribute('data-multi-cursor-count'), '2');
  const guarded = await textarea.evaluate(node => {
    node.dispatchEvent(new CompositionEvent('compositionstart', {bubbles: true}));
    const key = new KeyboardEvent('keydown', {key: 'Tab', isComposing: true, keyCode: 229, bubbles: true, cancelable: true});
    node.dispatchEvent(key);
    const input = new InputEvent('beforeinput', {inputType: 'insertCompositionText', data: 'あ', isComposing: true, bubbles: true, cancelable: true});
    node.dispatchEvent(input);
    const before = node.value;
    node.setRangeText('あ', node.selectionStart, node.selectionEnd, 'end');
    node.dispatchEvent(new InputEvent('input', {inputType: 'insertCompositionText', isComposing: true, bubbles: true}));
    node.dispatchEvent(new CompositionEvent('compositionend', {data: 'あ', bubbles: true}));
    return {keyPrevented: key.defaultPrevented, inputPrevented: input.defaultPrevented, before};
  });
  assert.deepEqual(guarded, {keyPrevented: false, inputPrevented: false, before: 'alpha\nbeta'});
  assert.equal(await textarea.inputValue(), 'aあlpha\nbeta');
  assert.equal(await page.locator('form').getAttribute('data-multi-cursor-count'), '1');
  await page.keyboard.press('Control+z');
  assert.equal(await textarea.inputValue(), 'alpha\nbeta');
});

browserTest('Replace uses platform conventions and Mac Control-H/Command-H stay native', async t => {
  for (const platform of ['Linux x86_64', 'Win32', 'MacIntel']) {
    const {page, textarea} = await mount(t, 'note', {platform});
    await page.keyboard.press(platform === 'MacIntel' ? 'Meta+Alt+f' : 'Control+h');
    assert.equal(await page.locator('[data-code-find="replacement"]').evaluate(node => document.activeElement === node), true, platform);
    if (platform !== 'MacIntel') continue;
    await page.locator('[data-code-find-action="close"]').click();
    await textarea.focus();
    const prevented = await textarea.evaluate(node => [false, true].map(metaKey => {
      const event = new KeyboardEvent('keydown', {key: 'h', metaKey, ctrlKey: !metaKey, bubbles: true, cancelable: true});
      node.dispatchEvent(event);
      return event.defaultPrevented;
    }));
    assert.deepEqual(prevented, [false, false]);
  }
});

browserTest('Find keeps typing focus, navigates both directions and wraps; Replace edits the selected match with local Undo', async t => {
  const {page, textarea} = await mount(t, 'alpha beta alpha');
  await page.keyboard.press('Control+f');
  const query = page.locator('[data-code-find="query"]');
  for (const character of 'alpha') {
    await page.keyboard.type(character);
    assert.equal(await query.evaluate(node => document.activeElement === node), true, 'typing stole search focus');
  }
  assert.equal(await query.inputValue(), 'alpha');
  assert.equal(await textarea.inputValue(), 'alpha beta alpha', 'search typing edited the source');
  assert.equal(await page.locator('.editor-code-find-status').textContent(), '1 / 2');
  await page.keyboard.press('Enter');
  assert.deepEqual(await textarea.evaluate(node => [node.selectionStart, node.selectionEnd]), [11, 16]);
  assert.equal(await query.evaluate(node => document.activeElement === node), true);
  await page.keyboard.press('Enter');
  assert.deepEqual(await textarea.evaluate(node => [node.selectionStart, node.selectionEnd]), [0, 5]);
  await page.keyboard.press('Shift+Enter');
  assert.deepEqual(await textarea.evaluate(node => [node.selectionStart, node.selectionEnd]), [11, 16]);
  await textarea.focus();
  await page.keyboard.press('F3');
  assert.deepEqual(await textarea.evaluate(node => [node.selectionStart, node.selectionEnd]), [0, 5]);
  await page.keyboard.press('Shift+F3');
  assert.deepEqual(await textarea.evaluate(node => [node.selectionStart, node.selectionEnd]), [11, 16]);
  await select(textarea, 8);
  await page.keyboard.press('Shift+F3');
  assert.deepEqual(await textarea.evaluate(node => [node.selectionStart, node.selectionEnd]), [0, 5]);
  const replacement = page.locator('[data-code-find="replacement"]');
  await replacement.fill('omega');
  await page.keyboard.press('Enter');
  assert.equal(await textarea.inputValue(), 'omega beta alpha', 'Replace skipped the selected occurrence');
  assert.equal(await replacement.evaluate(node => document.activeElement === node), true);
  await page.keyboard.press('Enter');
  assert.equal(await textarea.inputValue(), 'omega beta omega');
  await textarea.focus();
  await page.keyboard.press('Control+z');
  assert.equal(await textarea.inputValue(), 'omega beta alpha', 'Undo did not restore exactly one replacement');
  for (const field of [query, replacement]) {
    const prevented = await field.evaluate(node => {
      const event = new KeyboardEvent('keydown', {key: 'Enter', isComposing: true, bubbles: true, cancelable: true});
      node.dispatchEvent(event);
      return event.defaultPrevented;
    });
    assert.equal(prevented, false, 'search command intercepted IME confirmation');
  }
  assert.equal(await textarea.inputValue(), 'omega beta alpha');
});

browserTest('Find restores field focus and caret when native textarea selection moves focus as WebKit does', async t => {
  const {page, textarea} = await mount(t, 'alpha beta alpha');
  await textarea.evaluate(node => {
    // WKWebView focuses the textarea from selection APIs. Also reset the
    // blurred control's caret so restoring focus alone cannot pass this test.
    for (const method of ['setSelectionRange', 'setRangeText']) {
      const original = node[method];
      node[method] = function (...args) {
        const active = document.activeElement;
        const result = original.apply(this, args);
        this.focus();
        if (active !== this && active?.matches('[data-code-find]')) active.setSelectionRange(0, 0);
        return result;
      };
    }
  });
  const query = page.locator('[data-code-find="query"]');
  const replacement = page.locator('[data-code-find="replacement"]');
  const fieldState = field => field.evaluate(node => ({focused: document.activeElement === node, start: node.selectionStart, end: node.selectionEnd, direction: node.selectionDirection}));
  await page.keyboard.press('Control+f');
  for (const [index, character] of Array.from('alpha').entries()) {
    await page.keyboard.type(character);
    assert.deepEqual(await fieldState(query), {focused: true, start: index + 1, end: index + 1, direction: 'forward'});
  }
  assert.equal(await query.inputValue(), 'alpha');
  assert.equal(await textarea.inputValue(), 'alpha beta alpha');
  await query.evaluate(node => node.setSelectionRange(1, 4, 'backward'));
  await page.keyboard.press('Enter');
  assert.deepEqual(await fieldState(query), {focused: true, start: 1, end: 4, direction: 'backward'});
  assert.deepEqual(await textarea.evaluate(node => [node.selectionStart, node.selectionEnd]), [11, 16]);
  await textarea.focus(); await select(textarea, 0, 5);
  await replacement.focus();
  for (const [index, character] of Array.from('omega').entries()) {
    await page.keyboard.type(character);
    assert.deepEqual(await fieldState(replacement), {focused: true, start: index + 1, end: index + 1, direction: 'forward'});
  }
  await replacement.evaluate(node => node.setSelectionRange(1, 4, 'backward'));
  for (const expected of ['omega beta alpha', 'omega beta omega']) {
    await page.keyboard.press('Enter');
    assert.equal(await textarea.inputValue(), expected);
    assert.deepEqual(await fieldState(replacement), {focused: true, start: 1, end: 4, direction: 'backward'});
  }
  await textarea.focus(); await page.keyboard.press('F3');
  assert.equal(await textarea.evaluate(node => document.activeElement === node), true, 'explicit editor navigation must keep source focus');
});

browserTest('Go to line uses scalar columns, reveals distant and wrapped targets, validates input and restores Escape checkpoint', async t => {
  const lines = ['// 🎵 café', 'a🎵bc', ...Array.from({length: 160}, (_, i) => `line ${i}`), 'x'.repeat(2000)];
  const source = lines.join('\n');
  for (const platform of ['Linux x86_64', 'Win32', 'MacIntel']) {
    const {page, textarea} = await mount(t, source, {platform});
    await page.keyboard.press('Control+g');
    const query = page.locator('[data-code-goto="query"]');
    const panel = page.locator('[data-code-goto-panel]');
    assert.equal(await query.inputValue(), '1:1');
    assert.equal(await query.evaluate(node => document.activeElement === node), true, platform);
    await query.fill('2:4');
    await page.keyboard.press('Enter');
    const unicodeOffset = lines[0].length + 1 + 4;
    assert.deepEqual(await textarea.evaluate(node => [node.selectionStart, node.selectionEnd]), [unicodeOffset, unicodeOffset]);
    assert.equal(await panel.isHidden(), true);
    assert.equal(await textarea.evaluate(node => document.activeElement === node), true);
    await page.keyboard.press('Control+g');
    await query.fill('2:999');
    await page.keyboard.press('Enter');
    assert.equal((await snapshot(textarea)).start, lines[0].length + 1 + lines[1].length, 'columns beyond EOL must clamp');
    await page.keyboard.press('Control+g');
    for (const invalid of ['0', '999', '2:0', '-1', '1.5', '2:1.5', 'wat']) {
      await query.fill(invalid); await page.keyboard.press('Enter');
      assert.equal(await query.getAttribute('aria-invalid'), 'true', invalid);
      assert.notEqual(await page.locator('[data-code-goto="status"]').textContent(), '');
      assert.equal(await panel.isVisible(), true);
      assert.equal(await textarea.inputValue(), source);
    }
    await query.fill('150'); await page.keyboard.press('Enter');
    const distant = await textarea.evaluate(node => node.scrollTop);
    assert.ok(distant > 1000, 'distant line stayed outside the editor viewport');
    assert.equal(await caretVisible(textarea), true, 'distant line caret is outside the visible text area');
    await page.keyboard.press('Control+g');
    await query.fill(`${lines.length}:1800`); await page.keyboard.press('Enter');
    assert.ok(await textarea.evaluate(node => node.scrollTop) > distant + 400, 'wrapped long-line column was not revealed');
    assert.equal(await caretVisible(textarea), true, 'wrapped target caret is outside the visible text area');
    const synchronized = await textarea.evaluate(node => ({
      textarea: node.scrollTop, layer: document.querySelector('.editor-highlight-layer').scrollTop,
      gutter: document.querySelector('#editor-line-numbers').scrollTop,
    }));
    assert.equal(synchronized.layer, synchronized.textarea);
    assert.equal(synchronized.gutter, synchronized.textarea);
    await textarea.evaluate(async node => {
      node.style.whiteSpace = 'pre';
      document.querySelector('.editor-highlight-layer').style.whiteSpace = 'pre';
      window.dispatchEvent(new Event('resize'));
      await new Promise(requestAnimationFrame);
    });
    await page.keyboard.press('Control+g');
    await query.fill(`${lines.length}:1800`); await page.keyboard.press('Enter');
    assert.ok(await textarea.evaluate(node => node.scrollLeft) > 1000, 'unwrapped long-line target did not scroll horizontally');
    assert.equal(await caretVisible(textarea), true, 'horizontal target caret is outside the visible text area');
    await select(textarea, 4, 12, 'backward');
    const original = await textarea.evaluate(node => {
      node.scrollTop = 240; node.scrollLeft = 300;
      node.dispatchEvent(new Event('scroll'));
      return {start: node.selectionStart, end: node.selectionEnd, direction: node.selectionDirection, top: node.scrollTop, left: node.scrollLeft};
    });
    await page.keyboard.press('Control+g');
    await query.fill('150:4');
    const imePrevented = await query.evaluate(node => {
      const event = new KeyboardEvent('keydown', {key: 'Enter', isComposing: true, bubbles: true, cancelable: true});
      node.dispatchEvent(event); return event.defaultPrevented;
    });
    assert.equal(imePrevented, false, 'Go to line intercepted IME confirmation');
    assert.equal(await panel.isVisible(), true);
    await page.keyboard.press('Escape');
    assert.deepEqual(await textarea.evaluate(node => ({start: node.selectionStart, end: node.selectionEnd, direction: node.selectionDirection, top: node.scrollTop, left: node.scrollLeft})), original);
    assert.equal(await panel.isHidden(), true);
    assert.equal(await textarea.inputValue(), source);
    if (platform === 'MacIntel') {
      const prevented = await textarea.evaluate(node => {
        const event = new KeyboardEvent('keydown', {key: 'g', metaKey: true, bubbles: true, cancelable: true});
        node.dispatchEvent(event);
        return event.defaultPrevented;
      });
      assert.equal(prevented, false, 'Mac Command-G must remain native');
    }
  }
});

browserTest('Go to line reveals targets inside ancestor clips without scrolling the application', async t => {
  const source = ['wrap '.repeat(30), ...Array.from({length: 13}, (_, i) => `line ${i + 2} café 🎵`)].join('\n');
  for (const overflow of ['hidden', 'auto', 'scroll']) {
    const {page, textarea} = await mount(t, source);
    const original = await textarea.evaluate((node, overflow) => {
      const shell = node.parentElement;
      const clip = document.createElement('div');
      clip.id = 'clipped-editor';
      clip.style.cssText = `width:320px;height:180px;overflow:${overflow}`;
      shell.replaceWith(clip); clip.appendChild(shell);
      return {top: clip.scrollTop, left: clip.scrollLeft, x: window.scrollX, y: window.scrollY};
    }, overflow);
    await textarea.focus();
    await page.keyboard.press('Control+g');
    const query = page.locator('[data-code-goto="query"]');
    await query.fill('8:3'); await page.keyboard.press('Enter');
    assert.equal(await caretVisible(textarea, '#clipped-editor'), true, overflow + ': target was selected below its visible dock');
    assert.ok(await textarea.evaluate(node => node.scrollTop) > 0, 'the hidden portion of the textarea counted as visible');
    assert.equal(await textarea.inputValue(), source);
    await textarea.evaluate(async node => {
      node.style.whiteSpace = 'pre';
      document.querySelector('.editor-highlight-layer').style.whiteSpace = 'pre';
      window.dispatchEvent(new Event('resize'));
      await new Promise(requestAnimationFrame);
    });
    await page.keyboard.press('Control+g');
    await query.fill('1:55'); await page.keyboard.press('Enter');
    assert.equal(await caretVisible(textarea, '#clipped-editor'), true, overflow + ': target was selected beyond the horizontal clip');
    assert.ok(await textarea.evaluate(node => node.scrollLeft) > 0);
    await page.evaluate(() => {
      const clip = document.querySelector('#clipped-editor');
      clip.style.position = 'fixed';
      clip.style.top = `${innerHeight - 100}px`;
    });
    await page.keyboard.press('Control+g');
    await query.fill('5:3'); await page.keyboard.press('Enter');
    assert.equal(await caretVisible(textarea, '#clipped-editor'), true, overflow + ': target stayed beyond the browser viewport');
    assert.deepEqual(await page.evaluate(() => {
      const clip = document.querySelector('#clipped-editor');
      return {top: clip.scrollTop, left: clip.scrollLeft, x: window.scrollX, y: window.scrollY};
    }), original, 'navigation scrolled an application ancestor');
    assert.deepEqual(await textarea.evaluate(node => [
      node.scrollTop, document.querySelector('.editor-highlight-layer').scrollTop, document.querySelector('#editor-line-numbers').scrollTop,
    ]), await textarea.evaluate(node => [node.scrollTop, node.scrollTop, node.scrollTop]));
  }
});

browserTest('EOF keeps the final glyph and gutter aligned with actual editor padding, with or without a trailing newline', async t => {
  const lines = ['// cicada-code-editor-test: disposable fixture', '// café 🎵 日本語', 'cicada 2',
    'title "Code editor platform checks"', 'track bass acid { cutoff=700Hz }', 'pattern pulse { 1 . 5 . }',
    'arrange {', '  place one bass pulse { at = @1.1.1 length = 4bars }', '  place two bass pulse { at = @5.1.1 length = 4bars }', '}'];
  for (const trailing of ['', '\n']) {
    const source = lines.join('\n') + trailing;
    const {page, textarea} = await mount(t, source);
    await textarea.evaluate(node => {
      // Replace the minimal fixture's gutter approximation with the shipped
      // stylesheet, in a short, narrow editor like an embedded source dock.
      for (const rule of document.querySelector('style').sheet.cssRules) {
        if (rule.selectorText === '.editor-line-numbers') {
          rule.style.removeProperty('height'); rule.style.removeProperty('padding');
        }
      }
      node.classList.add('editor-source');
      node.parentElement.style.width = '300px'; node.parentElement.style.height = '163px';
    });
    await page.addStyleTag({content: editorStylesheet});
    await page.evaluate(async () => {
      document.querySelector('form').dispatchEvent(new CustomEvent('gosx:highlight-spans', {detail: []}));
      window.dispatchEvent(new Event('resize'));
      await new Promise(requestAnimationFrame);
    });
    await textarea.focus(); await page.keyboard.press('Control+g');
    await page.locator('[data-code-goto="query"]').fill(`${lines.length + (trailing ? 1 : 0)}:9999`);
    await page.keyboard.press('Enter');
    assert.deepEqual(await textarea.evaluate(node => [node.selectionStart, node.selectionEnd]), [source.length, source.length]);
    const geometry = await textarea.evaluate(node => {
      const target = node.value.lastIndexOf('}');
      const walker = document.createTreeWalker(document.querySelector('#editor-highlight-content'), NodeFilter.SHOW_TEXT);
      let offset = target, text;
      while ((text = walker.nextNode())) {
        if (offset >= text.length) { offset -= text.length; continue; }
        const range = document.createRange(); range.setStart(text, offset); range.setEnd(text, offset + 1);
        const glyph = range.getBoundingClientRect(), view = node.getBoundingClientRect();
        const gutter = document.querySelector('#editor-line-numbers'), layer = document.querySelector('.editor-highlight-layer');
        return {glyph: range.toString(), visible: glyph.top >= view.top && glyph.bottom <= view.bottom,
          source: node.scrollTop, highlight: layer.scrollTop, gutter: gutter.scrollTop,
          sourceMax: node.scrollHeight - node.clientHeight, gutterMax: gutter.scrollHeight - gutter.clientHeight};
      }
    });
    t.diagnostic(JSON.stringify({trailingNewline: Boolean(trailing), ...geometry}));
    assert.equal(geometry.glyph, '}'); assert.equal(geometry.visible, true);
    assert.ok(Math.abs(geometry.source - geometry.highlight) <= 1, JSON.stringify(geometry));
    assert.ok(Math.abs(geometry.source - geometry.gutter) <= 1, JSON.stringify(geometry));
    assert.ok(geometry.gutterMax >= geometry.source - 1, JSON.stringify(geometry));
    assert.equal(await textarea.inputValue(), source);
  }
});

browserTest('Markdown retains whitespace normalization and literal-tab behavior', async t => {
  const {page, textarea} = await mount(t, 'alpha\n  \n', {surface: 'markdown'});
  assert.equal(await textarea.inputValue(), 'alpha\n\n');
  await select(textarea, 0);
  await page.keyboard.press('Tab');
  assert.equal(await textarea.inputValue(), '\talpha\n\n');
});

browserTest('manual Code status follows edits and Undo, preserves dirty refreshes, and accepts only canonical saved projections', async t => {
  const source = '// café 🎵\nalpha';
  const {page, textarea} = await mount(t, source);
  await page.evaluate(() => {
    window.__manualRequests = 0;
    window.fetch = async () => { window.__manualRequests++; throw Error('manual edits must not request a save'); };
  });
  const status = page.locator('#editor-save-status');
  assert.equal(await status.textContent(), 'Saved');
  await page.keyboard.type('!');
  assert.equal(await status.textContent(), 'Unsaved');
  await page.keyboard.press('Control+z');
  assert.equal(await textarea.inputValue(), source); assert.equal(await status.textContent(), 'Saved');
  await page.keyboard.press('Control+Shift+z');
  assert.equal(await status.textContent(), 'Unsaved');
  const draft = await textarea.inputValue();
  const depth = await page.locator('form').getAttribute('data-undo-depth');
  await page.evaluate(() => {
    const form = document.querySelector('form');
    form.dispatchEvent(new CustomEvent('gosx:highlight-spans', {detail: []}));
    document.querySelector('#editor-save-status').textContent = 'Saved';
    document.querySelector('.editor-page-native').className = 'editor-page-native';
  });
  await page.addScriptTag({content: script});
  assert.equal(await status.textContent(), 'Unsaved');
  assert.equal(await textarea.inputValue(), draft);
  assert.equal(await page.locator('form').getAttribute('data-undo-depth'), depth);
  // A managed save projects its canonical defaultValue while retaining the
  // textarea and local history. No analysis refresh can acknowledge a draft.
  await textarea.evaluate(node => { node.firstChild.data = node.value; });
  await page.waitForFunction(() => document.querySelector('#editor-save-status').textContent === 'Saved');
  assert.equal(await textarea.inputValue(), draft);
  assert.equal(await page.locator('form').getAttribute('data-undo-depth'), depth);
  await page.keyboard.press('Control+z');
  assert.equal(await textarea.inputValue(), source); assert.equal(await status.textContent(), 'Unsaved');
  await page.keyboard.press('Control+Shift+z');
  assert.equal(await textarea.inputValue(), draft); assert.equal(await status.textContent(), 'Saved');
  assert.equal(await page.evaluate(() => window.__manualRequests), 0);
  t.diagnostic('Saved → edit Unsaved → Undo Saved → dirty refresh Unsaved → canonical projection Saved; no requests');
});

browserTest('recovered manual Code stays Unsaved through Undo and Check projections until the host acknowledges a saved file', async t => {
  const source = 'recovered café 🎵';
  const {page, textarea} = await mount(t, source, {unsaved: true});
  const status = page.locator('#editor-save-status');
  assert.equal(await status.textContent(), 'Unsaved');
  await page.keyboard.type('!'); await page.keyboard.press('Control+z');
  assert.equal(await textarea.inputValue(), source); assert.equal(await status.textContent(), 'Unsaved');
  await page.evaluate(() => {
    const form = document.querySelector('form');
    const node = form.querySelector('textarea');
    // A successful Check projects a retained draft; it does not save it.
    node.defaultValue = node.value;
    form.className = 'checked-draft';
    form.querySelector('#editor-save-status').textContent = 'Saved';
  });
  await page.waitForFunction(() => document.querySelector('#editor-save-status').textContent === 'Unsaved');
  assert.equal(await textarea.inputValue(), source);
  await page.locator('form').evaluate(form => form.removeAttribute('data-code-unsaved'));
  await page.waitForFunction(() => document.querySelector('#editor-save-status').textContent === 'Saved');
  await page.evaluate(() => {
    const old = document.querySelector('form');
    const form = old.cloneNode(true), node = form.querySelector('textarea');
    node.defaultValue = 'canonical saved file'; node.value = node.defaultValue;
    old.replaceWith(form);
  });
  await page.waitForFunction(() => document.querySelector('textarea').value === 'canonical saved file' && document.querySelector('form').dataset.undoDepth === '0');
  assert.equal(await status.textContent(), 'Saved');
  t.diagnostic('Recovered Unsaved → edit/Undo Unsaved → Check projection Unsaved → saved projection/remount Saved');
});

browserTest('managed form replacement and script reexecution mount exactly one set of native handlers', async t => {
  const {page} = await mount(t, 'first');
  for (const source of ['second', 'third', 'first']) {
    await page.evaluate(source => {
      const old = document.querySelector('form');
      window.__detachedEditor = old;
      const replacement = old.cloneNode(true);
      replacement.querySelector('textarea').value = source;
      replacement.querySelector('#editor-highlight-content').textContent = source;
      old.replaceWith(replacement);
    }, source);
    await page.addScriptTag({content: script});
    const textarea = page.locator('#editor-content');
    await textarea.focus();
    await select(textarea, 0);
    await page.keyboard.press('Tab');
    assert.equal(await textarea.inputValue(), '  ' + source);
    await page.keyboard.press('Control+z');
    assert.equal(await textarea.inputValue(), source, 'duplicate handlers consumed more than one undo step');
    const oldPrevented = await page.evaluate(() => {
      const key = new KeyboardEvent('keydown', {key: 'Tab', bubbles: true, cancelable: true});
      window.__detachedEditor.querySelector('textarea').dispatchEvent(key);
      return key.defaultPrevented;
    });
    assert.equal(oldPrevented, false, 'detached editor retained its keyboard listeners');
    await page.keyboard.press('Control+h');
    assert.equal(await page.locator('[data-code-find="replacement"]').evaluate(node => document.activeElement === node), true);
  }
});

browserTest('analysis ignores stale initial/update responses, aborts detached forms, and mounts replacement forms', async t => {
  const {page, textarea} = await mount(t, 'alpha');
  await page.evaluate(() => {
    window.__analysisRequests = [];
    window.fetch = (url, options) => new Promise(resolve => {
      window.__analysisRequests.push({
        content: JSON.parse(options.body).content, signal: options.signal,
        resolve: analysis => resolve(new Response(JSON.stringify(analysis), {status: 200})),
      });
    });
    document.querySelector('form').dataset.codeIntelligenceServer = '/analyze';
  });
  await page.addScriptTag({content: intelligenceScript});
  await page.waitForFunction(() => window.__analysisRequests.length === 1);
  await select(textarea, 5);
  await page.keyboard.type(' beta');
  await page.evaluate(() => window.__analysisRequests[0].resolve({highlights: [{startByte: 0, endByte: 5, capture: 'stale-initial'}]}));
  await page.waitForFunction(() => window.__analysisRequests.length === 2);
  assert.equal(await page.locator('.syntax-stale-initial').count(), 0);
  assert.equal(await page.evaluate(() => window.__analysisRequests[1].content), 'alpha beta');
  await page.evaluate(() => window.__analysisRequests[1].resolve({highlights: [{startByte: 0, endByte: 5, capture: 'fresh'}]}));
  await page.locator('.syntax-fresh').waitFor();

  await page.keyboard.type(' gamma');
  await page.waitForFunction(() => window.__analysisRequests.length === 3);
  await page.keyboard.type(' delta');
  await page.waitForFunction(() => window.__analysisRequests.length === 4);
  await page.evaluate(() => window.__analysisRequests[2].resolve({highlights: [{startByte: 0, endByte: 5, capture: 'stale-update'}]}));
  assert.equal(await page.locator('.syntax-stale-update').count(), 0);

  await page.evaluate(() => {
    const old = document.querySelector('form');
    window.__detachedAnalysis = old;
    window.__detachedHTML = old.querySelector('#editor-highlight-content').innerHTML;
    const replacement = old.cloneNode(true);
    replacement.querySelector('textarea').value = 'new file';
    old.replaceWith(replacement);
  });
  await page.waitForFunction(() => window.__analysisRequests.length === 5);
  assert.equal(await page.evaluate(() => window.__analysisRequests[3].signal.aborted), true);
  await page.evaluate(() => window.__analysisRequests[3].resolve({highlights: [{startByte: 0, endByte: 5, capture: 'detached'}]}));
  assert.equal(await page.evaluate(() => window.__detachedAnalysis.querySelector('#editor-highlight-content').innerHTML === window.__detachedHTML), true);
  await page.evaluate(() => window.__analysisRequests[4].resolve({highlights: [{startByte: 0, endByte: 3, capture: 'new-file'}]}));
  assert.equal(await page.locator('.syntax-new-file').textContent(), 'new');
  await page.addScriptTag({content: intelligenceScript});
  const replacement = page.locator('#editor-content');
  await replacement.focus();
  await select(replacement, 8);
  await page.keyboard.type('!');
  await page.waitForFunction(() => window.__analysisRequests.length === 6);
  await page.evaluate(() => window.__analysisRequests[5].resolve({highlights: [{startByte: 0, endByte: 3, capture: 'new-file'}]}));
  assert.equal(await page.evaluate(() => window.__analysisRequests.length), 6, 'script reexecution duplicated provider requests');
});

browserTest('a provider outage retries on editing and successful analysis clears stale diagnostics', async t => {
  const {page, textarea} = await mount(t, 'alpha');
  await page.evaluate(() => {
    const diagnostics = document.createElement('div');
    diagnostics.id = 'editor-diagnostics';
    document.querySelector('form').appendChild(diagnostics);
    window.__providerCalls = 0;
    window.fetch = async () => {
      const call = ++window.__providerCalls;
      return new Response(JSON.stringify(call <= 2 ? {} : {
        highlights: [{startByte: 0, endByte: 5, capture: 'recovered'}], hasErrors: call === 3,
      }), {status: call <= 2 ? 503 : 200});
    };
    document.querySelector('form').dataset.codeIntelligenceServer = '/analyze';
  });
  await page.addScriptTag({content: intelligenceScript});
  await page.waitForFunction(() => document.querySelector('#editor-diagnostics').textContent.startsWith('Code intelligence unavailable:'));
  await select(textarea, 5);
  await page.keyboard.type('!');
  await page.locator('.syntax-recovered').waitFor();
  assert.equal(await page.locator('#editor-diagnostics').textContent(), 'Syntax tree contains an error node.');
  await page.keyboard.type('!');
  await page.waitForFunction(() => document.querySelector('#editor-diagnostics').textContent === '');
  assert.equal(await page.evaluate(() => window.__providerCalls), 4);
});

browserTest('retained-form morph restores mounted presentation and analysis without replacing history or handlers', async t => {
  const {page, textarea} = await mount(t, 'alpha');
  await page.evaluate(() => {
    window.__retainedEditor = {
      page: document.querySelector('.editor-page-native'),
      form: document.querySelector('form'), textarea: document.querySelector('textarea'),
    };
    window.__providerCalls = 0;
    window.__analysisEpoch = 0;
    document.querySelector('form').addEventListener('gosx:code-analysis', () => window.__analysisEpoch++);
    window.fetch = async () => {
      window.__providerCalls++;
      return new Response(JSON.stringify({highlights: [{startByte: 0, endByte: 2, capture: 'current'}]}), {status: 200});
    };
    document.querySelector('form').dataset.codeIntelligenceServer = '/analyze';
  });
  await page.addScriptTag({content: intelligenceScript});
  await page.locator('.syntax-current').waitFor();
  await select(textarea, 5);
  await page.keyboard.type('!');

  for (const source of ['beta', 'gamma']) {
    const depth = await page.locator('form').getAttribute('data-undo-depth');
    await page.evaluate(source => {
      const {page, form, textarea} = window.__retainedEditor;
      // A managed save/Undo projection writes the server attributes and
      // canonical textarea content while keeping all three DOM identities.
      page.className = 'editor-page-native editor-surface-code';
      for (const key of ['undoDepth', 'redoDepth', 'multiCursorCount', 'codeIntelligenceLane', 'highlightSpanCount']) delete form.dataset[key];
      textarea.defaultValue = source;
      textarea.value = source;
    }, source);
    await page.waitForFunction(() => {
      const refs = window.__retainedEditor;
      return refs.page.classList.contains('editor-highlight-ready') &&
        refs.form.dataset.codeIntelligenceLane === 'server' && refs.form.dataset.highlightSpanCount === '1' &&
        refs.form.querySelector('#editor-highlight-content').textContent === refs.textarea.value + '\n';
    });
    assert.equal(await page.locator('form').getAttribute('data-undo-depth'), depth, 'morph replaced local history');
    assert.equal(await page.evaluate(() => {
      const refs = window.__retainedEditor;
      return refs.page === document.querySelector('.editor-page-native') && refs.form === document.querySelector('form') && refs.textarea === document.querySelector('textarea');
    }), true);
    const epoch = await page.evaluate(() => window.__analysisEpoch);
    await select(textarea, 0);
    await page.keyboard.press('Tab');
    assert.equal(await textarea.inputValue(), '  ' + source);
    await page.keyboard.press('Control+z');
    assert.equal(await textarea.inputValue(), source, 'morph duplicated keyboard handlers');
    await page.waitForFunction(epoch => window.__analysisEpoch > epoch, epoch);
  }

  // Attribute repair converges: it must not keep repainting or refetching
  // the same analysis after the managed transaction has settled.
  await page.waitForFunction(() => document.querySelector('.syntax-current')?.textContent === 'ga');
  const idle = await page.evaluate(async () => {
    let mutations = 0;
    const observer = new MutationObserver(records => { mutations += records.length; });
    observer.observe(document.querySelector('form'), {attributes: true, childList: true, subtree: true});
    const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await settle();
    const before = {mutations, calls: window.__providerCalls};
    await settle();
    observer.disconnect();
    return {before, after: {mutations, calls: window.__providerCalls}};
  });
  assert.deepEqual(idle.after, idle.before, 'retained-form repair did not become idle');
});

browserTest('gallery filenames with quotes survive DOM construction and insert verbatim', async t => {
  const {page, textarea} = await mount(t, 'note', {
    formAttrs: 'data-images-url="/images"',
    extraHTML: `<input type="radio" class="editor-panel-radio" value="images" id="panel-images"><div id="editor-gallery-grid"></div>`,
  });
  await page.evaluate(() => {
    window.fetch = async () => new Response(JSON.stringify({images: [{filename: 'draft "final".png', url: '/x.png'}]}), {status: 200, headers: {'Content-Type': 'application/json'}});
    const radio = document.querySelector('input[value="images"]');
    radio.checked = true;
    radio.dispatchEvent(new Event('change', {bubbles: true}));
  });
  const button = page.locator('.editor-gallery-thumb');
  await button.waitFor();
  assert.equal(await button.evaluate(node => node.dataset.name), 'draft "final".png');
  assert.deepEqual(await button.evaluate(node => node.getAttributeNames().sort()), ['class', 'data-name', 'data-url', 'type']);
  await button.click();
  assert.equal(await textarea.inputValue(), '![draft "final".png](/x.png)note');
});

browserTest('small edits to a large document keep bounded local undo and redo storage', async t => {
  const base = 'Text edited without replacing this section. '.repeat(3) + '\n';
  const source = base.repeat(1024);
  const {page, textarea} = await mount(t, source);
  const cdp = await page.context().newCDPSession(page);
  const retained = async () => {
    await cdp.send('HeapProfiler.collectGarbage');
    const usage = await cdp.send('Runtime.getHeapUsage');
    return usage.usedSize + (usage.backingStorageSize || 0);
  };
  const before = await retained();
  const edits = 128;
  // One task isolates the JS history from the browser's own edit grouping.
  await textarea.evaluate((node, count) => {
    node.setSelectionRange(node.value.length, node.value.length);
    for (let i = 0; i < count; i++) {
      const init = {bubbles: true, data: 'x', inputType: 'insertText'};
      node.dispatchEvent(new InputEvent('beforeinput', init));
      node.setRangeText('x', node.selectionStart, node.selectionEnd, 'end');
      node.dispatchEvent(new InputEvent('input', init));
    }
  }, edits);
  assert.equal(await page.locator('form').getAttribute('data-undo-depth'), String(edits));
  const growth = await retained() - before;
  t.diagnostic('retained heap after ' + edits + ' edits: ' + growth + ' bytes for ' + source.length + ' characters');
  // Leave room for DOM, layout and GC noise. Keeping a complete string per
  // edit exceeds this by at least a factor of two, even with ASCII text.
  assert.ok(growth < source.length * edits / 2, 'each undo step retained the document');
  const traverse = async (key, expected) => {
    await textarea.evaluate((node, args) => {
      for (let i = 0; i < args.count; i++) {
        node.dispatchEvent(new KeyboardEvent('keydown', {key: args.key, ctrlKey: true, bubbles: true}));
      }
    }, {key, count: edits});
    assert.equal(await textarea.inputValue(), expected);
  };
  await traverse('z', source);
  const undone = await retained() - before;
  t.diagnostic('retained heap after undo: ' + undone + ' bytes');
  assert.ok(undone < source.length * edits / 2, 'each redo step retained the document');
  await traverse('y', source + 'x'.repeat(edits));
});

browserTest('large undo preserves replacements, selection direction and branching redo', async t => {
  const prefix = 'α'.repeat(40000);
  const middle = '🎧 accented e\u0301 \t selection';
  const source = prefix + middle + '\n' + 'z'.repeat(40000);
  const {page, textarea} = await mount(t, source);
  await select(textarea, prefix.length, prefix.length + middle.length, 'backward');
  const first = await snapshot(textarea);
  await page.keyboard.insertText('🪕');
  const second = await snapshot(textarea);
  await page.keyboard.press('Backspace');
  const third = await snapshot(textarea);
  assert.equal(third.value, prefix + '\n' + 'z'.repeat(40000));
  await page.keyboard.press('Control+z');
  assert.deepEqual(await snapshot(textarea), second);
  await page.keyboard.press('Control+z');
  assert.deepEqual(await snapshot(textarea), first);
  await page.keyboard.press('Control+y');
  assert.deepEqual(await snapshot(textarea), second);
  await page.keyboard.press('Control+y');
  assert.deepEqual(await snapshot(textarea), third);
  await page.keyboard.press('Control+z');
  await page.keyboard.type('b');
  const branched = await snapshot(textarea);
  await page.keyboard.press('Control+y');
  assert.deepEqual(await snapshot(textarea), branched);
  assert.equal(await page.locator('form').getAttribute('data-redo-depth'), '0');
});

browserTest('large local history survives 512 mixed steps and resets for remote input', async t => {
  const {textarea} = await mount(t, 'αβ🎧'.repeat(2400));
  const result = await textarea.evaluate(node => {
    const states = [];
    const save = () => [node.value, node.selectionStart, node.selectionEnd, node.selectionDirection];
    const key = name => node.dispatchEvent(new KeyboardEvent('keydown', {key: name, ctrlKey: true, bubbles: true}));
    const same = index => save().every((field, i) => field === states[index][i]);
    const depth = () => [node.form.dataset.undoDepth, node.form.dataset.redoDepth];
    for (let i = 0; i < 520; i++) {
      // Moving between edits means the next selection cannot be used as
      // the end of the previous change. Include split UTF-16 pairs.
      const start = (i * 101) % (node.value.length - 10);
      node.setSelectionRange(start, start + i % 5, i % 2 ? 'forward' : 'backward');
      states.push(save());
      node.dispatchEvent(new InputEvent('beforeinput', {bubbles: true, inputType: 'insertText'}));
      if (i === 100) node.value = 'short';
      else if (i === 101) node.value = 'next'.repeat(2300);
      else node.setRangeText(i % 3 ? '🎵' : 'abc', node.selectionStart, node.selectionEnd, 'end');
      node.dispatchEvent(new InputEvent('input', {bubbles: true, inputType: 'insertText'}));
    }
    states.push(save());
    const limit = depth();
    for (let i = 519; i >= 8; i--) {
      key('z');
      if (!same(i)) return 'undo mismatch at ' + i;
    }
    const undone = depth();
    for (let i = 9; i <= 520; i++) {
      key('y');
      if (!same(i)) return 'redo mismatch at ' + i;
    }
    key('z');
    node.value = 'remote';
    node.dispatchEvent(new Event('gosx:remote-input', {bubbles: true}));
    key('z');
    key('y');
    return {limit, undone, cleared: depth(), value: node.value};
  });
  assert.deepEqual(result, {limit: ['512', '0'], undone: ['0', '512'], cleared: ['0', '0'], value: 'remote'});
});

browserTest('remote input refreshes the visible highlight and invalidates local undo history', async t => {
  const {page, textarea} = await mount(t, 'one');
  await page.keyboard.type('!');
  assert.equal(await page.locator('form').getAttribute('data-undo-depth'), '1');
  await page.evaluate(() => {
    const node = document.querySelector('textarea');
    node.value = 'two\nthree';
    node.dispatchEvent(new Event('gosx:remote-input', {bubbles: true}));
  });
  await page.waitForFunction(() => document.querySelector('#editor-highlight-content').textContent.startsWith('two\nthree'));
  await page.waitForFunction(() => document.querySelector('#editor-line-numbers').children.length === 2);
  assert.equal(await page.locator('#editor-line-numbers span').count(), 2);
  assert.equal(await page.locator('form').getAttribute('data-undo-depth'), '0');
  await page.keyboard.press('Control+z');
  assert.equal(await textarea.inputValue(), 'two\nthree');
});

browserTest('external-undo mode emits no local whole-buffer rollback', async t => {
  const {page, textarea} = await mount(t, 'A', {formAttrs: 'data-code-external-undo'});
  await select(textarea, 1);
  await page.keyboard.type('B');
  assert.equal(await textarea.inputValue(), 'AB');
  assert.equal(await page.locator('form').getAttribute('data-undo-depth'), '0');
  await page.keyboard.press('Control+z');
  assert.equal(await textarea.inputValue(), 'AB');
});

browserTest('read-only code editor rejects comment, shortcut and replace-all without saving', async t => {
  const {page, textarea} = await mount(t, 'x', {
    formAttrs: 'data-readonly data-autosave-url="/save"',
    extraHTML: `<button type="button" data-code-command="comment">Comment</button><button type="button" data-code-find-action="replace-all">All</button>`,
  });
  await page.evaluate(() => {
    window.__saves = [];
    window.fetch = async (url, options) => { window.__saves.push(String(options.body)); return new Response('{}', {status: 200}); };
  });
  await page.locator('[data-code-command="comment"]').click();
  await page.keyboard.press('Control+/');
  await page.evaluate(() => {
    document.querySelector('[data-code-find="query"]').value = 'x';
    document.querySelector('[data-code-find="replacement"]').value = 'y';
  });
  await page.locator('[data-code-find-action="replace-all"]').click();
  await page.waitForTimeout(400);
  assert.equal(await textarea.inputValue(), 'x');
  assert.equal(await page.evaluate(() => window.__saves.length), 0);
});

browserTest('adding cursors upward reaches the first line', async t => {
  const {page, textarea} = await mount(t, 'a\na\na\na');
  await select(textarea, 7);
  for (let i = 0; i < 3; i++) await page.keyboard.press('Alt+Shift+ArrowUp');
  await page.keyboard.type('x');
  assert.equal(await textarea.inputValue(), 'ax\nax\nax\nax');
});

browserTest('multi-cursor deletion removes whole supplementary characters', async t => {
  for (const backward of [true, false]) {
    const {page, textarea} = await mount(t, '\u{1F600}\n\u{1F600}');
    await select(textarea, backward ? 2 : 0);
    await page.keyboard.press('Alt+Shift+ArrowDown');
    await page.keyboard.press(backward ? 'Backspace' : 'Delete');
    assert.equal(await textarea.inputValue(), '\n', backward ? 'backward' : 'forward');
  }
});

for (const [action, start, expected] of [['replace', 0, 'B'], ['append', 1, 'AB']]) {
  browserTest('undo during an in-flight autosave queues the undone text after ' + action, async t => {
    const {page, textarea} = await mount(t, 'A', {formAttrs: 'data-autosave-url="/save"'});
    await page.evaluate(() => {
      window.__saveRequests = [];
      window.fetch = (url, options) => new Promise(resolve => {
        window.__saveRequests.push({body: String(options.body), resolve});
      });
    });
    await select(textarea, start, 1);
    await page.keyboard.type('B');
    await page.waitForFunction(() => window.__saveRequests.length === 1, null, {timeout: 10000});
    assert.equal(await textarea.inputValue(), expected);
    const savedContent = index => page.evaluate(index =>
      new URLSearchParams(window.__saveRequests[index].body).getAll('content'), index);
    assert.deepEqual(await savedContent(0), [expected]);
    await page.keyboard.press('Control+z');
    assert.equal(await textarea.inputValue(), 'A');
    await page.evaluate(() => window.__saveRequests[0].resolve(new Response('{}', {status: 200})));
    await page.waitForFunction(() => window.__saveRequests.length === 2, null, {timeout: 10000});
    assert.deepEqual(await savedContent(1), ['A']);
    assert.notEqual(await page.locator('#editor-save-status').textContent(), 'Saved');
    await page.evaluate(() => window.__saveRequests[1].resolve(new Response('{}', {status: 200})));
    await page.waitForFunction(() => document.querySelector('#editor-save-status').textContent === 'Saved', null, {timeout: 10000});
  });
}

browserTest('online event retries a failed autosave of the same draft', async t => {
  const {page, textarea} = await mount(t, 'A', {formAttrs: 'data-autosave-url="/save"'});
  await page.evaluate(() => {
    window.__saveAttempts = [];
    let calls = 0;
    window.fetch = async (url, options) => {
      window.__saveAttempts.push(String(options.body));
      return ++calls === 1 ? new Response('no', {status: 500}) : new Response('{}', {status: 200});
    };
  });
  await select(textarea, 1);
  await page.keyboard.type('B');
  await page.waitForFunction(() => window.__saveAttempts.length === 1, null, {timeout: 10000});
  await page.waitForFunction(() => document.querySelector('#editor-save-status').textContent === 'Save failed', null, {timeout: 10000});
  await page.waitForTimeout(2200);
  assert.equal(await page.evaluate(() => window.__saveAttempts.length), 1, 'failed unchanged draft must not tight-loop');
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.waitForFunction(() => window.__saveAttempts.length === 2, null, {timeout: 10000});
  assert.match(await page.evaluate(() => window.__saveAttempts[1]), /content=AB/);
  await page.waitForFunction(() => document.querySelector('#editor-save-status').textContent === 'Saved', null, {timeout: 10000});
});

browserTest('preview acknowledgement for old metadata does not discard a title edit', async t => {
  const {page, textarea} = await mount(t, 'body', {
    formAttrs: 'data-preview-url="/preview" data-autosave-url="/save"',
    extraHTML: `<input type="radio" class="editor-panel-radio" value="preview" id="panel-preview" checked><div id="editor-preview-content"></div><input name="title" value="Old">`,
  });
  await page.evaluate(() => {
    window.__previewResolve = null;
    window.__autosaveBodies = [];
    window.fetch = (url, options) => {
      if (String(url).includes('/preview')) return new Promise(resolve => { window.__previewResolve = resolve; });
      window.__autosaveBodies.push(String(options.body));
      return Promise.resolve(new Response('{}', {status: 200}));
    };
  });
  await select(textarea, 4);
  await page.keyboard.type('!');
  await page.waitForFunction(() => window.__previewResolve !== null, null, {timeout: 10000});
  await page.evaluate(() => {
    const title = document.querySelector('[name="title"]');
    title.value = 'New';
    title.dispatchEvent(new Event('input', {bubbles: true}));
  });
  await page.evaluate(() => window.__previewResolve(new Response(JSON.stringify({html: '<p>old</p>', saved: true}), {status: 200, headers: {'Content-Type': 'application/json'}})));
  await page.waitForFunction(() => window.__autosaveBodies.some(body => body.includes('title=New')), null, {timeout: 12000});
});

browserTest('failed preview stays idle until the next edit', async t => {
  const {page, textarea} = await mount(t, 'hello', {
    formAttrs: 'data-preview-url="/preview"',
    extraHTML: `<input type="radio" class="editor-panel-radio" value="preview" id="panel-preview" checked><div id="editor-preview-content"></div>`,
  });
  await page.evaluate(() => {
    window.__previewCalls = 0;
    window.fetch = async () => { window.__previewCalls++; return new Response('no', {status: 404}); };
  });
  await page.waitForFunction(() => window.__previewCalls >= 1, null, {timeout: 10000});
  await page.evaluate(() => { window.__previewCalls = 0; });
  await select(textarea, 5);
  await page.keyboard.type('!');
  await page.waitForFunction(() => window.__previewCalls === 1, null, {timeout: 10000});
  await page.waitForTimeout(1800);
  assert.equal(await page.evaluate(() => window.__previewCalls), 1);
  await page.keyboard.type('?');
  await page.waitForFunction(() => window.__previewCalls === 2, null, {timeout: 10000});
});

browserTest('code intelligence outline survives resize', async t => {
  const {page} = await mount(t, 'package x\nfunc Foo() {}', {
    formAttrs: 'data-code-intelligence-server="/analyze"',
    extraHTML: `<nav id="editor-outline-headings"><button type="button" class="editor-outline-item" data-offset="11">Foo</button></nav>`,
  });
  await page.evaluate(() => window.dispatchEvent(new Event('resize')));
  await page.waitForTimeout(300);
  assert.equal(await page.locator('.editor-outline-item').textContent(), 'Foo');
  assert.equal(await page.locator('.editor-outline-item').getAttribute('data-offset'), '11');
});

browserTest('gallery click inserts only into its owning editor', async t => {
  const {page, textarea} = await mount(t, 'first');
  await page.evaluate(() => {
    const other = document.querySelector('form').cloneNode(true);
    other.querySelector('textarea').value = 'second';
    other.querySelector('#editor-content').removeAttribute('id');
    document.querySelector('main').appendChild(other);
    const thumb = document.createElement('button');
    thumb.type = 'button';
    thumb.className = 'editor-gallery-thumb';
    thumb.dataset.name = 'pic.png';
    thumb.dataset.url = '/pic.png';
    document.querySelector('form').appendChild(thumb);
  });
  await page.waitForFunction(() => document.querySelectorAll('form').length === 2 && document.querySelectorAll('form')[1].dataset.undoDepth === '0', null, {timeout: 10000});
  await page.locator('.editor-gallery-thumb').click();
  assert.match(await textarea.inputValue(), /!\[pic\.png\]/);
  assert.equal(await page.evaluate(() => document.querySelectorAll('form')[1].querySelector('textarea').value), 'second');
});

async function mountCollab(t, binary) {
  const context = await browser.newContext({viewport: {width: 900, height: 700}});
  t.after(() => context.close());
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  const form = `<form data-collaboration-hub="/hub" data-collaboration-cell="cell1" data-collaboration-path="file.go" data-collaboration-edit-event="edit" data-collaboration-update-event="cell:update" data-collaboration-cursor-event="presence:cursor" data-collaboration-focus-event="presence:focus" ${binary ? 'data-collaboration-binary-splices="true"' : ''}><div><textarea name="content">A</textarea></div></form>`;
  await page.setContent(`<!doctype html><main>${form}</main>`);
  await page.evaluate(() => {
    window.__server = {content: 'A', revision: 0, messages: []};
    window.__sockets = [];
    window.WebSocket = class {
      static OPEN = 1;
      constructor(url) {
        this.url = url; this.readyState = 0; this.listeners = {};
        window.__sockets.push(this);
        setTimeout(() => { if (this.readyState === 0) { this.readyState = 1; this.emit('open', {}); } }, 0);
      }
      addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
      emit(type, event) { for (const fn of this.listeners[type] || []) fn(event); }
      deliver() {
        this.emit('message', {data: JSON.stringify({event: 'cell:update', data: {id: 'cell1', revision: window.__server.revision, files: [{path: 'file.go', content: window.__server.content}]}})});
      }
      send(data) {
        window.__server.messages.push(data);
        if (typeof data === 'string') {
          const message = JSON.parse(data);
          if (message.event === 'edit') { window.__server.content = message.data.content; }
        } else {
          const view = new DataView(data);
          const pathLength = view.getUint16(4), index = view.getUint32(10), deleted = view.getUint32(14), insertLength = view.getUint32(18);
          const inserted = new TextDecoder().decode(new Uint8Array(data, 22 + pathLength, insertLength));
          const runes = Array.from(window.__server.content);
          runes.splice(index, deleted, ...Array.from(inserted));
          window.__server.content = runes.join('');
        }
        window.__server.revision++;
        setTimeout(() => this.deliver(), 0);
      }
      close() { this.readyState = 3; this.emit('close', {}); }
    };
  });
  await page.addScriptTag({content: collabScript});
  await page.waitForFunction(() => window.__sockets.length >= 1 && window.__sockets[0].readyState === 1);
  return page;
}

browserTest('edits made while disconnected flush on reconnect in text and binary modes', async t => {
  for (const binary of [false, true]) {
    const page = await mountCollab(t, binary);
    await page.evaluate(() => {
      const socket = window.__sockets[0];
      socket.readyState = 0;
      const node = document.querySelector('textarea');
      node.focus();
      node.setSelectionRange(1, 1);
      node.value = 'AB';
      node.dispatchEvent(new Event('input', {bubbles: true}));
    });
    await page.waitForTimeout(200);
    await page.evaluate(() => {
      const socket = window.__sockets[0];
      socket.emit('message', {data: JSON.stringify({event: 'cell:update', data: {id: 'cell1', revision: 1, files: [{path: 'file.go', content: 'A'}]}})});
      socket.readyState = 1;
      socket.emit('open', {});
    });
    await page.waitForFunction(() => window.__server.content === 'AB', null, {timeout: 10000});
  }
});

browserTest('collaboration script mounts each form once and disposes removed forms', async t => {
  const page = await mountCollab(t, false);
  await page.evaluate(() => {
    const extra = document.querySelector('form').cloneNode(true);
    extra.querySelector('textarea').value = 'A';
    document.querySelector('main').appendChild(extra);
  });
  await page.addScriptTag({content: collabScript});
  await page.addScriptTag({content: collabScript});
  await page.waitForFunction(() => window.__sockets.length >= 2, null, {timeout: 10000});
  await page.evaluate(() => {
    const node = document.querySelectorAll('textarea')[0];
    node.focus();
    node.setSelectionRange(1, 1);
    node.value = 'AB';
    node.dispatchEvent(new Event('input', {bubbles: true}));
  });
  await page.waitForFunction(() => window.__server.messages.filter(m => typeof m === 'string' && JSON.parse(m).event === 'edit').length === 1, null, {timeout: 10000});
  await page.evaluate(() => document.querySelectorAll('form')[1].remove());
  await page.waitForFunction(() => window.__sockets.length >= 2 && window.__sockets[1].readyState === 3, null, {timeout: 10000});
  const socketCount = await page.evaluate(() => window.__sockets.length);
  await page.evaluate(() => window.dispatchEvent(new Event('pageshow')));
  await page.waitForTimeout(300);
  assert.equal(await page.evaluate(() => window.__sockets.length), socketCount);
});

browserTest('persisted pagehide and pageshow restore collaboration and code intelligence', async t => {
  const page = await mountCollab(t, false);
  await page.evaluate(() => {
    const hide = new Event('pagehide');
    Object.defineProperty(hide, 'persisted', {value: true});
    window.dispatchEvent(hide);
  });
  assert.equal(await page.evaluate(() => window.__sockets[0].readyState), 3);
  await page.evaluate(() => {
    const show = new Event('pageshow');
    Object.defineProperty(show, 'persisted', {value: true});
    window.dispatchEvent(show);
  });
  await page.waitForFunction(() => window.__sockets.length === 2 && window.__sockets[1].readyState === 1, null, {timeout: 10000});
  await page.evaluate(() => {
    const node = document.querySelector('textarea');
    node.value = 'AB';
    node.dispatchEvent(new Event('input', {bubbles: true}));
  });
  await page.waitForFunction(() => window.__server.content === 'AB', null, {timeout: 10000});

  const {page: intelPage, textarea} = await mount(t, 'alpha');
  await intelPage.evaluate(() => {
    window.__analysisCalls = 0;
    window.fetch = async () => {
      window.__analysisCalls++;
      return new Response(JSON.stringify({highlights: [{startByte: 0, endByte: 5, capture: 'restored'}]}), {status: 200});
    };
    document.querySelector('form').dataset.codeIntelligenceServer = '/analyze';
  });
  await intelPage.addScriptTag({content: intelligenceScript});
  await intelPage.waitForFunction(() => window.__analysisCalls >= 1, null, {timeout: 10000});
  const before = await intelPage.evaluate(() => window.__analysisCalls);
  await intelPage.evaluate(() => {
    const hide = new Event('pagehide');
    Object.defineProperty(hide, 'persisted', {value: true});
    window.dispatchEvent(hide);
    const show = new Event('pageshow');
    Object.defineProperty(show, 'persisted', {value: true});
    window.dispatchEvent(show);
  });
  await intelPage.waitForFunction(expected => window.__analysisCalls > expected, before, {timeout: 10000});
  await select(textarea, 5);
  await intelPage.keyboard.type('!');
  await intelPage.waitForFunction(expected => window.__analysisCalls > expected + 1, before, {timeout: 10000});
});

browserTest('a mood choice shows its icon, and a suggestion cannot blank the dropdown', async t => {
  const icon = '/moods/calm.svg';
  const {page} = await mount(t, 'note', {surface: 'publishing', formAttrs: 'data-metadata-url="https://editor.test/metadata"', extraHTML: `
    <select name="mood"><option value="">none</option>
      <option value="calm" data-icon="${icon}" data-anim="mood-dream">Calm</option></select>
    <img id="editor-mood-preview" class="editor-mood-preview" alt="" hidden>
    <button type="button" data-metadata-action="mood">Suggest</button>`});
  const state = () => page.evaluate(() => {
    const image = document.querySelector('#editor-mood-preview');
    return {mood: document.querySelector('[name=mood]').value, icon: image.getAttribute('src'), className: image.className, hidden: image.hidden};
  });
  const suggest = async mood => {
    await page.evaluate(mood => { window.__asked = 0; window.fetch = async () => { window.__asked++; return Response.json({suggestedMood: mood}); }; }, mood);
    await page.click('[data-metadata-action]');
    await page.waitForFunction(() => window.__asked === 1);
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve)));
  };
  const calm = {mood: 'calm', icon, className: 'editor-mood-preview mood-dream', hidden: false};
  await suggest('calm');
  assert.deepEqual(await state(), calm);
  await suggest('unknown');
  assert.deepEqual(await state(), calm);
  await page.selectOption('[name=mood]', '');
  assert.deepEqual(await state(), {mood: '', icon: null, className: 'editor-mood-preview', hidden: true});
  await page.evaluate(() => { document.querySelector('[name=mood]').value = 'calm'; window.dispatchEvent(new Event('pageshow')); });
  assert.deepEqual(await state(), calm);
});
