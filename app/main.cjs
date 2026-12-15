const { app, BrowserWindow, Menu, Tray, screen, ipcMain, dialog, nativeImage, session } = require('electron');
const fs = require('node:fs/promises');
const { appendFileSync } = require('node:fs');
const { setTimeout: delay } = require('node:timers/promises');
const path = require('node:path');
const { readPack } = require('./packs.cjs');
const { planPlayback } = require('./playback.js');

const bundled = app.isPackaged ? path.join(process.resourcesPath, 'pet-pack') :
  path.join(__dirname, '..', process.env.PET_LOCAL_ART === '1' ? 'private-assets/pet-pack-v1.1' : 'demo-pack');
const smokePath = process.env.DESKTOP_PET_SMOKE_FILE ||
  process.argv.find(arg => arg.startsWith('--smoke-file='))?.slice('--smoke-file='.length);
function trace(phase) {
  if (smokePath) appendFileSync(smokePath + '.trace', new Date().toISOString() + ' ' + phase + '\n');
}
trace('main script');
const localBrand = path.basename(process.execPath, path.extname(process.execPath)) === 'MomongaDesktopPet' ||
  (!app.isPackaged && process.env.PET_LOCAL_ART === '1');
const momongaEdition = app.isPackaged && require('../package.json').bundledPetPack === 'momonga';
const appFolder = localBrand ? 'MomongaDesktopPet' : 'DesktopPetPlayer';
const smokeProfile = process.argv.find(arg => arg.startsWith('--smoke-profile='))?.slice('--smoke-profile='.length);
const profile = smokePath ?
  (smokeProfile && path.isAbsolute(smokeProfile) ? smokeProfile : path.join(path.dirname(smokePath), 'smoke-profile')) :
  path.join(app.getPath('appData'), appFolder);
app.setName(localBrand ? '飞鼠桌宠' : 'Desktop Pet Player');
app.setPath('userData', profile);
if (process.platform === 'win32') app.setAppUserModelId(localBrand ? 'BitCrowder.MomongaDesktopPet' : 'BitCrowder.DesktopPetPlayer');
if (process.platform === 'darwin') app.dock?.hide();

const { catalogFor, makeRoamer, planTravel } = require('./roaming.cjs');
const { square, place, canvasPoint } = require('./geometry.cjs');
const roamer = makeRoamer();
const sizes = [128, 176, 224];
const defaults = { size: 176, top: true, roam: true };
let settings = { ...defaults };
let win;
let tray;
let activePack;
let packToken = 0;
let loading;
let importing = false;
let nearbyBefore = false;
let motion;
let pressed;
let click;
let hit = false;
let ignoring = true;
let automaticAction = false;
let resizeTimer;
let geometryBusy = false;
let offset = { x: 0, y: 0 };
let lastCursor;
const peekCooldown = 45000;
let lastPeek = -Infinity;
let hover;
let menuOpen = false;
let restAfter = Date.now() + 60000;
let lastScreenCursor;
let nextRoamAt = Date.now() + roamer.delay('start');
let nextPeekAt = Date.now() + 2000;
let current = 'idle';
let endsAt = null;
let activeCustomPack = null;
let sampleRequest;
let sampleToken = 0;
let writeQueue = Promise.resolve();
let desktopTimer;
let constrainDisplay;
let stopping = false;
let quitRequested = false;
let quitReady = false;
let smokeResult;

function desktopReady() {
  return !stopping && win && !win.isDestroyed() && win.webContents?.isDestroyed() === false;
}

function stopDesktop() {
  if (stopping) return;
  stopping = true;
  clearInterval(desktopTimer);
  clearTimeout(resizeTimer);
  resizeTimer = null;
  clearTimeout(click);
  desktopTimer = click = pressed = motion = null;
  if (constrainDisplay) {
    screen.off('display-removed', constrainDisplay);
    screen.off('display-metrics-changed', constrainDisplay);
    constrainDisplay = null;
  }
  loading?.done('桌宠正在退出');
  if (tray && !tray.isDestroyed()) tray.destroy();
  tray = null;
}

function startDesktopTimer() {
  desktopTimer = setInterval(() => {
    if (!desktopReady()) return;
    const now = Date.now();
    advancePlayback(now);
    updateCursor(now);
    behaviors(now);
  }, 25).unref();
}

