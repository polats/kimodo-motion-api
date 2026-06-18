// Headless visual demo of the active ragdoll.
//
// Imports the REAL ragdoll module (initPhysics/stepPhysics/Ragdoll) and drives
// it against a hand-built humanoid skeleton in the kimodo 22-joint layout — no
// WebGL, no GLB, no backend. Runs the same scenario at three muscle-strength
// settings and renders the result side-by-side to an animated GIF, so the
// difference between a limp ragdoll and an active (muscle-driven) one is visible.

import * as THREE from 'three'
import gifenc from 'gifenc'
const { GIFEncoder, quantize, applyPalette } = gifenc
import { writeFileSync } from 'node:fs'
import { initPhysics, stepPhysics, Ragdoll } from '../src/ragdoll.js'
import { KIMODO_PARENT } from '../src/rigs.js'

// --- Standing pose: world positions for each kimodo joint (Y up, X right) ----
const POSE = {
  pelvis:        [0.00, 0.95, 0.00],
  left_hip:      [0.09, 0.90, 0.00],
  right_hip:     [-0.09, 0.90, 0.00],
  spine1:        [0.00, 1.05, 0.00],
  spine2:        [0.00, 1.20, 0.00],
  spine3:        [0.00, 1.34, 0.00],
  neck:          [0.00, 1.44, 0.00],
  head:          [0.00, 1.58, 0.00],
  left_collar:   [0.05, 1.40, 0.00],
  right_collar:  [-0.05, 1.40, 0.00],
  left_shoulder: [0.18, 1.42, 0.00],
  right_shoulder:[-0.18, 1.42, 0.00],
  left_elbow:    [0.45, 1.42, 0.00],   // arms out (T-pose) — dramatic drop when limp
  right_elbow:   [-0.45, 1.42, 0.00],
  left_wrist:    [0.70, 1.42, 0.00],
  right_wrist:   [-0.70, 1.42, 0.00],
  left_knee:     [0.10, 0.50, 0.02],
  right_knee:    [-0.10, 0.50, 0.02],
  left_ankle:    [0.10, 0.08, 0.00],
  right_ankle:   [-0.10, 0.08, 0.00],
  left_foot:     [0.10, 0.03, 0.12],
  right_foot:    [-0.10, 0.03, 0.12],
}

// Build a three.js Bone hierarchy matching kimodo parenting, local transforms
// set so matrixWorld reproduces POSE. Returns { root, bonesByName, animator }.
function buildSkeleton() {
  const bones = {}
  for (const name of Object.keys(POSE)) {
    const b = new THREE.Bone()
    b.name = name
    bones[name] = b
  }
  const root = bones.pelvis
  for (const [name, parent] of Object.entries(KIMODO_PARENT)) {
    if (!bones[name]) continue
    if (parent && bones[parent]) bones[parent].add(bones[name])
  }
  // Local position = world - parentWorld (rotations identity).
  for (const [name, parent] of Object.entries(KIMODO_PARENT)) {
    const b = bones[name]; if (!b) continue
    const w = POSE[name]
    const pw = parent && POSE[parent] ? POSE[parent] : [0, 0, 0]
    b.position.set(w[0] - pw[0], w[1] - pw[1], w[2] - pw[2])
  }
  root.updateMatrixWorld(true)

  const mapping = {}
  for (const name of Object.keys(POSE)) mapping[name] = name
  const animator = { mapping, bonesByName: bones, _normName: (s) => s, target: root }
  return { root, bonesByName: bones, animator }
}

const sceneStub = { add() {}, remove() {} }

// Run one scenario; return array of per-frame {name: [x,y,z]} bone world positions.
function simulate(strength, { frames = 150, sampleEvery = 3 }) {
  const { root, bonesByName, animator } = buildSkeleton()
  const ragdoll = new Ragdoll({
    animator, root, scene: sceneStub,
    options: { muscleStrength: strength, debug: false },
  })
  ragdoll.activate()  // flip dynamic + capture the standing pose as the PD target

  const out = []
  const tmp = new THREE.Vector3()
  for (let f = 0; f < frames; f++) {
    stepPhysics(1 / 60)
    if (f % sampleEvery === 0) {
      const snap = {}
      for (const name of Object.keys(POSE)) {
        bonesByName[name].getWorldPosition(tmp)
        snap[name] = [tmp.x, tmp.y, tmp.z]
      }
      out.push(snap)
    }
  }
  ragdoll.dispose()
  return out
}

