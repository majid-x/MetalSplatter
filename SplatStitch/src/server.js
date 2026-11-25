const http = require('http')
const fs = require('fs')
const path = require('path')
const { loadNavFile, findNavBeside, DEFAULT_CAMERA } = require('./lib/navParser')

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.ply': 'application/octet-stream',
  '.png': 'image/png',
  '.map': 'application/json'
}

const fpsWalkCameraFile = path.join(__dirname, 'viewer', 'fpsWalkCamera.js')

function sendFile(res, filePath) {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    res.writeHead(404).end('Not found: ' + filePath)
    return
  }
  const info = fs.statSync(filePath)
  const mime = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream'
  res.writeHead(200, {
    'Content-Type': mime,
    'Content-Length': info.size,
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Accept-Ranges': 'bytes'
  })
  fs.createReadStream(filePath).pipe(res)
}

function buildSettings(camera) {
  const cam = camera || DEFAULT_CAMERA
  return {
    version: 2,
    tonemapping: 'linear',
    highPrecisionRendering: false,
    background: { color: [0.05, 0.06, 0.08] },
    postEffectSettings: {
      sharpness: { enabled: false, amount: 0 },
      bloom: { enabled: false, intensity: 0.1, blurLevel: 2 },
      grading: {
        enabled: false,
        brightness: 1,
        contrast: 1,
        saturation: 1,
        tint: [1, 1, 1]
      },
      vignette: {
        enabled: false,
        intensity: 0.5,
        inner: 0.3,
        outer: 0.75,
        curvature: 1
      },
      fringing: { enabled: false, intensity: 0.5 }
    },
    animTracks: [],
    cameras: [
      {
        initial: {
          position: cam.position,
          target: cam.target,
          fov: cam.fov || 65
        }
      }
    ],
    annotations: [],
    startMode: 'default'
  }
}

function viewerHtml() {
  // WindowsApp mediaServer walk bridge — nav.txt start/orientation/collision + FPS walk.
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no" />
  <title>SplatStitch Viewer</title>
  <base href="/viewer/" />
  <link rel="stylesheet" href="./index.css" />
  <style>
    html, body { margin: 0; height: 100%; overflow: hidden; background: #000; }
    #err {
      display: none; position: fixed; inset: 0; z-index: 20; place-items: center;
      padding: 24px; text-align: center; background: #000; color: #fca5a5;
      font: 14px/1.45 Segoe UI, sans-serif; white-space: pre-wrap;
    }
    #err.on { display: grid; }
    #hint {
      position: fixed; left: 12px; bottom: 12px; z-index: 5;
      padding: 6px 10px; border-radius: 6px;
      background: rgba(0,0,0,0.55); color: #cbd5e1;
      font: 12px/1.35 Segoe UI, sans-serif; pointer-events: none;
    }
    #sprint {
      display: none; position: fixed; right: 14px; bottom: 14px; z-index: 5;
      padding: 4px 8px; border-radius: 4px; background: rgba(15,23,42,0.7);
      color: #fde68a; font: 600 11px/1 Segoe UI, sans-serif; letter-spacing: 0.04em;
    }
  </style>
  <script type="module">
    const url = new URL(location.href);
    const contentUrl = url.searchParams.get('content');
    const nameParam = url.searchParams.get('name') || 'scene.ply';
    const navPath = url.searchParams.get('nav') || '';
    const contentFilename = nameParam.toLowerCase().endsWith('.ply') ? nameParam : (nameParam + '.ply');
    if (!contentUrl) {
      document.getElementById('err').textContent = 'Missing content URL';
      document.getElementById('err').classList.add('on');
      throw new Error('missing content');
    }
    const navQs = navPath ? ('?nav=' + encodeURIComponent(navPath)) : '';
    window.sse = {
      contentUrl,
      contentFilename,
      navPath,
      settings: fetch('/settings.json' + navQs).then((r) => r.json()),
      sceneNav: fetch('/scene-nav.json' + navQs).then((r) => r.json()),
      contents: fetch(contentUrl)
    };
  </script>