function save() {
  const payload = JSON.stringify(settings);
  writeQueue = writeQueue.catch(console.error).then(async () => {
    const file = path.join(profile, 'settings.json');
    await fs.writeFile(file + '.tmp', payload);
    await fs.rename(file + '.tmp', file);
  });
  return writeQueue;
}

function currentBox() {
  const { x, y } = win.getBounds();
  return { x: x + offset.x, y: y + offset.y, width: settings.size, height: settings.size };
}

function positionPet(position, area = screen.getDisplayMatching({ ...position, width: settings.size, height: settings.size }).workArea) {
  if (!desktopReady() || geometryBusy) return;
  geometryBusy = true;
  try {
    const display = screen.getDisplayMatching(area);
    const next = place(win, position, settings.size, area, display);
    if (next.x !== offset.x || next.y !== offset.y) {
      offset = next;
      win.webContents.send('pet:offset', offset);
    }
  } finally {
    geometryBusy = false;
  }
}

// Correct delayed size changes (e.g. a DPI notification arriving after a
// drag). Coalesce the native messages, and never overwrite a newer choice.
function settleSize() {
  if (!desktopReady() || resizeTimer) return;
  const b = win.getBounds();
  if (b.width === settings.size && b.height === settings.size) return;
  resizeTimer = setTimeout(() => {
    if (desktopReady()) positionPet(currentBox());
    resizeTimer = null;
  }, 32);
}

function placeDefault() {
  const near = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  positionPet({ x: near.x + near.width - settings.size - 20, y: near.y + near.height - settings.size - 14 }, near);
}

function chooseSize(size, persist = true) {
  if (!desktopReady() || !sizes.includes(size)) return;
  if (motion) play('idle');
  const b = currentBox();
  settings.size = size;
  win.webContents.send('pet:size', size);
  positionPet({ x: b.x + Math.round((b.width - size) / 2), y: b.y + b.height - size });
  settleSize();
  if (persist) { activity(); remember(); }
}

function remember() {
  if (!desktopReady()) return;
  const { x, y } = currentBox();
  settings.position = { x, y };
  void save().catch(console.error);
}

function refreshIgnore() {
  if (!desktopReady()) return;
  const next = !hit && !pressed;
  if (next === ignoring) return;
  ignoring = next;
  win.setIgnoreMouseEvents(ignoring, { forward: true });
}

function beginPointer(cursor, now = Date.now()) {
  if (pressed || importing) return;
  activity();
  const { x, y } = currentBox();
  const secondClick = Boolean(click);
  clearTimeout(click);
  click = null;
  pressed = { x, y, cursor, startedAt: now, dragging: false, secondClick };
  motion = null;
  win.webContents.send('pet:freeze');
  refreshIgnore();
}

function movePointer(cursor) {
  const dx = cursor.x - pressed.cursor.x;
  const dy = cursor.y - pressed.cursor.y;
  if (Math.hypot(dx, dy) >= 5) pressed.dragging = true;
  if (!pressed.dragging) return;
  positionPet({ x: pressed.x + dx, y: pressed.y + dy }, screen.getDisplayNearestPoint(cursor).workArea);
}

function scheduleClick() {
  click = setTimeout(() => { click = null; play('act-cute'); }, 275);
}

function endPointer(cancelled = false, now = Date.now()) {
  if (!desktopReady() || !pressed) return;
  const { dragging, startedAt, secondClick } = pressed;
  pressed = null;
  const pausedFor = Math.max(0, now - startedAt);
  if (endsAt !== null) endsAt += pausedFor;
  win.webContents.send('pet:resume', pausedFor);
  refreshIgnore();
  if (dragging || cancelled) {
    activity(now);
    clearTimeout(click);
    click = null;
    if (dragging) {
      positionPet(currentBox());
      settleSize();
      if (!smokePath) remember();
    }
    return;
  }
  if (secondClick) play('tantrum-roll');
  else scheduleClick();
}

