#!/usr/bin/env node
// vibescroll one-shot setup.
//
//   node setup.js
//
// Installs the Claude Code hooks, starts the state daemon in the background, and
// prints the single remaining manual step (loading the Chrome extension — Chrome
// won't let a script do that for you). Node standard library only.

const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { install } = require('./hooks/install.js');

const ROOT = __dirname;

function daemonUp() {
  return new Promise((resolve) => {
    const req = http.get('http://127.0.0.1:8377/status', { timeout: 800 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function main() {
  console.log('\n== vibescroll setup ==\n');

  // 1. Hooks.
  console.log('1/3  Installing Claude Code hooks...');
  install();

  // 2. Daemon — only start one if it isn't already running. Detached + unref so
  //    it keeps running after this script exits.
  console.log('\n2/3  Starting the state daemon...');
  if (await daemonUp()) {
    console.log('     already running at http://127.0.0.1:8377');
  } else {
    const daemon = spawn(process.execPath, [path.join(ROOT, 'daemon', 'server.js')], {
      detached: true,
      stdio: 'ignore',
    });
    daemon.unref();
    console.log('     started at http://127.0.0.1:8377 (background)');
  }

  // 3. Extension — the one step Chrome requires you to do by hand.
  const extPath = path.join(ROOT, 'extension');
  console.log('\n3/3  Load the Chrome extension (one manual step):');
  console.log('       1. Open  chrome://extensions');
  console.log('       2. Turn on "Developer mode" (top-right)');
  console.log('       3. Click "Load unpacked" and select this folder:');
  console.log('            ' + extPath);

  console.log('\nThen open instagram.com. Restart any open Claude Code sessions so');
  console.log('the hooks take effect. Vibe-code, and scroll.\n');
}

main();