// --- Tiny software rasterizer (RGBA) ----------------------------------------
const W = 720, H = 400
const PANEL = W / 3
const SCALE = 150            // px per metre
const GROUND_PX = H - 36     // y=0 world maps here

function px(panel, wx, wy) {
  const cx = panel * PANEL + PANEL / 2
  return [Math.round(cx + wx * SCALE), Math.round(GROUND_PX - wy * SCALE)]
}
function setPx(buf, x, y, r, g, b) {
  if (x < 0 || x >= W || y < 0 || y >= H) return
  const i = (y * W + x) * 4
  buf[i] = r; buf[i + 1] = g; buf[i + 2] = b; buf[i + 3] = 255
}
function disk(buf, x, y, rad, r, g, b) {
  for (let dy = -rad; dy <= rad; dy++)
    for (let dx = -rad; dx <= rad; dx++)
      if (dx * dx + dy * dy <= rad * rad) setPx(buf, x + dx, y + dy, r, g, b)
}
function thickLine(buf, x0, y0, x1, y1, rad, r, g, b) {
  const steps = Math.max(1, Math.hypot(x1 - x0, y1 - y0) | 0)
  for (let s = 0; s <= steps; s++) {
    const t = s / steps
    disk(buf, Math.round(x0 + (x1 - x0) * t), Math.round(y0 + (y1 - y0) * t), rad, r, g, b)
  }
}

const COLORS = [[233, 138, 74], [90, 200, 120], [90, 150, 230]]  // per panel limb color
const LABELS = ['muscle 0.0 (limp)', 'muscle 0.5', 'muscle 1.0 (stiff)']

function renderFrame(snaps) {
  const buf = new Uint8Array(W * H * 4)
  // background
  for (let i = 0; i < W * H; i++) { buf[i*4]=24; buf[i*4+1]=24; buf[i*4+2]=28; buf[i*4+3]=255 }
  for (let p = 0; p < snaps.length; p++) {
    const snap = snaps[p]
    const [cr, cg, cb] = COLORS[p]
    // ground line + panel divider
    for (let x = p*PANEL; x < (p+1)*PANEL; x++) setPx(buf, x, GROUND_PX, 70, 70, 78)
    if (p > 0) for (let y = 0; y < H; y++) setPx(buf, Math.round(p*PANEL), y, 45, 45, 52)
    // bones (segments parent→child)
    for (const [name, parent] of Object.entries(KIMODO_PARENT)) {
      if (!parent || !snap[name] || !snap[parent]) continue
      const a = px(p, snap[name][0], snap[name][1])
      const b = px(p, snap[parent][0], snap[parent][1])
      thickLine(buf, a[0], a[1], b[0], b[1], 4, cr, cg, cb)
    }
    // joints
    for (const name of Object.keys(snap)) {
      const a = px(p, snap[name][0], snap[name][1])
      disk(buf, a[0], a[1], 3, 240, 240, 245)
    }
  }
  return buf
}

// --- Run ---------------------------------------------------------------------
await initPhysics()
console.log('[demo] simulating three muscle strengths...')
const runs = [simulate(0.0, {}), simulate(0.5, {}), simulate(1.0, {})]
const nFrames = Math.min(...runs.map(r => r.length))

const gif = GIFEncoder()
for (let f = 0; f < nFrames; f++) {
  const buf = renderFrame(runs.map(r => r[f]))
  const palette = quantize(buf, 256)
  const index = applyPalette(buf, palette)
  gif.writeFrame(index, W, H, { palette, delay: 50 })
}
gif.finish()
const outPath = new URL('./ragdoll_demo.gif', import.meta.url).pathname
writeFileSync(outPath, gif.bytes())
console.log(`[demo] wrote ${outPath} (${nFrames} frames). Labels: ${LABELS.join(' | ')}`)