function updateCursor(now) {
  if (!desktopReady() || !win.isVisible() || !activePack) return;
  const cursor = screen.getCursorScreenPoint();
  if (pressed) movePointer(cursor);
  const bounds = win.getBounds();
  const local = canvasPoint({ x: cursor.x - offset.x, y: cursor.y - offset.y }, bounds, settings.size);
  if (!lastCursor || lastCursor.x !== local.x || lastCursor.y !== local.y) {
    lastCursor = local;
    win.webContents.send('pet:cursor', local);
  }
  const nearby = local.x > -0.15 && local.x < 1.15 && local.y > -0.1 && local.y < 1.15;
  const cursorMoved = lastScreenCursor && (cursor.x !== lastScreenCursor.x || cursor.y !== lastScreenCursor.y);
  const canReact = nearby && settings.roam && !pressed && !click && !menuOpen &&
    !importing && !loading && current === 'idle' && now >= nextPeekAt && now - lastPeek >= peekCooldown;
  if (!canReact) hover = null;
  else if (!nearbyBefore && cursorMoved) hover = { ...cursor, since: now, entered: now };
  else if (hover && now - hover.entered > 2500) hover = null;
  else if (hover && Math.hypot(cursor.x - hover.x, cursor.y - hover.y) > 5) {
    hover = { ...cursor, since: now, entered: hover.entered };
  }
  // An actual approach followed by a pause, not a fly-by or a pet moving
  // under a stationary pointer. Holding still cannot retrigger this.
  if (hover && now - hover.since >= 650) {
    hover = null;
    roamer.interacted('sneaky-peek');
    play('sneaky-peek', { flip: local.x < 0.5, now, automatic: true });
  }
  nearbyBefore = nearby;
  lastScreenCursor = cursor;
}

function play(id, { flip = false, direction, automatic = false, now = Date.now() } = {}) {
  const item = activePack?.animations[id];
  if (!desktopReady() || !item) return;
  settleSize();
  const { duration, repeatFrames } = planPlayback(id, item);
  motion = null;
  automaticAction = automatic;
  if (id === 'sneaky-peek') lastPeek = now;
  if (!automatic) roamer.interacted(id, direction);
  current = id;
  endsAt = duration === null ? null : now + duration;
  if (!pressed && (id === 'glide' || id === 'tiny-steps')) {
    const box = currentBox();
    const area = screen.getDisplayMatching(box).workArea;
    const bounds = square(box, settings.size, area);
    positionPet(bounds, area);
    const travel = planTravel({ id, direction, automatic, facing: item.facing, bounds, area });
    flip = travel.flip;
    motion = { id, bounds, area, endX: travel.endX, endY: travel.endY, start: now, duration };
  }
  win.webContents.send('pet:animate', { id, flip, repeatFrames, duration, startedAt: now });
}

function advancePlayback(now) {
  if (pressed) return;
  if (motion) {
    const { id, bounds, area, endX, endY, start, duration } = motion;
    let progress = Math.min(1, Math.max(0, (now - start) / duration));
    if (id === 'glide') {
      // The sprite already rises and lands on its own ground line. A native
      // vertical arc would apply the same movement twice.
      const delays = activePack.animations.glide.frameDurationsMs;
      const leadIn = delays[0];
      const leadOut = delays.at(-1);
      if (delays.length > 2 && duration > leadIn + leadOut) {
        progress = Math.min(1, Math.max(0, (now - start - leadIn) / (duration - leadIn - leadOut)));
      }
      progress = progress * progress * (3 - 2 * progress);
    }
    positionPet({
      x: bounds.x + (endX - bounds.x) * progress,
      y: bounds.y + (endY - bounds.y) * progress,
    }, area);
  }
  if (endsAt !== null && now >= endsAt) {
    if (motion) {
      positionPet({ x: motion.endX, y: motion.endY }, motion.area);
      settleSize();
      if (!smokePath) remember();
    }
    if (automaticAction) {
      nextRoamAt = Math.max(nextRoamAt, now + roamer.delay(current));
      nextPeekAt = Math.max(nextPeekAt, now + 3500);
    } else activity(now);
    play('idle', { now });
  }
}

function activity(now = Date.now(), reason = 'manual') {
  hover = null;
  nextRoamAt = now + roamer.delay(reason);
  nextPeekAt = now + (reason === 'start' ? 1800 : 12000);
  restAfter = now + 60000;
}

function setRoaming(value) {
  settings.roam = value;
  if (!value && (automaticAction || motion)) play('idle');
  activity(Date.now(), 'start');
}

