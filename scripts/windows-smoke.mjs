import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { access, cp, copyFile, mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { release, tmpdir } from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

assert.equal(process.platform, 'win32', 'The installer check must run on Windows.');
const root = fileURLToPath(new URL('..', import.meta.url));
const { version } = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const personal = process.argv.includes('--private');
const supportedUpgrades = {
  '1.1.0': '1b755757323ea1ebd1d0d738c1e9c1b13548f0cddaa824338651d995b652b6b6',
  '1.1.1': 'fd46ea8ef0a219e707e2684ab9c60b7e374168cb2604ace3004805cf2afb1ac5',
};
const previousVersion = process.argv.find(arg => arg.startsWith('--upgrade-from-'))?.slice('--upgrade-from-'.length);
const upgrade = previousVersion !== undefined;
assert.ok(!upgrade || (!personal && version !== previousVersion && Object.hasOwn(supportedUpgrades, previousVersion)),
  'Upgrade verification requires a supported previous installer and a newer public build.');
const mode = personal ? 'private' : 'public';
const appId = personal ? 'MomongaDesktopPet' : 'DesktopPetPlayer';
const productName = personal ? 'Momonga Desktop Pet' : 'Desktop Pet Player';
const outputDir = path.join(root, 'dist', 'windows', mode);
const filename = `${appId}-Setup-${version}-x64.exe`;
const installer = path.join(outputDir, filename);
const installedDir = path.join(process.env.LOCALAPPDATA, 'Programs', appId);
const installedExe = path.join(installedDir, `${appId}.exe`);
const installedIcon = path.join(installedDir, 'resources', 'app', 'app', 'shortcut.ico');
const uninstaller = path.join(installedDir, 'Uninstall.exe');
const profile = path.join(process.env.APPDATA, appId);
const previousInstallerUrl = `https://github.com/BitCrowder/desktop-pet-player/releases/download/v${previousVersion}/DesktopPetPlayer-Setup-${previousVersion}-x64.exe`;
const previousInstallerSha = supportedUpgrades[previousVersion];
const execFileAsync = promisify(execFile);
let ownsTestProfile = false;

async function exists(filename) {
  try {
    await access(filename);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function run(executable, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { stdio: 'inherit', timeout: 90_000, ...options });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${path.basename(executable)} exited with code ${code ?? signal}.`));
    });
  });
}

async function assertWindowsX64(executable) {
  const file = await open(executable, 'r');
  try {
    const dosHeader = Buffer.alloc(64);
    assert.equal((await file.read(dosHeader, 0, dosHeader.length, 0)).bytesRead, dosHeader.length);
    assert.equal(dosHeader.toString('ascii', 0, 2), 'MZ', 'The installed program is missing its DOS header.');
    const peHeader = Buffer.alloc(6);
    const offset = dosHeader.readUInt32LE(0x3c);
    assert.equal((await file.read(peHeader, 0, peHeader.length, offset)).bytesRead, peHeader.length);
    assert.equal(peHeader.toString('ascii', 0, 4), 'PE\0\0', 'The installed program is missing its PE signature.');
    assert.equal(peHeader.readUInt16LE(4), 0x8664, 'The installed program is not a Windows x64 binary.');
  } finally {
    await file.close();
  }
}

async function sha256(filename) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(filename)) digest.update(chunk);
  return digest.digest('hex');
}

async function installedVersion() {
  return JSON.parse(await readFile(path.join(installedDir, 'resources', 'app', 'package.json'), 'utf8')).version;
}

async function installedShortcuts() {
  // Resolve Windows shell folders rather than assuming Desktop lives under USERPROFILE.
  const script = [
    '$shell = New-Object -ComObject WScript.Shell',
    "$knownFolders = @('DesktopDirectory', 'Programs')",
    '$links = foreach ($folder in $knownFolders) {',
    '  $filename = Join-Path ([Environment]::GetFolderPath($folder)) $env:PET_LINK_NAME',
    '  if (Test-Path -LiteralPath $filename) {',
    '    $link = $shell.CreateShortcut($filename)',
    '    [PSCustomObject]@{ filename = $filename; target = $link.TargetPath; icon = $link.IconLocation }',
    '  } else { [PSCustomObject]@{ filename = $filename; target = $null; icon = $null } }',
    '}',
    'ConvertTo-Json -InputObject @($links) -Compress',
  ].join('\n');
  const { stdout } = await execFileAsync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, PET_LINK_NAME: `${productName}.lnk` },
    timeout: 15_000,
  });
  return JSON.parse(stdout);
}

async function assertShortcutsInstalled() {
  await access(installedIcon);
  const expectedIcon = path.join(root, personal ? 'private-assets' : 'app', 'shortcut.ico');
  assert.equal(await sha256(installedIcon), await sha256(expectedIcon), 'The installed shortcut icon is not the intended icon.');
  const shortcuts = await installedShortcuts();
  assert.equal(shortcuts.length, 2);
  for (const { filename, target, icon } of shortcuts) {
    assert.ok(target, `The installer did not create ${filename}.`);
    assert.equal(path.normalize(target).toLowerCase(), installedExe.toLowerCase(), `Unexpected shortcut target in ${filename}.`);
    assert.equal(path.normalize(icon.replace(/,\s*0$/, '')).toLowerCase(), installedIcon.toLowerCase(),
      `Unexpected shortcut icon in ${filename}.`);
  }
}

async function setUpPreviousVersion(fixtures) {
  assert.equal(await exists(profile), false, 'The upgrade check requires a clean Windows user profile.');
  console.log(`Downloading and installing the released v${previousVersion} package.`);
  const previousInstaller = path.join(fixtures, 'previous-setup.exe');
  const response = await fetch(previousInstallerUrl, { signal: AbortSignal.timeout(180_000) });
  assert.ok(response.ok && response.body, `Could not download the public v${previousVersion} installer: HTTP ${response.status}.`);
  await pipeline(response.body, createWriteStream(previousInstaller));
  assert.equal(await sha256(previousInstaller), previousInstallerSha, `The downloaded v${previousVersion} installer checksum does not match.`);
  await run(previousInstaller, ['/S']);
  assert.equal(await installedVersion(), previousVersion);

  // Recreate the files written by the previous version's character import. The fixture is the
  // previous public release's own demo pack. It contains only public artwork.
  const customPack = 'pack-ciUpgrade';
  const installedPack = path.join(installedDir, 'resources', 'pet-pack');
  const fixturePack = path.join(profile, customPack);
  const settings = { size: 224, top: true, roam: false, position: { x: 64, y: 64 }, customPack };
  await mkdir(profile);
  ownsTestProfile = true;
  await cp(installedPack, fixturePack, { recursive: true });
  const settingBytes = JSON.stringify(settings);
  await writeFile(path.join(profile, 'settings.json'), settingBytes);
  const manifest = JSON.parse(await readFile(path.join(fixturePack, 'manifest.json'), 'utf8'));
  const tracks = ['manifest.json', ...new Set(Object.values(manifest.animations).map(({ file }) => file))];
  const before = await Promise.all(tracks.map(file => sha256(path.join(fixturePack, file))));

  return {
    settings,
    async assertPackPreserved() {
      const after = await Promise.all(tracks.map(file => sha256(path.join(fixturePack, file))));
      assert.deepEqual(after, before, 'Windows upgrade changed the imported animation pack.');
    },
    async assertPreserved() {
      assert.equal(await readFile(path.join(profile, 'settings.json'), 'utf8'), settingBytes,
        'Windows upgrade changed the saved settings.');
      await this.assertPackPreserved();
    },
  };
}

const expectedHash = (await readFile(`${installer}.sha256`, 'utf8')).split(/\s+/u)[0];
assert.equal(await sha256(installer), expectedHash, 'Installer checksum does not match the built installer.');
assert.equal(await exists(installedDir), false, 'The test requires a clean Windows installation of this app.');

const fixtures = await mkdtemp(path.join(tmpdir(), 'desktop-pet-smoke-'));
try {
  const prior = upgrade ? await setUpPreviousVersion(fixtures) : null;
  console.log(prior ? `Installing the new version over v${previousVersion}.` : 'Installing the new version.');
  await run(installer, ['/S']);
  assert.equal(await exists(installedExe), true, 'NSIS did not install the Windows executable.');
  assert.equal(await exists(uninstaller), true, 'NSIS did not install the uninstaller.');
  assert.equal(await installedVersion(), version, 'The new version was not installed.');
  await assertWindowsX64(installedExe);
  await assertShortcutsInstalled();
  if (prior) await prior.assertPreserved();

  const sourcePack = path.join(root, personal ? 'private-assets/pet-pack-v1.1' : 'demo-pack');
  const installedPack = path.join(installedDir, 'resources', 'pet-pack');
  const manifest = await readFile(path.join(sourcePack, 'manifest.json'), 'utf8');
  assert.equal(await readFile(path.join(installedPack, 'manifest.json'), 'utf8'), manifest);
  for (const { file } of Object.values(JSON.parse(manifest).animations)) {
    assert.deepEqual(await readFile(path.join(installedPack, file)), await readFile(path.join(sourcePack, file)),
      `The installed animation ${file} does not match the selected asset pack.`);
  }
  // Read the installed app's actual physical outer rectangle. The helper
  // only runs in the isolated Windows test, never in the app or installer.
  function measureWindow(resultFile) {
    const script = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class PetWindow {
    [StructLayout(LayoutKind.Sequential)]
    public struct Rect { public int left, top, right, bottom; }
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out Rect r);
    [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr value);
    public static string Measure(long h) {
        Rect r;
        if (!GetWindowRect(new IntPtr(h), out r)) throw new Exception("Cannot measure desktop pet");
        return (r.right-r.left).ToString() + "x" + (r.bottom-r.top).ToString();
    }
}
'@
[void][PetWindow]::SetThreadDpiAwarenessContext([IntPtr](-4))
$req = $env:PET_RESULT + '.measure'
$reply = $env:PET_RESULT + '.pixels'
$deadline = [DateTime]::UtcNow.AddSeconds(100)
while ([DateTime]::UtcNow -lt $deadline) {
  if ([IO.File]::Exists($req)) {
    $value = [PetWindow]::Measure([long][IO.File]::ReadAllText($req))
    [IO.File]::Delete($req)
    [IO.File]::WriteAllText($reply + '.tmp', $value)
    [IO.File]::Move($reply + '.tmp', $reply)
  } else { [Threading.Thread]::Sleep(4) }
}
`;
    return spawn('powershell.exe', ['-NoLogo','-NoProfile','-NonInteractive','-Command',script], {
      stdio:'inherit', env:{ ...process.env, PET_RESULT:resultFile },
    });
  }
  async function launchInstalled(label, scale) {
    const resultFile = path.join(fixtures, label + '.json');
    const chromiumLog = path.join(fixtures, label + '-chromium.log');
    const probe = measureWindow(resultFile);
    try {
      console.log('Launching the installed Windows x64 app with the verified animation pack.');
      const smokeArgs = [`--smoke-file=${resultFile}`, '--enable-logging=file', `--log-file=${chromiumLog}`];
      if (scale) smokeArgs.push('--force-device-scale-factor=' + scale);
      if (prior) smokeArgs.push(`--smoke-profile=${profile}`);
      await run(installedExe, [...smokeArgs, '--verify-physical-size']);
    } catch (error) {
      for (const diagnostic of [resultFile, `${resultFile}.trace`, chromiumLog]) {
        if (await exists(diagnostic)) {
          const log = await readFile(diagnostic, 'utf8');
          console.error(`--- ${path.basename(diagnostic)} ---\n${log.slice(-30_000)}`);
        }
      }
      throw error;
    } finally { probe.kill(); }
    const result = JSON.parse(await readFile(resultFile, 'utf8'));
    assert.ok(result.nativeSamples >= 19, 'Missing physical Windows measurements');
    console.log(label, 'GetWindowRect samples', result.nativeSamples, 'with rounded DIP reports',result.roundedSamples);
    assert.equal(result.ok, true, 'The installed renderer did not complete its checks.');
    return result;
  }

  const result = await launchInstalled('renderer-result');
  if (prior) {
    assert.equal(result.customPack, prior.settings.customPack, 'The upgraded app did not load the saved custom pack.');
    assert.equal(result.size, prior.settings.size, 'The upgraded app did not restore the saved pet size.');
  } else {
    assert.equal(result.pack, personal ? 'local' : 'demo', 'The installed app loaded the wrong animation pack.');
  }
  assert.deepEqual(result.animations.slice().sort(), Object.keys(JSON.parse(manifest).animations).sort(),
    'The installed renderer did not load all animations.');
  const requiredChecks = ['offline-pack-decode', 'alpha-in-every-frame', 'distinct-animation-frames',
    'all-menu-actions', 'window-show-hide', 'fixed-aspect-and-canvas', 'motion-lands-before-idle',
    'all-actions-return-to-idle', 'run-cycle-completes', 'roaming-toggle', 'tray-quit-stops-callbacks', 'drag-keeps-pose-and-size',
    'fixed-size-all-motion-ticks', 'both-walk-directions', 'all-roaming-actions'];
  for (const check of requiredChecks) {
    assert.ok(result.checks.includes(check), `The installed renderer did not confirm ${check}.`);
  }
  if (prior) await prior.assertPreserved();

  let bundledUpgrade;
  if (prior) {
    // Exercise the Momonga edition's first-launch behavior with the public
    // demo art. The published installer has already been checked above.
    const appManifestFile = path.join(installedDir, 'resources', 'app', 'package.json');
    const appManifest = JSON.parse(await readFile(appManifestFile, 'utf8'));
    await writeFile(appManifestFile, JSON.stringify({ ...appManifest, bundledPetPack: 'momonga' }));
    const fixture = JSON.parse(manifest);
    const extra = fixture.animations['act-cute'];
    fixture.animations['nose-cross-step'] = { ...extra };
    fixture.animations['tail-wait'] = { ...extra };
    await writeFile(path.join(installedPack, 'manifest.json'), JSON.stringify(fixture));

    bundledUpgrade = await launchInstalled('bundled-pack-upgrade');
    assert.equal(bundledUpgrade.pack, 'momonga');
    assert.equal(bundledUpgrade.customPack, null, 'The edition should open its bundled character.');
    assert.equal(bundledUpgrade.previousCustomPack, prior.settings.customPack);
    assert.equal(bundledUpgrade.size, prior.settings.size);
    assert.ok(bundledUpgrade.animations.includes('nose-cross-step'));
    assert.ok(bundledUpgrade.animations.includes('tail-wait'));
    const preserved = { ...prior.settings };
    delete preserved.customPack;
    const activated = JSON.parse(await readFile(path.join(profile, 'settings.json'), 'utf8'));
    assert.deepEqual(activated, {
      ...preserved,
      bundledMomongaActivated: true,
      previousCustomPack: prior.settings.customPack,
    });
    await prior.assertPackPreserved();
  }

  const scaleChecks = [];
  for (const scale of [1.25, 1.5, 1.75, 2]) {
    const check = await launchInstalled('scale-' + scale, scale);
    assert.equal(check.ok, true);
    assert.equal(check.displayScale, scale);
    assert.ok(check.checks.includes('fixed-size-all-motion-ticks'));
    scaleChecks.push({ requestedScale: scale, reportedScale: check.displayScale, nativeSamples: check.nativeSamples, roundedSamples: check.roundedSamples, pack: check.pack, checks: check.checks });
  }
  console.log('Windows movement checks', JSON.stringify(scaleChecks));
  // Run a copy so the uninstaller can remove its original executable synchronously.
  const testUninstaller = path.join(fixtures, 'Uninstall.exe');
  await copyFile(uninstaller, testUninstaller);
  await run(testUninstaller, ['/S', `_?=${installedDir}`], { windowsVerbatimArguments: true });
  assert.equal(await exists(installedExe), false, 'The uninstaller left the app executable installed.');
  assert.equal(await exists(uninstaller), false, 'The uninstaller left its installed executable behind.');
  for (const { filename, target } of await installedShortcuts()) {
    assert.equal(target, null, `The uninstaller left shortcut ${filename} behind.`);
  }
  const evidence = { scaleChecks, installer: filename, sha256: expectedHash, windowsRelease: release(), architecture: process.arch,
    desktopAndStartMenuShortcutsVerified: true, appProcessExitedNormally: true,
    ...(prior && { upgradedFrom: previousVersion, existingSettingsAndPackPreserved: true,
      bundledEditionActivationTestedWithPublicFixture: true, bundledUpgrade }), result };
  await writeFile(path.join(outputDir, 'smoke-results.json'), JSON.stringify(evidence, null, 2) + '\n');
  console.log(evidence);
} finally {
  if (ownsTestProfile) await rm(profile, { recursive: true, force: true, maxRetries: 3 });
  await rm(fixtures, { recursive: true, force: true, maxRetries: 3 });
}
