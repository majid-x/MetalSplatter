/**
 * Full nav.txt reader — WindowsApp / Mac SceneNavigationData parity.
 * Sections: [start], [orientation], [settings], [collision], [stairs], [blocks].
 */

const fs = require('fs')
const path = require('path')

const NAV_NAMES = ['nav.txt', 'navigation.txt', 'scene-nav.txt']
const DEFAULT_BLOCK_WIDTH = 0.2
const DEFAULT_BLOCK_DEPTH = 0.2
const DEFAULT_BLOCK_HEIGHT = 2.4

function parseFloats(line) {
  return line
    .split(/\s+/)
    .map((part) => Number(part))
    .filter((value) => Number.isFinite(value))
}

function parseFloorAttribute(lowered) {
  const match = lowered.match(/floor\s*[=:]\s*(-?\d+(?:\.\d+)?)/)
  if (!match) return null
  const value = Number(match[1])
  return Number.isFinite(value) ? value : null
}

function normalize3(v) {
  const len = Math.hypot(v[0], v[1], v[2])
  if (len < 1e-8) return [0, 1, 0]
  return [v[0] / len, v[1] / len, v[2] / len]
}

function cross3(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0]
  ]
}

/**
 * @param {string} text
 * @returns {object|null} SceneNavigation
 */