function behaviors(now) {
  if (pressed || click || hover || menuOpen || importing || loading || !settings.roam || !win.isVisible() ||
      !activePack || current !== 'idle' || now < nextRoamAt) return;
  const bounds = currentBox();
  const peekAfter = lastPeek + peekCooldown;
  const action = roamer.next(activePack.animations, bounds, screen.getDisplayMatching(bounds).workArea,
    now >= restAfter, now >= peekAfter);
  // A blocked final action stays in the round. Only wait until the earliest
  // possible retry; never apply a nap timer to an unrelated reaction.
  nextRoamAt = action ? now : Math.min(...[restAfter, peekAfter].filter(t => t > now), now + 10000);
  if (action) play(action.id, { ...action, now });
}

function playFromMenu(action) {
  clearTimeout(click);
  click = null;
  showPet();
  activity();
  play(action.id, action);
}

function showPet() {
  if (desktopReady() && !win.isVisible()) win.showInactive();
}

function menuItems() {
  return [
    { label: win.isVisible() ? '隐藏桌宠' : '显示桌宠', click: () => win.isVisible() ? win.hide() : showPet() },
    { label: '播放动作', submenu: catalogFor(activePack?.animations, momongaEdition || localBrand)
      .map(action => ({ label: action.label, click: () => playFromMenu(action) })) },
    { type: 'separator' },
    { label: '总在最前', type: 'checkbox', checked: settings.top, click: item => {
      settings.top = item.checked;
      win.setAlwaysOnTop(settings.top);
      void save();
    } },
    { label: '自由活动', type: 'checkbox', checked: settings.roam, click: item => {
      setRoaming(item.checked);
      void save();
    } },
    { label: '大小', submenu: sizes.map((size, index) => ({
      label: ['小', '中', '大'][index], type: 'radio', checked: settings.size === size,
      click: () => chooseSize(size),
    })) },
    { label: '复位到屏幕右下角', click: () => { motion = null; play('idle'); placeDefault(); remember(); showPet(); } },
    { label: '导入角色包…', click: () => { void importPack(); } },
    { label: '恢复内置角色', enabled: Boolean(settings.customPack), click: () => { void selectInstalledPack(); } },
    ...(isStoredPack(settings.previousCustomPack) && settings.previousCustomPack !== settings.customPack ? [
      { label: '切回升级前的角色', click: () => { void selectInstalledPack(settings.previousCustomPack); } },
    ] : []),
    { type: 'separator' },
    { label: '退出', click: () => app.quit() },
  ];
}

function desktopMenu() {
  const menu = Menu.buildFromTemplate(menuItems());
  menu.on('menu-will-show', () => {
    menuOpen = true;
    hover = null;
    clearTimeout(click);
    click = null;
  });
  menu.on('menu-will-close', () => {
    menuOpen = false;
    if (desktopReady() && nextRoamAt <= Date.now()) activity();
  });
  return menu;
}

function popup() {
  if (!desktopReady()) return;
  activity();
  desktopMenu().popup({ window: win });
}

function sendPack(pack) {
  if (!desktopReady()) return Promise.reject(Error('桌宠窗口已关闭'));
  const token = ++packToken;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { loading = null; reject(Error('角色素材读取超时')); }, 20000);
    loading = { token, done(error) {
      clearTimeout(timer);
      loading = null;
      if (error) reject(Error(error));
      else resolve();
    } };
    win.webContents.send('pet:pack', { ...pack, token, size: settings.size });
  });
}

async function storePack(candidate) {
  const folder = await fs.mkdtemp(path.join(profile, 'pack-'));
  const manifest = { version: 1, animations: {} };
  for (const [id, { source, ...item }] of Object.entries(candidate.animations)) {
    const filename = id + path.extname(item.file);
    manifest.animations[id] = { ...item, file: filename };
    await fs.writeFile(path.join(folder, filename), Buffer.from(source.split(',')[1], 'base64'));
  }
  await fs.writeFile(path.join(folder, 'manifest.json'), JSON.stringify(manifest));
  return path.basename(folder);
}

function isStoredPack(folder) {
  return typeof folder === 'string' && /^pack-[A-Za-z0-9]+$/.test(folder);
}

async function activateBundledMomonga() {
  const candidate = await readPack(bundled);
  await sendPack(candidate);
  const original = settings;
  const next = { ...settings, bundledMomongaActivated: true };
  if (isStoredPack(next.customPack)) next.previousCustomPack = next.customPack;
  delete next.customPack;
  settings = next;
  try {
    await save();
  } catch (error) {
    settings = original;
    throw error;
  }
  activePack = candidate;
}