</head>
<body>
  <div id="err"></div>
  <div id="hint">WASD move · Q/E up/down · drag look · Shift sprint</div>
  <div id="sprint">SPRINT</div>
  <script type="module">
    import { createViewer } from './index.js';
    import { createFpsWalkCamera, DEFAULT_WALK_SPEED } from '/vroomk/fpsWalkCamera.js';

    function fail(message) {
      const el = document.getElementById('err');
      el.textContent = message;
      el.classList.add('on');
      parent.postMessage({ source: 'splat-stitch-viewer', type: 'error', message }, '*');
    }

    function v3n(v) {
      const L = Math.hypot(v[0], v[1], v[2]) || 1;
      return [v[0] / L, v[1] / L, v[2] / L];
    }
    function v3cross(a, b) {
      return [a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0]];
    }
    function quatFromBasis(right, up, back) {
      const m00 = right[0], m01 = up[0], m02 = back[0];
      const m10 = right[1], m11 = up[1], m12 = back[1];
      const m20 = right[2], m21 = up[2], m22 = back[2];
      const tr = m00 + m11 + m22;
      let x, y, z, w;
      if (tr > 0) {
        const s = Math.sqrt(tr + 1) * 2;
        w = 0.25 * s; x = (m21 - m12) / s; y = (m02 - m20) / s; z = (m10 - m01) / s;
      } else if (m00 > m11 && m00 > m22) {
        const s = Math.sqrt(1 + m00 - m11 - m22) * 2;
        w = (m21 - m12) / s; x = 0.25 * s; y = (m01 + m10) / s; z = (m02 + m20) / s;
      } else if (m11 > m22) {
        const s = Math.sqrt(1 + m11 - m00 - m22) * 2;
        w = (m02 - m20) / s; x = (m01 + m10) / s; y = 0.25 * s; z = (m12 + m21) / s;
      } else {
        const s = Math.sqrt(1 + m22 - m00 - m11) * 2;
        w = (m10 - m01) / s; x = (m02 + m20) / s; y = (m12 + m21) / s; z = 0.25 * s;
      }
      return [x, y, z, w];
    }

    function findCamera(app) {
      if (!app?.root) return null;
      const cams = app.root.findComponents('camera');
      return cams && cams[0] ? cams[0] : null;
    }

    /** WindowsApp applyPoseToCamera — explicit nav up so Z-up scenes stay level. */
    function applyPoseToCamera(viewer, pose) {
      const camera = findCamera(viewer?.app);
      if (!camera?.entity || !pose?.position) return;
      const e = camera.entity;
      const p = pose.position;
      let forward = pose.forward;
      if (!forward || forward.length < 3) {
        const t = pose.target;
        forward = v3n([t[0] - p[0], t[1] - p[1], t[2] - p[2]]);
      } else {
        forward = v3n(forward);
      }
      const navUp = pose.navigationUp || pose.up || [0, 1, 0];
      let right = v3cross(forward, navUp);
      let rLen = Math.hypot(right[0], right[1], right[2]);
      if (rLen < 1e-5) {
        const alt = Math.abs(navUp[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
        right = v3cross(forward, alt);
        rLen = Math.hypot(right[0], right[1], right[2]) || 1;
      }
      right = [right[0] / rLen, right[1] / rLen, right[2] / rLen];
      const up = v3n(v3cross(right, forward));
      const back = [-forward[0], -forward[1], -forward[2]];
      const [qx, qy, qz, qw] = quatFromBasis(right, up, back);
      e.setPosition(p[0], p[1], p[2]);
      try {
        e.setRotation(qx, qy, qz, qw);
      } catch (_) {
        try {
          e.setLocalRotation(qx, qy, qz, qw);
        } catch (__) {
          e.lookAt(p[0] + forward[0], p[1] + forward[1], p[2] + forward[2], up[0], up[1], up[2]);
        }
      }
      if (camera.camera && typeof pose.fov === 'number') camera.camera.fov = pose.fov;
      if (viewer.app) viewer.app.renderNextFrame = true;
    }

    function hasCustomOrientationNav(nav) {
      return !!(nav && nav.orientationUp && nav.orientationForward);
    }

    function alignSplatToMacNavigation(app, nav) {
      if (!app || !hasCustomOrientationNav(nav)) return;
      try {
        const comps = app.root.findComponents('gsplat');
        if (!comps || !comps.length) return;
        for (let i = 0; i < comps.length; i++) {
          const ent = comps[i] && comps[i].entity;
          if (!ent) continue;
          ent.setLocalEulerAngles(0, 0, 0);
        }
      } catch (_) {}
    }

    try {
      const probe = await fetch(window.sse.contentUrl, { method: 'HEAD' });
      if (!probe.ok) {
        fail('Could not fetch PLY (' + probe.status + '):\\n' + window.sse.contentUrl);
        throw new Error('content ' + probe.status);
      }
    } catch (err) {
      if (!document.getElementById('err').classList.contains('on')) {
        fail('PLY fetch failed:\\n' + (err && err.message ? err.message : err));
      }
      throw err;
    }

    try {
      const [settings, navPayload] = await Promise.all([window.sse.settings, window.sse.sceneNav]);
      const sceneNav = navPayload && navPayload.nav ? navPayload.nav : null;
      const hasNav = !!(navPayload && navPayload.hasNav);

      const viewer = await createViewer({
        container: document.body,
        settings,
        contentUrl: window.sse.contentUrl,
        contentFilename: window.sse.contentFilename,
        contents: window.sse.contents,
        ui: false,
        noanim: true,
        renderer: 'webgl',
        exposeGlobals: true
      });

      let walker = null;
      let dragLooking = false;
      const sprintHud = document.getElementById('sprint');

      function kickWalkFrame() {
        if (viewer?.app) viewer.app.renderNextFrame = true;
      }

      function syncSprintHud() {
        if (!sprintHud || !walker) {
          if (sprintHud) sprintHud.style.display = 'none';
          return;
        }
        const on = typeof walker.isSprintMoving === 'function' && walker.isSprintMoving();
        sprintHud.style.display = on ? 'block' : 'none';
      }

      function ensureWalker(moveSpeed) {
        const speed =
          typeof moveSpeed === 'number' && moveSpeed > 0
            ? moveSpeed
            : typeof sceneNav?.moveSpeed === 'number' && sceneNav.moveSpeed > 0
              ? sceneNav.moveSpeed
              : DEFAULT_WALK_SPEED;
        if (!walker) {
          walker = createFpsWalkCamera(sceneNav, { moveSpeed: speed });
        } else {
          walker.setMoveSpeed(speed);
        }
        return walker;
      }

      function applyMacWalkControls(resetToSpawn) {
        if (!viewer?.state?.loaded) return;
        try {
          const state = viewer.state;
          state.inputEnabled = false;
          state.gamingControls = false;
          state.cameraMode = 'fly';
          alignSplatToMacNavigation(viewer.app, sceneNav);
          const w = ensureWalker(sceneNav?.moveSpeed);
          w.setPickMode(false);
          w.setInputBlocked(false);
          if (resetToSpawn) w.resetToStart();
          applyPoseToCamera(viewer, w.getPose());
          kickWalkFrame();
        } catch (_) {}
      }

      function setWalkKey(code, down) {
        if (!walker) return;
        walker.setKey(code, down);
        if (down) kickWalkFrame();
        syncSprintHud();
      }

      function syncShiftModifier(shiftKey) {
        if (!walker) return;
        walker.setKey('ShiftLeft', !!shiftKey);
        if (!shiftKey) walker.setKey('ShiftRight', false);
        syncSprintHud();
      }

      function applyLookFromEvent(event) {
        if (!walker) return;
        const dx = event.movementX || 0;
        const dy = event.movementY || 0;
        if (!dx && !dy) return;
        walker.applyLookDeltaPixels(dx, dy);
        applyPoseToCamera(viewer, walker.getPose());
      }

      const WALK_KEYS = new Set([
        'KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyQ', 'KeyE',
        'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
        'ShiftLeft', 'ShiftRight'
      ]);

      function onWalkKeyDown(event) {
        if (!viewer?.state?.loaded) return;
        if (event.ctrlKey || event.altKey || event.metaKey) return;
        const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
        if (key === '1' || key === 'f' || key === 'F') {
          event.stopPropagation();
          event.preventDefault();
          applyMacWalkControls(false);
          return;
        }
        if (!walker) return;
        if (WALK_KEYS.has(event.code)) {
          setWalkKey(event.code, true);
          syncShiftModifier(event.shiftKey);
          event.preventDefault();
          event.stopPropagation();
        } else if (event.shiftKey && event.key === 'Shift') {
          syncShiftModifier(true);
          event.preventDefault();
        }
      }
      function onWalkKeyUp(event) {
        if (!walker) return;
        if (WALK_KEYS.has(event.code)) {
          setWalkKey(event.code, false);
          syncShiftModifier(event.shiftKey);
          event.preventDefault();
          event.stopPropagation();
        } else if (event.key === 'Shift') {
          syncShiftModifier(false);
          event.preventDefault();
        }
      }
      window.addEventListener('keydown', onWalkKeyDown, true);
      window.addEventListener('keyup', onWalkKeyUp, true);
      document.addEventListener('keydown', onWalkKeyDown, true);
      document.addEventListener('keyup', onWalkKeyUp, true);
      window.addEventListener('blur', () => {
        if (!walker) return;
        for (const code of WALK_KEYS) setWalkKey(code, false);
      });

      const canvas = viewer.app.graphicsDevice.canvas;
      try {
        canvas.tabIndex = 0;
        canvas.style.outline = 'none';
        canvas.style.cursor = 'default';
      } catch (_) {}

      window.addEventListener('pointermove', (event) => {
        if (!walker || !dragLooking) return;
        applyLookFromEvent(event);
      }, true);

      window.addEventListener('pointerdown', (event) => {
        if (event.button !== 0 && event.button !== 2) return;
        if (event.target === canvas || event.target === document.body) {
          dragLooking = true;
          try { canvas.focus({ preventScroll: true }); } catch (_) { try { canvas.focus(); } catch (__) {} }
          try { canvas.setPointerCapture(event.pointerId); } catch (_) {}
          event.preventDefault();
          event.stopPropagation();
        }
      }, true);

      window.addEventListener('pointerup', (event) => {
        if (event.button === 0 || event.button === 2) {
          dragLooking = false;
          try { canvas.style.cursor = 'default'; } catch (_) {}
          try { canvas.releasePointerCapture(event.pointerId); } catch (_) {}
        }
      }, true);
      window.addEventListener('pointercancel', () => {
        dragLooking = false;
        try { canvas.style.cursor = 'default'; } catch (_) {}
      }, true);
      window.addEventListener('contextmenu', (event) => {
        if (event.target === canvas) event.preventDefault();
      }, true);

      viewer.app.on('update', (dt) => {
        if (walker && viewer?.state?.loaded) {
          applyPoseToCamera(viewer, walker.update(Math.min(0.05, Math.max(0, dt))));
          if (walker.hasMovementInput()) kickWalkFrame();
          syncSprintHud();
        } else if (sprintHud) {
          sprintHud.style.display = 'none';
        }
      });
      // Win over SuperSplat Y-up setEulerAngles every frame.
      viewer.app.on('prerender', () => {
        if (walker && viewer?.state?.loaded) {
          applyPoseToCamera(viewer, walker.getPose());
        }
      });

      const enterMacWalk = (reset) => applyMacWalkControls(reset);

      if (viewer.state?.loaded) {
        enterMacWalk(true);
        parent.postMessage({ source: 'splat-stitch-viewer', type: 'loaded', hasNav }, '*');
      }
      viewer.events?.on?.('loaded:changed', (loaded) => {
        if (loaded) {
          enterMacWalk(true);
          parent.postMessage({ source: 'splat-stitch-viewer', type: 'loaded', hasNav }, '*');
        }
      });
      setTimeout(() => enterMacWalk(false), 400);
      setTimeout(() => enterMacWalk(false), 1200);
    } catch (err) {
      fail('createViewer failed:\\n' + (err && err.stack ? err.stack : err));
    }
  </script>
</body>
</html>`
}

function startServer(opts) {
  const server = http.createServer((req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1')

      if (url.pathname === '/stitch-viewer.html') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store'
        })
        res.end(viewerHtml())
        return
      }

      if (
        url.pathname === '/vroomk/fpsWalkCamera.js' ||
        url.pathname === '/viewer/fpsWalkCamera.js'
      ) {
        sendFile(res, fpsWalkCameraFile)
        return
      }

      if (url.pathname === '/settings.json' || url.pathname === '/viewer/settings.json') {
        const navPath = url.searchParams.get('nav')
        const { camera } = loadNavFile(navPath)
        const body = JSON.stringify(buildSettings(camera))
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          'Access-Control-Allow-Origin': '*'
        })
        res.end(body)
        return
      }

      if (url.pathname === '/scene-nav.json' || url.pathname === '/nav-pose.json') {
        const navPath = url.searchParams.get('nav')
        const info = loadNavFile(navPath)
        const body = JSON.stringify({
          hasNav: info.hasNav,
          alignOrientation: info.alignOrientation,
          nav: info.nav,
          pose: info.pose || null
        })
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          'Access-Control-Allow-Origin': '*'
        })
        res.end(body)
        return
      }

      if (url.pathname === '/content' || url.pathname.startsWith('/content/')) {
        const filePath = url.searchParams.get('path')
        if (!filePath || !fs.existsSync(filePath)) {
          res.writeHead(404).end('Missing content path')
          return
        }
        if (req.method === 'HEAD') {
          const info = fs.statSync(filePath)
          res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': info.size,
            'Cache-Control': 'no-store',
            'Access-Control-Allow-Origin': '*'
          })
          res.end()
          return
        }
        sendFile(res, filePath)
        return
      }

      let rel = url.pathname
      if (rel === '/' || rel === '/viewer' || rel === '/viewer/') rel = '/index.html'
      if (rel.startsWith('/viewer/')) rel = rel.slice('/viewer/'.length)
      else rel = rel.replace(/^\//, '')
      const safe = path.normalize(rel).replace(/^(\.\.(\/|\\|$))+/, '')
      sendFile(res, path.join(opts.publicDir, safe))
    } catch (err) {
      res.writeHead(500).end(String(err))
    }
  })

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const origin = `http://127.0.0.1:${addr.port}`
      resolve({
        origin,
        server,
        buildViewerUrl(modelPath, opts = {}) {
          const abs = path.resolve(modelPath)
          const fileName = path.basename(abs)
          const content = `${origin}/content/${encodeURIComponent(fileName)}?path=${encodeURIComponent(abs)}`
          const navProbe = opts.navBeside || abs
          const navPath = findNavBeside(navProbe)
          const { hasNav } = loadNavFile(navPath)
          const params = new URLSearchParams({
            content,
            name: fileName,
            webgl: '1'
          })
          if (hasNav && navPath) params.set('nav', navPath)
          return `${origin}/stitch-viewer.html?${params}`
        },
        close: () =>
          new Promise((r) => {
            server.close(() => r())
          })
      })
    })
  })
}

module.exports = { startServer, buildSettings }