function parseNav(text) {
  const lines = text.split(/\r?\n/)
  let section = 'none'
  let startValues = null
  const stairPolygons = []
  let currentStairPoints = []
  const layers = []
  let currentLayerFloor = null
  let currentLayerPoints = []
  const blocks = []
  const orientationVectors = []
  let moveSpeed = null
  let measureScale = null
  let topDownCutHeight = null
  let topDownOrthoHalfExtent = null
  let topDownOrthoZoomIn = null
  let topDownOrthoZoomOut = null
  let topDownYawDegrees = null
  let topDownPitchDegrees = null
  let topDownCenter = null

  function flushStairPolygon() {
    if (currentStairPoints.length >= 3) stairPolygons.push(currentStairPoints)
    currentStairPoints = []
  }

  function flushCollisionLayer() {
    if (currentLayerPoints.length === 0) {
      currentLayerFloor = null
      return
    }
    const floor =
      currentLayerFloor ??
      currentLayerPoints.reduce((sum, p) => sum + p[1], 0) / currentLayerPoints.length
    layers.push({ floorY: floor, points: currentLayerPoints })
    currentLayerPoints = []
    currentLayerFloor = null
  }

  for (const raw of lines) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const lowered = line.toLowerCase()

    if (lowered === '[start]') {
      flushCollisionLayer()
      flushStairPolygon()
      section = 'start'
      continue
    }
    if (lowered === '[orientation]' || lowered === '[camera-orientation]') {
      flushCollisionLayer()
      flushStairPolygon()
      section = 'orientation'
      continue
    }
    if (lowered === '[settings]' || lowered === '[setting]') {
      flushCollisionLayer()
      flushStairPolygon()
      section = 'settings'
      continue
    }
    if (lowered.startsWith('[collision')) {
      flushCollisionLayer()
      flushStairPolygon()
      section = 'collision'
      currentLayerFloor = parseFloorAttribute(lowered)
      continue
    }
    if (lowered === '[stairs]' || lowered === '[stair]') {
      flushCollisionLayer()
      flushStairPolygon()
      section = 'stairs'
      continue
    }
    if (lowered === '[blocks]' || lowered === '[block]') {
      flushCollisionLayer()
      flushStairPolygon()
      section = 'blocks'
      continue
    }
    if (lowered.startsWith('[')) {
      flushCollisionLayer()
      flushStairPolygon()
      section = 'none'
      continue
    }

    const parts = parseFloats(line)
    switch (section) {
      case 'start':
        if (parts.length >= 3) startValues = parts
        break
      case 'orientation':
        if (parts.length >= 3) orientationVectors.push([parts[0], parts[1], parts[2]])
        break
      case 'settings': {
        if (lowered.includes('measure') && parts.length >= 1 && parts[parts.length - 1] > 0) {
          measureScale = parts[parts.length - 1]
        } else if (
          (lowered.includes('topdown_cut') || lowered.includes('top_down_cut')) &&
          parts.length >= 1
        ) {
          topDownCutHeight = parts[parts.length - 1]
        } else if (
          (lowered.includes('topdown_ortho_zoom_in') ||
            lowered.includes('topdown_zoom_in') ||
            lowered.includes('top_down_zoom_in')) &&
          parts.length >= 1 &&
          parts[parts.length - 1] > 0
        ) {
          topDownOrthoZoomIn = parts[parts.length - 1]
        } else if (
          (lowered.includes('topdown_ortho_zoom_out') ||
            lowered.includes('topdown_zoom_out') ||
            lowered.includes('top_down_zoom_out')) &&
          parts.length >= 1 &&
          parts[parts.length - 1] > 0
        ) {
          topDownOrthoZoomOut = parts[parts.length - 1]
        } else if (
          (lowered.includes('topdown_ortho') || lowered.includes('top_down_ortho')) &&
          !lowered.includes('zoom') &&
          parts.length >= 1 &&
          parts[parts.length - 1] > 0
        ) {
          topDownOrthoHalfExtent = parts[parts.length - 1]
        } else if (
          (lowered.includes('topdown_pitch') || lowered.includes('top_down_pitch')) &&
          parts.length >= 1
        ) {
          topDownPitchDegrees = parts[parts.length - 1]
        } else if (
          (lowered.includes('topdown_yaw') || lowered.includes('top_down_yaw')) &&
          parts.length >= 1
        ) {
          topDownYawDegrees = parts[parts.length - 1]
        } else if (
          (lowered.includes('topdown_center') || lowered.includes('top_down_center')) &&
          parts.length >= 3
        ) {
          const n = parts.length
          topDownCenter = [parts[n - 3], parts[n - 2], parts[n - 1]]
        } else if (lowered.includes('move') && parts.length >= 1 && parts[parts.length - 1] > 0) {
          moveSpeed = parts[parts.length - 1]
        } else if (parts.length >= 1 && moveSpeed == null && parts[0] > 0) {
          moveSpeed = parts[0]
        }
        break
      }
      case 'collision':
        if (parts.length >= 3) currentLayerPoints.push([parts[0], parts[1], parts[2]])
        break
      case 'stairs':
        if (parts.length >= 3) currentStairPoints.push([parts[0], parts[1], parts[2]])
        break
      case 'blocks': {
        if (parts.length < 3) break
        const width = parts.length > 3 ? parts[3] : DEFAULT_BLOCK_WIDTH
        const depth = parts.length > 4 ? parts[4] : DEFAULT_BLOCK_DEPTH
        const height = parts.length > 5 ? parts[5] : DEFAULT_BLOCK_HEIGHT
        const yawDeg = parts.length > 6 ? parts[6] : 0
        blocks.push({
          centerX: parts[0],
          centerZ: parts[1],
          baseY: parts[2],
          width,
          depth,
          height,
          yawRadians: (yawDeg * Math.PI) / 180
        })
        break
      }
      default:
        break
    }
  }

  flushCollisionLayer()
  flushStairPolygon()

  if (!startValues || startValues.length < 3) return null

  let orientationUp = null
  let orientationForward = null
  if (orientationVectors.length >= 2) {
    const up = orientationVectors[0]
    let forward = orientationVectors[1]
    const upLen = Math.hypot(up[0], up[1], up[2])
    const forwardLen = Math.hypot(forward[0], forward[1], forward[2])
    if (upLen > 1e-5 && forwardLen > 1e-5) {
      const upN = [up[0] / upLen, up[1] / upLen, up[2] / upLen]
      const dot = forward[0] * upN[0] + forward[1] * upN[1] + forward[2] * upN[2]
      forward = [
        forward[0] - dot * upN[0],
        forward[1] - dot * upN[1],
        forward[2] - dot * upN[2]
      ]
      const flatLen = Math.hypot(forward[0], forward[1], forward[2])
      if (flatLen > 1e-5) {
        orientationUp = upN
        orientationForward = [forward[0] / flatLen, forward[1] / flatLen, forward[2] / flatLen]
      }
    }
  }

  return {
    startPosition: [startValues[0], startValues[1], startValues[2]],
    yawDegrees: startValues.length > 3 ? startValues[3] : 0,
    pitchDegrees: startValues.length > 4 ? startValues[4] : 0,
    moveSpeed,
    measureScale,
    topDownCutHeight,
    topDownOrthoHalfExtent,
    topDownOrthoZoomIn,
    topDownOrthoZoomOut,
    topDownYawDegrees,
    topDownPitchDegrees,
    topDownCenter,
    orientationUp,
    orientationForward,
    collisionLayers: layers,
    collisionBlocks: blocks,
    stairPolygons
  }
}