async function importPack() {
  if (importing) return;
  importing = true;
  let oldPack = activePack;
  try {
    const result = await dialog.showOpenDialog({ title: '选择角色包的 manifest.json',
      properties: ['openFile'], filters: [{ name: '角色清单', extensions: ['json'] }] });
    if (result.canceled || !desktopReady()) return;
    if (path.basename(result.filePaths[0]) !== 'manifest.json') throw Error('请选择 manifest.json');
    const candidate = await readPack(path.dirname(result.filePaths[0]));
    const folder = await storePack(candidate);
    await sendPack(candidate);
    const previous = settings.customPack;
    settings.customPack = folder;
    try {
      await save();
    } catch (error) {
      settings.customPack = previous;
      throw error;
    }
    activePack = candidate;
    activeCustomPack = folder;
    oldPack = null;
    showPet();
    play('idle');
  } catch (error) {
    if (!desktopReady()) return;
    if (oldPack) await sendPack(oldPack).catch(console.error);
    if (desktopReady()) dialog.showErrorBox('无法导入角色包', error.message);
  } finally {
    importing = false;
  }
}

async function selectInstalledPack(folder = null) {
  if (importing) return;
  importing = true;
  const original = settings.customPack;
  const previousPack = activePack;
  try {
    const candidate = await readPack(folder ? path.join(profile, folder) : bundled);
    await sendPack(candidate);
    if (folder) settings.customPack = folder;
    else delete settings.customPack;
    await save();
    activePack = candidate;
    activeCustomPack = folder;
    showPet();
    play('idle');
  } catch (error) {
    if (original) settings.customPack = original;
    else delete settings.customPack;
    if (previousPack && desktopReady()) await sendPack(previousPack).catch(console.error);
    if (desktopReady()) dialog.showErrorBox('无法切换角色', error.message);
  } finally { importing = false; }
}

function bind(name, handler) {
  ipcMain.on(`pet:${name}`, (event, payload) => {
    if (desktopReady() && event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame) handler(payload);
  });
}

function sample(now) {
  const token = ++sampleToken;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('等待动画回执超时')), 5000);
    sampleRequest = { token, done(value) { clearTimeout(timer); resolve(value); } };
    win.webContents.send('pet:sample', { now, token });
  });
}

