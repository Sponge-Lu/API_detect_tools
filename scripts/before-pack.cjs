module.exports = async context => {
  if (process.platform === 'win32' && context.electronPlatformName === 'win32') {
    const { execFileSync } = require('node:child_process');
    const path = require('node:path');
    execFileSync(
      'pwsh',
      ['-NoProfile', '-File', path.join(__dirname, 'check-windows-output.ps1'), context.outDir],
      { stdio: 'inherit', windowsHide: true }
    );
  }
  const { Arch } = require('builder-util');
  const { ensureChromium, CHROMIUM_VERSION } = await import('./fetch-chromium.mjs');
  await ensureChromium({
    platform: context.electronPlatformName,
    arch: Arch[context.arch],
    version: CHROMIUM_VERSION,
  });
};