function poseFromNav(start) {
  const position = start.startPosition || start.position
  const yaw = ((start.yawDegrees || 0) * Math.PI) / 180
  const pitch = ((start.pitchDegrees || 0) * Math.PI) / 180
  const hasCustomOrientation = !!(start.orientationUp && start.orientationForward)

  const navigationUp = normalize3(start.orientationUp || [0, 1, 0])
  let forward0 = start.orientationForward || [0, 0, -1]
  const upDot =
    forward0[0] * navigationUp[0] +
    forward0[1] * navigationUp[1] +
    forward0[2] * navigationUp[2]
  forward0 = normalize3([
    forward0[0] - navigationUp[0] * upDot,
    forward0[1] - navigationUp[1] * upDot,
    forward0[2] - navigationUp[2] * upDot
  ])
  if (Math.hypot(forward0[0], forward0[1], forward0[2]) < 0.5) {
    forward0 = Math.abs(navigationUp[1]) < 0.9 ? [0, 0, -1] : [-1, 0, 0]
    const fd =
      forward0[0] * navigationUp[0] +
      forward0[1] * navigationUp[1] +
      forward0[2] * navigationUp[2]
    forward0 = normalize3([
      forward0[0] - navigationUp[0] * fd,
      forward0[1] - navigationUp[1] * fd,
      forward0[2] - navigationUp[2] * fd
    ])
  }
  const right0 = normalize3(cross3(forward0, navigationUp))
  const cosYaw = Math.cos(yaw)
  const sinYaw = Math.sin(yaw)
  const cosPitch = Math.cos(pitch)
  const sinPitch = Math.sin(pitch)
  const yawed = [
    cosYaw * forward0[0] + sinYaw * right0[0],
    cosYaw * forward0[1] + sinYaw * right0[1],
    cosYaw * forward0[2] + sinYaw * right0[2]
  ]
  const forward = normalize3([
    cosPitch * yawed[0] + sinPitch * navigationUp[0],
    cosPitch * yawed[1] + sinPitch * navigationUp[1],
    cosPitch * yawed[2] + sinPitch * navigationUp[2]
  ])
  const distance = 2
  return {
    position: [...position],
    target: [
      position[0] + forward[0] * distance,
      position[1] + forward[1] * distance,
      position[2] + forward[2] * distance
    ],
    forward,
    basisForward: forward0,
    basisRight: right0,
    navigationUp,
    yawDegrees: start.yawDegrees || 0,
    pitchDegrees: start.pitchDegrees || 0,
    fov: 65,
    hasCustomOrientation,
    alignOrientation: hasCustomOrientation
  }
}

function cameraFromStartPose(start) {
  const pose = poseFromNav(start)
  return { position: pose.position, target: pose.target, fov: pose.fov }
}

const DEFAULT_CAMERA = {
  position: [0, 0, 1.54],
  target: [0, 0, -0.46],
  fov: 65
}

/** Mac default start when no nav.txt. */
function macDefaultNav() {
  return {
    startPosition: [0, 0, 1.54],
    yawDegrees: 0,
    pitchDegrees: 0,
    moveSpeed: 3.5,
    measureScale: null,
    topDownCutHeight: null,
    topDownOrthoHalfExtent: null,
    topDownOrthoZoomIn: null,
    topDownOrthoZoomOut: null,
    topDownYawDegrees: null,
    topDownPitchDegrees: null,
    topDownCenter: null,
    orientationUp: null,
    orientationForward: null,
    collisionLayers: [],
    collisionBlocks: [],
    stairPolygons: []
  }
}

function findNavBeside(plyOrDir) {
  let dir = plyOrDir
  try {
    if (fs.existsSync(plyOrDir) && fs.statSync(plyOrDir).isFile()) {
      dir = path.dirname(plyOrDir)
    }
  } catch {
    dir = path.dirname(plyOrDir)
  }
  for (const name of NAV_NAMES) {
    const candidate = path.join(dir, name)
    if (fs.existsSync(candidate)) return candidate
  }
  return null
}

/**
 * @param {string|null|undefined} navPath
 */
function loadNavFile(navPath) {
  if (!navPath) {
    return { hasNav: false, alignOrientation: false, nav: macDefaultNav(), camera: DEFAULT_CAMERA }
  }
  try {
    const nav = parseNav(fs.readFileSync(navPath, 'utf8'))
    if (!nav) {
      return { hasNav: false, alignOrientation: false, nav: macDefaultNav(), camera: DEFAULT_CAMERA }
    }
    const pose = poseFromNav(nav)
    return {
      hasNav: true,
      alignOrientation: pose.alignOrientation,
      nav,
      camera: { position: pose.position, target: pose.target, fov: pose.fov },
      pose
    }
  } catch {
    return { hasNav: false, alignOrientation: false, nav: macDefaultNav(), camera: DEFAULT_CAMERA }
  }
}

/** @deprecated alias */
function cameraFromNavFile(navPath) {
  const info = loadNavFile(navPath)
  return {
    camera: info.camera,
    pose: info.pose || poseFromNav(info.nav),
    alignOrientation: info.alignOrientation,
    hasNav: info.hasNav,
    nav: info.nav
  }
}

module.exports = {
  parseNav,
  poseFromNav,
  cameraFromStartPose,
  findNavBeside,
  loadNavFile,
  cameraFromNavFile,
  macDefaultNav,
  DEFAULT_CAMERA,
  NAV_NAMES
}