// On Windows, getBounds returns an enclosing DIP rectangle. For example,
// wrapping 623 physical pixels at 175% can yield ceil(356.00003). During
// installer QA only, ask the parent test to measure this exact HWND before
// advancing. No helper process runs in the distributed player.
let nativeSamples = 0;
let roundedSamples = 0;
async function checkPlayback() {
  const originalBounds = currentBox();
  const start = Date.now();
  if (!win.isVisible()) throw Error('悬浮窗未正常显示');
  setRoaming(false);
  behaviors(start + 120000);
  if ((await sample(start)).id !== 'idle') throw Error('关闭自由活动后仍在自动播放');
  setRoaming(true);
  const choices = catalogFor(activePack.animations, true).filter(a => a.id !== 'idle');
  const seen = new Map();
  for (let i = 0; i < choices.length; ++i) {
    const scheduled = nextRoamAt;
    behaviors(scheduled);
    const chosen = (await sample(scheduled)).id;
    if (chosen === 'idle' || !endsAt) throw Error('自由活动未播放或无结束时间');
    seen.set(chosen, (seen.get(chosen) || 0) + 1);
    advancePlayback(endsAt);
    if (current !== 'idle') throw Error('自动动作结束后未恢复待机');
  }
  for (const { id } of choices) {
    if (seen.get(id) !== choices.filter(a => a.id === id).length) throw Error('自由活动遗漏动作 ' + id);
  }
  behaviors(nextRoamAt);
  setRoaming(false);
  if ((await sample(Date.now())).id !== 'idle' || motion) throw Error('关闭自由活动后未恢复待机');
  positionPet(originalBounds);
  const nativeProbe = process.platform === 'win32' && process.argv.includes('--verify-physical-size');
  let measuredAt = '';
  async function assertSize(size, label, force = false) {
    const b = win.getBounds();
    const exact = b.width === size && b.height === size;
    if (exact && (!force || !nativeProbe)) return;
    if (!nativeProbe || Math.abs(b.width - size) > 1 || Math.abs(b.height - size) > 1) {
      throw Error(label + ' 原生尺寸异常 ' + JSON.stringify(b) + ' 预期 ' + size);
    }
    const key = JSON.stringify(b);
    if (!force && key === measuredAt) return;
    const scale = screen.getDisplayMatching(b).scaleFactor;
    const expected = Math.round(size * scale);
    const request = smokePath + '.measure';
    const reply = smokePath + '.pixels';
    const hwnd = win.getNativeWindowHandle().readBigUInt64LE().toString();
    await fs.writeFile(request + '.tmp', hwnd);
    await fs.rename(request + '.tmp', request);
    const timeout = Date.now() + 12000;
    let value;
    for (;;) {
      try { value = await fs.readFile(reply, 'utf8'); break; }
      catch (e) {
        if (e.code !== 'ENOENT' || Date.now() >= timeout) throw Error('Windows pixel measurement timed out: ' + e.message);
        await delay(5);
      }
    }
    await fs.unlink(reply);
    if (value !== expected + 'x' + expected) {
      throw Error(label + ' Windows pixels ' + value + ' expected ' + expected + 'x' + expected + ' for ' + key);
    }
    const css = await sample(Date.now());
    if (css.cssWidth !== size || css.cssHeight !== size || !css.square) throw Error(label + ' 画布尺寸变化');
    measuredAt = key;
    nativeSamples++;
    if (!exact) roundedSamples++;
  }
  for (const side of sizes) {
    chooseSize(side, false);
    const area = screen.getDisplayMatching(currentBox()).workArea;
    positionPet({ x: area.x + Math.round((area.width - side) / 2), y: area.y + 20 }, area);
    await delay(50);
    for (const action of choices.filter(a => a.direction || a.id === 'glide')) {
      const entry = menuItems().find(item => item.label === '播放动作').submenu.find(a => a.label === action.label);
      entry.click();
      const { start: t0, endX, endY, bounds } = motion;
      const t1 = endsAt;
      const first = await sample(t0);
      if (action.direction && Math.sign(endX - bounds.x) !== action.direction) throw Error('菜单方向错误');
      if (first.id !== action.id || first.cssWidth !== side || first.cssHeight !== side || !first.square) throw Error('画布异常 ' + JSON.stringify(first));
      for (let t = t0; t < t1; t += 25) {
        advancePlayback(t);
        await assertSize(side, action.label, t === t0);
      }
      advancePlayback(t1);
      await delay(45);
      const landed = await sample(t1 + 45);
      const actual = win.getBounds();
      const b = { x: actual.x + landed.dx, y: actual.y + landed.dy };
      await assertSize(side, action.label + '结束', true);
      if (landed.id !== 'idle' || landed.cssWidth !== side || landed.cssHeight !== side ||
          !Number.isFinite(b.x + b.y) || Math.abs(b.x - endX) > 1 || Math.abs(b.y - endY) > 1) throw Error('移动终点异常 ' + JSON.stringify({ b, endX, endY, landed }));
    }
  }
  chooseSize(originalBounds.width, false);
  positionPet(originalBounds);
  for (const id of Object.keys(activePack.animations)) {
    play(id, { now: start });
    const initial = await sample(start);
    if (initial.id !== id || !initial.square || !initial.aspectRatioPreserved) throw Error(`动作启动或比例错误：${id}`);
    const end = endsAt;
    const travel = motion;
    if (end !== null) {
      advancePlayback(end - 1);
      const last = await sample(end - 1);
      if (last.id !== id || last.frame !== activePack.animations[id].frameDurationsMs.length - 1) throw Error(`动作提前结束：${id}`);
      advancePlayback(end);
      const after = await sample(end);
      if (after.id !== 'idle') throw Error(`动作未恢复待机：${id}`);
    } else play('idle', { now: start });
    await assertSize(originalBounds.width, id);
    const { x, y } = currentBox();
    if (travel && (Math.abs(x - travel.endX) > 1 || Math.abs(y - travel.endY) > 1)) throw Error(`移动未在原高度完成：${id}`);
  }

  play('glide');
  const cursor = screen.getCursorScreenPoint();
  const before = win.getBounds();
  const area = screen.getDisplayMatching(before).workArea;
  const direction = before.x - area.x > 24 ? -1 : 1;
  const hold = Date.now();
  scheduleClick();
  beginPointer(cursor, hold);
  if (click) throw Error('拖动时仍存在待处理的单击');
  const frozen = await sample(hold);
  if (frozen.id !== 'glide') throw Error('按住时切换了动作');
  movePointer({ x: cursor.x + 24 * direction, y: cursor.y });
  advancePlayback(hold + 5000);
  const dragged = await sample(hold + 5000);
  const moved = win.getBounds();
  await assertSize(originalBounds.width, '拖动', true);
  if (moved.x === before.x ||
      dragged.id !== frozen.id || dragged.frame !== frozen.frame || !dragged.square) throw Error('拖动改变了画面或尺寸');
  endPointer(false, hold + 5000);
  play('idle');

  win.hide();
  if (win.isVisible()) throw Error('无法隐藏桌宠');
  showPet();
  if (!win.isVisible()) throw Error('无法恢复桌宠');
}

async function finishSmoke(error, hashes = {}) {
  const checks = [];
  trace('smoke finish: ' + (error || 'renderer succeeded'));
  const originalPosition = settings.position;
  const originalRoaming = settings.roam;
  try {
    if (!error) {
      await checkPlayback();
      checks.push('offline-pack-decode', 'alpha-in-every-frame', 'distinct-animation-frames',
        'all-menu-actions', 'window-show-hide', 'fixed-aspect-and-canvas', 'motion-lands-before-idle',
        'all-actions-return-to-idle', 'run-cycle-completes', 'roaming-toggle', 'drag-keeps-pose-and-size',
        'fixed-size-all-motion-ticks', 'both-walk-directions', 'all-roaming-actions');
    }
  } catch (failure) {
    error = failure.message;
  }
  settings.position = originalPosition;
  settings.roam = originalRoaming;
  smokeResult = { ok: !error, error, pack: momongaEdition ? 'momonga' : localBrand ? 'local' : 'demo',
    nativeSamples, roundedSamples, displayScale: desktopReady() ? screen.getDisplayMatching(currentBox()).scaleFactor : null,
    customPack: activeCustomPack, previousCustomPack: settings.previousCustomPack ?? null, size: desktopReady() ? win.getBounds().width : null,
    animations: Object.keys(hashes), checks };
  if (error) {
    await fs.writeFile(smokePath, JSON.stringify(smokeResult, null, 2));
    stopDesktop();
    app.exit(1);
    return;
  }

  // Run real polling and queue a real menu interaction before testing Exit.
  startDesktopTimer();
  play('glide');
  await delay(85);
  scheduleClick();
  if (!desktopTimer || !click || !motion) throw Error('未能准备退出回归测试');
  menuItems().at(-1).click();

}

async function launch() {
  trace('app ready');
  await fs.mkdir(profile, { recursive: true });
  try {
    const raw = JSON.parse(await fs.readFile(path.join(profile, 'settings.json'), 'utf8'));
    settings = { ...defaults, ...raw };
    if (!sizes.includes(settings.size)) settings.size = defaults.size;
    settings.top = settings.top !== false;
    settings.roam = settings.roam !== false;
  } catch (error) {
    if (error.code !== 'ENOENT') console.error(error.message);
  }
  trace('create window');
  win = new BrowserWindow({
    width: settings.size, height: settings.size, show: false, transparent: true,
    frame: false, hasShadow: false, thickFrame: false, resizable: false, movable: false,
    maximizable: false, fullscreenable: false,
    focusable: false, skipTaskbar: true, alwaysOnTop: settings.top,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true, sandbox: true, nodeIntegration: false, devTools: false,
    },
  });
  win.once('closed', () => {
    stopDesktop();
    win = null;
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  win.setIgnoreMouseEvents(true, { forward: true });
  win.on('resize', settleSize);
  placeDefault();
  if (Number.isFinite(settings.position?.x) && Number.isFinite(settings.position?.y)) {
    positionPet(settings.position);
  }

  bind('loaded', ({ token, error }) => { if (loading?.token === token) loading.done(error); });
  bind('hit', value => { hit = value === true; refreshIgnore(); });
  bind('pointer-down', () => { if (hit) beginPointer(screen.getCursorScreenPoint()); });
  bind('pointer-up', () => {
    if (pressed) movePointer(screen.getCursorScreenPoint());
    endPointer();
  });
  bind('pointer-cancel', () => endPointer(true));
  bind('menu', popup);
  if (smokePath) {
    bind('sampled', result => {
      if (sampleRequest?.token === result.token) sampleRequest.done(result);
    });
    bind('verified', ({ hashes, error }) => {
      void finishSmoke(error, hashes).catch(async failure => {
        trace(failure.stack);
        stopDesktop();
        app.exit(1);
      });
    });
  }

  trace('load window');
  win.webContents.on('render-process-gone', (_event, details) => trace('renderer gone ' + details.reason));
  await win.loadFile(path.join(__dirname, 'index.html'));
  if (!desktopReady()) return;
  win.webContents.setZoomFactor(1);
  await win.webContents.setVisualZoomLevelLimits(1, 1);
  if (!desktopReady()) return;
  trace('window loaded');
  if (momongaEdition && settings.bundledMomongaActivated !== true) {
    try {
      await activateBundledMomonga();
    } catch (error) {
      if (stopping) return;
      console.error('无法启用新版飞鼠，继续使用原选项', error.message);
    }
  }
  if (!activePack && isStoredPack(settings.customPack)) {
    try {
      const candidate = await readPack(path.join(profile, settings.customPack));
      await sendPack(candidate);
      activePack = candidate;
      activeCustomPack = settings.customPack;
    } catch (error) {
      if (stopping) return;
      delete settings.customPack;
      await save();
      if (!smokePath) dialog.showErrorBox('自定义角色读取失败，已使用内置角色', error.message);
    }
  }
  if (!activePack) {
    activePack = await readPack(bundled);
    await sendPack(activePack);
  }
  trace('pack loaded');
  const icon = nativeImage.createFromPath(path.join(__dirname, 'tray.png')).resize({ width: 16, height: 16 });
  trace('create tray');
  tray = new Tray(icon);
  trace('tray created');
  tray.setToolTip(app.getName());
  const refreshTray = () => {
    if (desktopReady() && tray) tray.setContextMenu(desktopMenu());
  };
  tray.on('click', () => {
    if (!desktopReady()) return;
    if (process.platform === 'darwin') popup();
    else {
      if (win.isVisible()) win.hide();
      else showPet();
    }
  });
  tray.on('right-click', refreshTray);
  win.on('show', () => { activity(Date.now(), 'start'); settleSize(); refreshTray(); });
  win.on('hide', () => {
    endPointer(true);
    if (desktopReady() && activePack) play('idle');
    clearTimeout(click);
    click = null;
    refreshTray();
  });
  refreshTray();
  showPet();
  play('idle');
  constrainDisplay = () => {
    if (!desktopReady()) return;
    if (pressed) {
      movePointer(screen.getCursorScreenPoint());
      return;
    }
    if (motion) play('idle');
    positionPet(currentBox());
    settleSize();
    remember();
  };
  screen.on('display-removed', constrainDisplay);
  screen.on('display-metrics-changed', constrainDisplay);
  if (!smokePath) startDesktopTimer();
  if (smokePath) {
    trace('verify renderer');
    win.webContents.send('pet:verify');
  }
}

if (!smokePath && !app.requestSingleInstanceLock()) app.quit();
else {
  app.on('before-quit', event => {
    if (quitReady) return;
    event.preventDefault();
    if (quitRequested) return;
    quitRequested = true;
    const hadPendingWork = Boolean(desktopTimer && click && constrainDisplay);
    stopDesktop();
    trace('before quit: desktop callbacks removed');
    void writeQueue.catch(console.error).then(async () => {
      if (smokeResult) {
        const cleanedUp = hadPendingWork && !desktopTimer && !click && !constrainDisplay && !tray;
        if (cleanedUp) smokeResult.checks.push('tray-quit-stops-callbacks');
        else {
          smokeResult.ok = false;
          smokeResult.error = '退出时没有正确结束桌面任务';
        }
        await fs.writeFile(smokePath, JSON.stringify(smokeResult, null, 2));
      }
    }).catch(console.error).finally(() => {
      quitReady = true;
      app.quit();
    });
  });
  if (smokePath) {
    app.once('will-quit', () => trace('will quit'));
    app.once('quit', () => trace('quit'));
  }
  app.on('second-instance', showPet);
  app.on('window-all-closed', () => app.quit());
  app.whenReady().then(launch).catch(async error => {
    trace('launch error ' + error.stack);
    if (stopping) return;
    if (smokePath) await finishSmoke(error.message);
    else {
      dialog.showErrorBox('桌宠启动失败', error.message);
      app.exit(1);
    }
  });
}
